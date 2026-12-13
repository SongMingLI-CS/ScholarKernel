import { createHash } from "node:crypto"
import { withJobScope, withPersonalOrganization } from "@/lib/auth/tenant"
import { lockWorkerLease } from "@/lib/agent-job-lease"
import { recordSettlement } from "@/lib/ops/observability"
import { conversationOwnerWhere, DEFAULT_USER_ID } from "@/lib/auth-user"
import { QuotaExceededError } from "@/lib/billing/quota-gate"
import { REASONING_MIN_OUTPUT_TOKENS } from "@/lib/agent/llm-utils"
import { isHostedMode } from "@/lib/deployment-mode"
import { estimateJobCredits, lockBillingAccount, reserveJobCredits, settleRecordedJobUsage } from "@/lib/billing/ledger"
import { buildCanvasChatPlaceholder, interceptScholarCanvasInAssistantBubble } from "@/lib/scholar-canvas"
import { isTerminalJobStatus, type JobEvent, type JobEventPayloads, type JobEventType, type JobResult, type JobSubmission } from "@/lib/agent-job-protocol"
import type { JobStepUpdate } from "@/lib/agent/job-step-checkpoint"
import { Prisma, type AgentJob, type AgentJobEvent } from "../../generated/prisma/client"

export const EXECUTION_WINDOW_MS = 10 * 60_000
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

function estimateJobHold(userInput: string, config: WorkConfig) {
  const contextChars = userInput.length + (config.chatHistory?.reduce((size, turn) => size + turn.content.length, 0) ?? 0)
  return Math.max(config.inference?.maxTokens ?? 0, REASONING_MIN_OUTPUT_TOKENS) + Math.ceil(contextChars / 2)
}

async function lockBilling(tx: Prisma.TransactionClient, userId: string) {
  if (userId === DEFAULT_USER_ID) {
    await tx.user.createMany({ data: [{ id: userId }], skipDuplicates: true })
  }
  return lockBillingAccount(tx, userId)
}

async function assertCanHold(tx: Prisma.TransactionClient, userId: string, billing: Awaited<ReturnType<typeof lockBilling>>, hold: number, now: Date) {
  const active = await tx.agentJob.aggregate({
    where: { userId, status: { in: ["pending", "running", "waiting_approval"] }, executionDeadline: { gt: now } },
    _sum: { quotaHoldTokens: true },
  })
  if (billing.tokenQuota - billing.tokenUsed - (active._sum.quotaHoldTokens ?? 0) < hold) {
    throw new QuotaExceededError()
  }
}

async function expireHostedReservations(userId: string) {
  if (!isHostedMode()) return
  const expired = await withPersonalOrganization(userId, tx => tx.agentJob.findMany({
    where: { userId, status: { in: ["pending", "running", "waiting_approval"] }, executionDeadline: { lte: new Date() } },
    select: { id: true, executionAttempt: true },
  }))
  for (const job of expired) {
    await stopJob(job.id, "AgentJobTimedOut", {
      userId, executionAttempt: job.executionAttempt, executionDeadline: { lte: new Date() },
    })
  }
}

function assertHostedBillingMode(billing: Awaited<ReturnType<typeof lockBilling>>) {
  if (billing.billingMode !== "hosted") throw new AgentJobRequestError("Hosted execution requires a Hosted billing account", 403)
}

export async function submitAgentJob(userId: string, input: JobSubmission, idempotencyKey: string | null) {
  const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex")
  const { userInput, provider, ...runConfig } = input
  const hold = estimateJobHold(userInput, runConfig)
  const hosted = isHostedMode()
  await expireHostedReservations(userId)
  return withPersonalOrganization(userId, async (tx) => {
    const billing = await lockBilling(tx, userId)

    if (idempotencyKey) {
      const existing = await tx.agentJob.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey } } })
      if (existing) {
        if (existing.requestHash !== requestHash) throw new AgentJobRequestError("Idempotency key already used for a different request", 409)
        return existing
      }
    }
    const now = new Date()
    if (hosted) assertHostedBillingMode(billing)
    else await assertCanHold(tx, userId, billing, hold, now)

    if (runConfig.projectId && !await tx.project.findFirst({
      where: { id: runConfig.projectId, userId, organizationId: userId }, select: { id: true },
    })) throw new AgentJobRequestError("Project not found", 404)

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

    const job = await tx.agentJob.create({
      data: {
        userId, input: userInput, provider: toJson(provider), runConfig: toJson(runConfig),
        idempotencyKey, requestHash, quotaHoldTokens: hosted ? 0 : hold,
        executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS),
      },
    })
    if (hosted) await reserveJobCredits({
      userId, jobId: job.id, executionAttempt: job.executionAttempt,
      estimatedMicroUsd: estimateJobCredits(provider.model, hold),
      idempotencyKey: `job:${job.id}:${job.executionAttempt}:reserve`,
    }, tx)
    return job
  })
}

export { claimAgentJob } from "@/lib/agent-job-lease"

export async function resumeAgentJob(id: string, userId: string) {
  await expireHostedReservations(userId)
  return withPersonalOrganization(userId, async (tx) => {
    const owned = await tx.agentJob.findFirst({ where: { id, userId, executionDeadline: { not: null } }, select: { id: true } })
    if (!owned) return null
    const billing = await lockBilling(tx, userId)
    const job = await tx.agentJob.findFirst({ where: { id, userId } })
    if (!job) return null
    if (job.status !== "error" || !job.runConfig || !job.provider) {
      throw new AgentJobRequestError("Agent job is not resumable", 409)
    }
    const now = new Date()
    const hold = estimateJobHold(job.input, job.runConfig as WorkConfig)
    const hosted = isHostedMode()
    if (hosted) assertHostedBillingMode(billing)
    else await assertCanHold(tx, userId, billing, hold, now)
    const [resumed] = await tx.agentJob.updateManyAndReturn({
      where: { id, userId, status: "error", executionAttempt: job.executionAttempt },
      data: {
        status: "pending", executionAttempt: { increment: 1 }, workerGeneration: 0, attemptStartSequence: job.eventSequence,
        quotaHoldTokens: hosted ? 0 : hold, executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS),
        error: null, errorMessage: null, errorStack: null, pendingResult: Prisma.DbNull,
      },
    })
    if (!resumed) throw new AgentJobRequestError("Agent job is not resumable", 409)
    if (hosted) await reserveJobCredits({
      userId, jobId: id, executionAttempt: resumed.executionAttempt,
      estimatedMicroUsd: estimateJobCredits((job.provider as JobSubmission["provider"]).model, hold),
      idempotencyKey: `job:${id}:${resumed.executionAttempt}:reserve`,
    }, tx)
    return resumed
  })
}

export function readAgentJobSteps(jobId: string) {
  return withJobScope(jobId, undefined, tx => tx.agentJobStep.findMany({ where: { jobId } }))
}

function stepJson(value: unknown) {
  return value == null ? Prisma.DbNull : JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
}

export async function upsertJobStepWithVersion(
  jobId: string, attempt: number, expectedVersion: number | null, step: JobStepUpdate, workerGeneration = 0,
) {
  return withJobScope(jobId, undefined, async tx => {
    if (!await lockWorkerLease(tx, jobId, attempt, workerGeneration, "step")) return null

    const where = { jobId, stepKey: step.stepKey }
    const now = new Date()
    if (step.status === "running") {
      const data = {
        nodeType: step.nodeType, attempt, workerGeneration, status: step.status, input: stepJson(step.input),
        output: Prisma.DbNull, errorMessage: null, durationMs: null, startedAt: now, finishedAt: null,
      }
      if (expectedVersion === null) {
        const result = await tx.agentJobStep.createMany({ data: [{ ...where, ...data }], skipDuplicates: true })
        return result.count ? 1 : null
      }
      const changed = await tx.agentJobStep.updateMany({
        where: {
          ...where, version: expectedVersion, status: { not: "done" },
          OR: [{ attempt: { lt: attempt } }, { attempt, workerGeneration: { lt: workerGeneration } }],
        },
        data: { ...data, version: { increment: 1 } },
      })
      return changed.count ? expectedVersion + 1 : null
    }

    if (expectedVersion === null) return null
    const current = await tx.agentJobStep.findUnique({ where: { jobId_stepKey: where }, select: { startedAt: true } })
    const changed = await tx.agentJobStep.updateMany({
      where: { ...where, version: expectedVersion, attempt, workerGeneration, status: "running" },
      data: {
        status: step.status, version: { increment: 1 }, finishedAt: now,
        durationMs: current?.startedAt ? Math.max(0, now.getTime() - current.startedAt.getTime()) : null,
        ...(step.status === "done" ? { output: stepJson(step.output) } : { errorMessage: step.errorMessage }),
      },
    })
    return changed.count ? expectedVersion + 1 : null
  })
}

export function getStreamJobForUser(id: string, userId: string) {
  return withPersonalOrganization(userId, tx => tx.agentJob.findFirst({
    where: { id, userId, executionDeadline: { not: null } },
    select: { status: true, eventSequence: true, executionAttempt: true, attemptStartSequence: true },
  }))
}

export async function getStreamJobStatus(id: string, userId?: string) {
  const read = () => withJobScope(id, userId, tx => tx.agentJob.findFirst({
    where: { id, userId },
    select: {
      status: true, eventSequence: true, executionDeadline: true,
      executionAttempt: true, attemptStartSequence: true, workerGeneration: true,
    },
  }))
  const job = await read()
  if (job?.executionDeadline && !isTerminalJobStatus(job.status) && job.executionDeadline <= new Date()) {
    await stopJob(id, "AgentJobTimedOut", { userId, executionAttempt: job.executionAttempt, executionDeadline: { lte: new Date() } })
    return read()
  }
  return job
}

export async function readJobEvents(id: string, after: number, userId?: string) {
  const rows = await withJobScope(id, userId, tx => tx.agentJobEvent.findMany({
    where: { jobId: id, ...(userId ? { job: { userId } } : {}), seq: { gt: after } },
    orderBy: { seq: "asc" }, take: readSize,
  }))
  return rows.map(toEvent)
}

async function appendEvent<Type extends DurableEventType>(
  tx: Prisma.TransactionClient, jobId: string, seq: number, type: Type, payload: JobEventPayloads[Type],
) {
  return toEvent(await tx.agentJobEvent.create({ data: { jobId, seq, type, payload: toJson(payload) } }))
}

export function writeJobEvent<Type extends Exclude<DurableEventType, "done" | "error">>(
  id: string, executionAttempt: number, type: Type, payload: JobEventPayloads[Type], workerGeneration = 0,
) {
  return withJobScope(id, undefined, async tx => {
    const [job] = await tx.$queryRaw<Array<{ eventSequence: number }>>`
      UPDATE "AgentJob" SET "eventSequence" = "eventSequence" + 1, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id = ${id} AND status = 'running' AND "executionAttempt" = ${executionAttempt}
        AND "workerGeneration" = ${workerGeneration} AND "workerLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "executionDeadline" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "pendingResult" IS NULL
      RETURNING "eventSequence"
    `
    return job ? appendEvent(tx, id, job.eventSequence, type, payload) : null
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

/**
 * Store only the redacted model output, not a public result or a terminal
 * event. Repeating an ambiguous commit is safe: the first staged value wins
 * and lease takeover retains it within this billing attempt.
 */
export function stageAgentJobResult(id: string, result: JobResult, executionAttempt: number, workerGeneration = 0) {
  const payload = JSON.stringify({ final: result.final, nodes: result.nodes, sources: result.sources })
  return withJobScope(id, undefined, async tx => {
    const count = await tx.$executeRaw`
      UPDATE "AgentJob" SET "pendingResult" = COALESCE("pendingResult", ${payload}::jsonb),
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id = ${id} AND status = 'running' AND "executionAttempt" = ${executionAttempt}
        AND "workerGeneration" = ${workerGeneration} AND "workerLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
        AND "executionDeadline" > (clock_timestamp() AT TIME ZONE 'UTC')
    `
    return count === 1
  })
}

function reportSettlement(outcome: Parameters<typeof recordSettlement>[0]) {
  // Metrics are best effort, strictly after commit, and never part of billing.
  try { recordSettlement(outcome) } catch { console.warn("[agent job] settlement metric unavailable") }
}

// The worker passes null: only a durable handoff may be published. Direct
// store callers can still submit an atomic result without the two-step runner.
export async function finishAgentJob(id: string, direct: JobResult | null, executionAttempt: number, workerGeneration = 0) {
  const done = await withJobScope(id, undefined, async tx => {
    const owner = await tx.agentJob.findFirst({ where: { id, executionAttempt, status: "running" }, select: { userId: true } })
    if (!owner) return null
    if (owner.userId) await lockBillingAccount(tx, owner.userId)
    if (!await lockWorkerLease(tx, id, executionAttempt, workerGeneration, "finalize")) return null
    const job = await tx.agentJob.findUniqueOrThrow({ where: { id } })
    const result = (job.pendingResult as JobResult | null) ?? direct
    if (!result) return null
    const published = await tx.agentJob.update({
      where: { id, executionAttempt, workerGeneration, status: "running" },
      data: {
        status: "done", pendingResult: Prisma.DbNull, workerLeaseUntil: null,
        quotaHoldTokens: 0, eventSequence: { increment: 1 },
      },
      select: { eventSequence: true },
    })
    if (job.userId) await settleRecordedJobUsage(tx, { userId: job.userId, jobId: id, executionAttempt }, "done")
    const config = job.runConfig as WorkConfig | null
    const target = await messageTarget(tx, job)
    const hit = interceptScholarCanvasInAssistantBubble(result.final)
    let displayContent = result.final
    let document: JobResult["document"]
    if (hit) {
      const card = buildCanvasChatPlaceholder(hit.title, config?.lang ?? "zh", false, hit.content.length)
      displayContent = [hit.cleanedText.trim(), card].filter(Boolean).join("\n\n")
      if (target) {
        const documentId = `agent-${job.id}`
        const doc = await tx.document.upsert({
          where: { id: documentId, conversationId: target.conversationId },
          create: { id: documentId, conversationId: target.conversationId, title: hit.title, content: hit.content },
          update: { title: hit.title, content: hit.content, version: { increment: 1 } },
        })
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
    return appendEvent(tx, id, published.eventSequence, "done", payload)
  })
  if (done) reportSettlement("completed")
  return done
}

async function stopJob(id: string, message: string, condition: Prisma.AgentJobWhereInput, code?: "cancelled" | "replan") {
  const status = code === "cancelled" ? "cancelled" : "error"
  const stopped = await withJobScope(id, typeof condition.userId === "string" ? condition.userId : undefined, async tx => {
    const { status: requiredStatus, ...filter } = condition
    const where = { ...filter, id, executionDeadline: condition.executionDeadline ?? { not: null } }
    const owner = await tx.agentJob.findFirst({ where, select: { userId: true, status: true } })
    if (!owner) return null
    if (isTerminalJobStatus(owner.status)) return { status: owner.status, event: null }
    if (owner.userId) await lockBillingAccount(tx, owner.userId)
    if (typeof condition.workerGeneration === "number" && typeof condition.executionAttempt === "number"
      && !await lockWorkerLease(tx, id, condition.executionAttempt, condition.workerGeneration)) return null
    const updated = await tx.agentJob.updateMany({
      where: { ...where, status: requiredStatus ?? { in: ["pending", "running", "waiting_approval"] } },
      data: { status, pendingResult: Prisma.DbNull, workerLeaseUntil: null, quotaHoldTokens: 0, error: message, errorMessage: message, eventSequence: { increment: 1 } },
    })
    const job = await tx.agentJob.findFirst({ where })
    if (!job) return null
    if (!updated.count) return { status: job.status, event: null }
    await tx.humanIntervention.updateMany({
      where: { jobId: id, attempt: job.executionAttempt, status: "pending" },
      data: { status: "expired", resolvedAt: new Date() },
    })
    if (job.userId) await settleRecordedJobUsage(tx, {
      userId: job.userId, jobId: id, executionAttempt: job.executionAttempt,
    }, message === "AgentJobTimedOut" ? "expired" : status)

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
  if (stopped?.event) {
    reportSettlement(code === "cancelled" ? "cancelled" : message === "AgentJobTimedOut" ? "expired" : "failed")
  }
  return stopped
}

export function failStreamJob(id: string, message: string, executionAttempt: number, code?: "replan", workerGeneration = 0) {
  return stopJob(id, message, { executionAttempt, workerGeneration, status: "running" }, code)
}

export function cancelAgentJob(id: string, userId: string) {
  return stopJob(id, "AgentJobCancelled", { userId }, "cancelled")
}
