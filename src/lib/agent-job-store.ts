import { createHash } from "node:crypto"
import { prisma } from "@/lib/prisma"
import { conversationOwnerWhere, DEFAULT_USER_ID } from "@/lib/auth-user"
import { QuotaExceededError } from "@/lib/billing/quota-gate"
import { REASONING_MIN_OUTPUT_TOKENS } from "@/lib/agent/llm-utils"
import { DEFAULT_FREE_TOKEN_QUOTA } from "@/lib/billing/token-pricing"
import { buildCanvasChatPlaceholder, interceptScholarCanvasInAssistantBubble } from "@/lib/scholar-canvas"
import { isTerminalJobStatus, type JobEvent, type JobEventPayloads, type JobEventType, type JobResult, type JobSubmission } from "@/lib/agent-job-protocol"
import type { AgentJob, AgentJobEvent, Prisma } from "../../generated/prisma/client"

const EXECUTION_WINDOW_MS = 10 * 60_000
const readSize = 64
type DurableEventType = Exclude<JobEventType, "heartbeat">
type WorkConfig = Omit<JobSubmission, "userInput" | "provider">

export class AgentJobRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

function toJson(value: object): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
}

function toEvent(row: AgentJobEvent): JobEvent {
  return { id: String(row.seq), seq: row.seq, type: row.type, ts: row.createdAt.toISOString(), payload: row.payload } as JobEvent
}

export async function submitAgentJob(userId: string, input: JobSubmission, idempotencyKey: string | null) {
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex")
  const { userInput, provider, ...runConfig } = input
  const contextChars = userInput.length + (input.chatHistory?.reduce((size, turn) => size + turn.content.length, 0) ?? 0)
  const hold = Math.max(input.inference?.maxTokens ?? 0, REASONING_MIN_OUTPUT_TOKENS) + Math.ceil(contextChars / 2)
  return prisma.$transaction(async (tx) => {
    if (userId === DEFAULT_USER_ID) {
      await tx.user.createMany({ data: [{ id: userId }], skipDuplicates: true })
    }
    await tx.userBilling.createMany({
      data: [{ userId, tokenQuota: DEFAULT_FREE_TOKEN_QUOTA }],
      skipDuplicates: true,
    })
    // Serialize admissions and billing writes for this user before checking the sum of active holds.
    const [billing] = await tx.$queryRaw<Array<{ tokenQuota: number; tokenUsed: number }>>`
      SELECT "tokenQuota", "tokenUsed" FROM "UserBilling" WHERE "userId" = ${userId} FOR UPDATE
    `
    if (!billing) throw new Error("AgentJobBillingUnavailable")

    if (idempotencyKey) {
      const existing = await tx.agentJob.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey } } })
      if (existing) {
        if (existing.requestHash !== requestHash) throw new AgentJobRequestError("Idempotency key already used for a different request", 409)
        return existing
      }
    }
    const now = new Date()
    const active = await tx.agentJob.aggregate({
      where: { userId, status: { in: ["pending", "running"] }, executionDeadline: { gt: now } },
      _sum: { quotaHoldTokens: true },
    })
    if (billing.tokenQuota - billing.tokenUsed - (active._sum.quotaHoldTokens ?? 0) < hold) {
      throw new QuotaExceededError()
    }

    if (runConfig.conversationId && runConfig.assistantMessageId) {
      const conversation = await tx.conversation.findFirst({
        where: { id: runConfig.conversationId, ...conversationOwnerWhere(userId) },
        select: { id: true },
      })
      if (!conversation) throw new AgentJobRequestError("Conversation not found", 404)
      const count = await tx.message.createMany({
        data: [
          ...(runConfig.userMessageId ? [{ id: runConfig.userMessageId, conversationId: conversation.id, role: "user", content: userInput, createdAt: now }] : []),
          { id: runConfig.assistantMessageId, conversationId: conversation.id, role: "assistant", content: "", createdAt: new Date(now.getTime() + 1) },
        ],
        skipDuplicates: true,
      })
      if (count.count !== (runConfig.userMessageId ? 2 : 1)) throw new AgentJobRequestError("Message IDs already used", 409)
    }

    return tx.agentJob.create({
      data: {
        userId, input: userInput, provider: toJson(provider), runConfig: toJson(runConfig),
        idempotencyKey, requestHash, quotaHoldTokens: hold, executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS),
      },
    })
  })
}

export async function claimAgentJob(id: string) {
  const now = new Date()
  const claimed = await prisma.agentJob.updateMany({
    where: { id, status: "pending", executionDeadline: { gt: now } },
    data: { status: "running" },
  })
  return claimed.count ? prisma.agentJob.findUnique({ where: { id } }) : null
}

export function getStreamJobForUser(id: string, userId: string) {
  return prisma.agentJob.findFirst({
    where: { id, userId, executionDeadline: { not: null } },
    select: { status: true, eventSequence: true },
  })
}

export async function getStreamJobStatus(id: string) {
  const job = await prisma.agentJob.findUnique({
    where: { id },
    select: { status: true, eventSequence: true, executionDeadline: true },
  })
  if (job?.executionDeadline && !isTerminalJobStatus(job.status) && job.executionDeadline <= new Date()) {
    await stopJob(id, "AgentJobTimedOut", { executionDeadline: { lte: new Date() } })
    return prisma.agentJob.findUnique({ where: { id }, select: { status: true, eventSequence: true } })
  }
  return job
}

export async function readJobEvents(id: string, after: number) {
  const rows = await prisma.agentJobEvent.findMany({
    where: { jobId: id, seq: { gt: after } }, orderBy: { seq: "asc" }, take: readSize,
  })
  return rows.map(toEvent)
}

async function appendEvent<Type extends DurableEventType>(
  tx: Prisma.TransactionClient, jobId: string, seq: number, type: Type, payload: JobEventPayloads[Type],
) {
  return toEvent(await tx.agentJobEvent.create({ data: { jobId, seq, type, payload: toJson(payload) } }))
}

export function writeJobEvent<Type extends Exclude<DurableEventType, "done" | "error">>(
  id: string, type: Type, payload: JobEventPayloads[Type], checkpoint?: object,
) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.agentJob.updateMany({
      where: { id, status: "running", executionDeadline: { gt: new Date() } },
      data: { eventSequence: { increment: 1 }, ...(checkpoint ? { checkpoint: toJson(checkpoint) } : {}) },
    })
    if (!updated.count) return null
    const job = await tx.agentJob.findUniqueOrThrow({ where: { id }, select: { eventSequence: true } })
    return appendEvent(tx, id, job.eventSequence, type, payload)
  })
}

async function messageTarget(tx: Prisma.TransactionClient, job: AgentJob) {
  const config = job.runConfig as WorkConfig | null
  if (!config?.conversationId || !config.assistantMessageId || !job.userId) return null
  return tx.message.findFirst({
    where: {
      id: config.assistantMessageId, role: "assistant", conversationId: config.conversationId,
      conversation: conversationOwnerWhere(job.userId),
    },
    select: { id: true, conversationId: true },
  })
}

export function finishAgentJob(id: string, result: JobResult) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.agentJob.updateMany({
      where: { id, status: "running", executionDeadline: { gt: new Date() } },
      data: { status: "done", quotaHoldTokens: 0, eventSequence: { increment: 1 } },
    })
    if (!updated.count) return null
    const job = await tx.agentJob.findUniqueOrThrow({ where: { id } })
    const config = job.runConfig as WorkConfig | null
    const target = await messageTarget(tx, job)
    const hit = interceptScholarCanvasInAssistantBubble(result.final)
    let displayContent = result.final
    let document: JobResult["document"]
    if (hit) {
      const card = buildCanvasChatPlaceholder(hit.title, config?.lang ?? "zh", false, hit.content.length)
      displayContent = [hit.cleanedText.trim(), card].filter(Boolean).join("\n\n")
      if (target) {
        const doc = await tx.document.create({ data: {
          id: `agent-${job.id}`, conversationId: target.conversationId, title: hit.title, content: hit.content,
        } })
        document = { ...doc, createdAt: doc.createdAt.toISOString(), updatedAt: doc.updatedAt.toISOString() }
      }
    }
    const payload = { ...result, displayContent, ...(document ? { document } : {}) }
    if (target) {
      await tx.message.updateMany({
        where: { ...target, role: "assistant" },
        data: { content: displayContent, metadata: toJson({ sources: result.sources }) },
      })
      await tx.conversation.updateMany({ where: { id: target.conversationId }, data: { updatedAt: new Date() } })
    }
    await tx.agentJob.update({ where: { id }, data: {
      result: toJson(payload),
      checkpoint: toJson({ ...(job.checkpoint as object | null), phase: "done", nodes: result.nodes, sources: result.sources }),
    } })
    return appendEvent(tx, id, job.eventSequence, "done", payload)
  })
}

async function stopJob(id: string, message: string, condition: Prisma.AgentJobWhereInput, code?: "cancelled" | "replan") {
  const status = code === "cancelled" ? "cancelled" : "error"
  return prisma.$transaction(async (tx) => {
    const where = { ...condition, id, executionDeadline: condition.executionDeadline ?? { not: null } }
    const updated = await tx.agentJob.updateMany({
      where: { ...where, status: { in: ["pending", "running"] } },
      data: { status, quotaHoldTokens: 0, error: message, errorMessage: message, eventSequence: { increment: 1 } },
    })
    const job = await tx.agentJob.findFirst({ where })
    if (!job) return null
    if (!updated.count) return { status: job.status, event: null }

    const config = job.runConfig as WorkConfig | null
    const displayContent = code === "cancelled"
      ? (config?.lang === "en" ? "Generation stopped." : "已停止生成。")
      : (config?.lang === "en" ? "The task failed. Please try again." : "任务执行失败，请重试。")
    const target = await messageTarget(tx, job)
    if (target) {
      await tx.message.updateMany({ where: { ...target, role: "assistant" }, data: { content: displayContent } })
    }
    await tx.agentJob.update({ where: { id }, data: {
      checkpoint: toJson({ ...(job.checkpoint as object | null), phase: status, humanInterventionPending: null }),
    } })
    const event = await appendEvent(tx, id, job.eventSequence, "error", { message, code, displayContent })
    return { status: job.status, event }
  })
}

export function failStreamJob(id: string, message: string, code?: "replan") {
  return stopJob(id, message, {}, code)
}

export function cancelAgentJob(id: string, userId: string) {
  return stopJob(id, "AgentJobCancelled", { userId }, "cancelled")
}
