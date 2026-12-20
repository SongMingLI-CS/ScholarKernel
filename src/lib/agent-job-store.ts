import { jobEvidenceCurrent } from "@/lib/retrieval/evidence-checkpoint"
import { canResumeFailure, jobFailureText } from "@/lib/agent-job-errors"
import { approvedModelRoute } from "@/lib/billing/token-pricing"
import { lockConversation } from "@/lib/conversation-jobs"
import { createHash } from "node:crypto"
import { withJobScope, withPersonalOrganization } from "@/lib/auth/tenant"
import { leasedJobId, lockWorkerLease } from "@/lib/agent-job-lease"
import { recordSettlement } from "@/lib/ops/observability"
import { conversationOwnerWhere, DEFAULT_USER_ID } from "@/lib/auth-user"
import { QuotaExceededError } from "@/lib/billing/quota-gate"
import { estimateJobHold, requireReservation, reservationFor, outputTokenLimit } from "@/lib/billing/reservation"
import { isHostedMode } from "@/lib/deployment-mode"
import { lockBillingAccount, reserveJobCredits, settleRecordedJobUsage } from "@/lib/billing/ledger"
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

function assertHostedBillingMode(billing: Awaited<ReturnType<typeof lockBilling>>, provider: JobSubmission["provider"]) {
  if (process.env.SCHOLAR_HOSTED_CHARGES_APPROVED !== "1") throw new AgentJobRequestError("HostedChargesDisabled", 503)
  if (!approvedModelRoute(provider.providerId, provider.model)) throw new AgentJobRequestError("UnapprovedPrice", 422)
  if (billing.billingMode !== "hosted") throw new AgentJobRequestError("Hosted execution requires a Hosted billing account", 403)
}

export async function submitAgentJob(userId: string, input: JobSubmission, idempotencyKey: string | null, confirmation: string | null = null) {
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
    const reservation = hosted ? reservationFor(userInput, provider, runConfig, 1) : undefined
    if (reservation) {
      assertHostedBillingMode(billing, provider)
      requireReservation(reservation, confirmation)
    } else await assertCanHold(tx, userId, billing, hold, now)

    if (runConfig.projectId && !await tx.project.findFirst({
      where: { id: runConfig.projectId, userId, organizationId: userId }, select: { id: true },
    })) throw new AgentJobRequestError("Project not found", 404)

    if (runConfig.conversationId && runConfig.assistantMessageId) {
      const conversation = await lockConversation(tx, userId, runConfig.conversationId)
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
        conversationId: runConfig.conversationId, assistantMessageId: runConfig.assistantMessageId,
        userId, input: userInput, provider: toJson(provider), runConfig: toJson({
          ...runConfig, outputLimitPolicyVersion: 1, maxOutputTokens: outputTokenLimit(runConfig.inference?.maxTokens),
          meteringVersion: 1, reservation,
        }),
        idempotencyKey, requestHash, quotaHoldTokens: hosted ? 0 : hold,
        executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS),
      },
    })
    if (reservation) await reserveJobCredits({
      userId, jobId: job.id, executionAttempt: job.executionAttempt,
      estimatedMicroUsd: BigInt(reservation.heldMicroUsd),
      idempotencyKey: `job:${job.id}:${job.executionAttempt}:reserve`,
    }, tx)
    return job
  })
}

export { claimAgentJob } from "@/lib/agent-job-lease"

export async function resumeAgentJob(id: string, userId: string, expectedAttempt?: number, confirmation: string | null = null) {
  await expireHostedReservations(userId)
  return withPersonalOrganization(userId, async (tx) => {
    const owned = await tx.agentJob.findFirst({ where: { id, userId, executionDeadline: { not: null } }, select: { id: true } })
    if (!owned) return null
    const billing = await lockBilling(tx, userId)
    const job = await tx.agentJob.findFirst({ where: { id, userId } })
    if (!job) return null
    if (job.status !== "error" || !canResumeFailure(job.errorMessage) || !job.runConfig || !job.provider) {
      throw new AgentJobRequestError("Agent job is not resumable", 409)
    }
    const now = new Date()
    if (expectedAttempt !== undefined && expectedAttempt !== job.executionAttempt) {
      throw new AgentJobRequestError("Stale execution attempt", 409)
    }
    const config = job.runConfig as WorkConfig
    if (config.conversationId) {
      const target = await lockConversation(tx, userId, config.conversationId)
      if (!target || !config.assistantMessageId || !await tx.message.findFirst({
        where: { id: config.assistantMessageId, conversationId: target.id, role: "assistant" }, select: { id: true },
      })) throw new AgentJobRequestError("Conversation target unavailable", 409)
    }
    if (config.projectId && !await jobEvidenceCurrent(tx, job.id, { userId, projectId: config.projectId }, "resume")) {
      throw new AgentJobRequestError("EvidenceChanged", 409)
    }
    const hold = estimateJobHold(job.input, config)
    const hosted = isHostedMode()
    const provider = job.provider as JobSubmission["provider"]
    const reservation = hosted ? reservationFor(job.input, provider, config, job.executionAttempt + 1) : undefined
    if (reservation) {
      assertHostedBillingMode(billing, provider)
      requireReservation(reservation, confirmation)
    } else await assertCanHold(tx, userId, billing, hold, now)
    const [resumed] = await tx.agentJob.updateManyAndReturn({
      where: { id, userId, status: "error", executionAttempt: job.executionAttempt },
      data: {
        conversationId: config.conversationId, assistantMessageId: config.assistantMessageId,
        runConfig: toJson({ ...config, meteringVersion: 1, outputLimitPolicyVersion: 1,
          maxOutputTokens: outputTokenLimit(config.inference?.maxTokens), reservation }),
        status: "pending", executionAttempt: { increment: 1 }, workerGeneration: 0, attemptStartSequence: job.eventSequence,
        quotaHoldTokens: hosted ? 0 : hold, executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS),
        error: null, errorMessage: null, errorStack: null, pendingResult: Prisma.DbNull,
      },
    })
    if (!resumed) throw new AgentJobRequestError("Agent job is not resumable", 409)
    if (reservation) await reserveJobCredits({
      userId, jobId: id, executionAttempt: resumed.executionAttempt,
      estimatedMicroUsd: BigInt(reservation.heldMicroUsd),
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
      WHERE id IN (${leasedJobId(id, executionAttempt, workerGeneration)})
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
  const payload = JSON.stringify({ completionVersion: 1, final: result.final, nodes: result.nodes, sources: result.sources, citation: result.citation })
  return withJobScope(id, undefined, async tx => {
    const count = await tx.$executeRaw`
      UPDATE "AgentJob" SET "pendingResult" = COALESCE("pendingResult", ${payload}::jsonb),
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE id IN (${leasedJobId(id, executionAttempt, workerGeneration, "finalize")})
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
    // Recovery bypasses the executor. A legacy handoff has no proof that generation finished
    // with public text. Close its original reservation without replay or publishing a draft.
    const staged = job.pendingResult as (JobResult & { completionVersion?: unknown }) | null
    const candidate = staged ?? direct
    if (candidate == null) return null
    const reject = async (reason: "UnverifiedCompletion" | "EvidenceChanged") => {
      const stopped = await endLockedJob(tx, id, reason, { id, executionAttempt, workerGeneration }, "running", "error")
      return stopped?.event ?? null
    }
    if ((staged !== null && staged.completionVersion !== 1) ||
        typeof candidate.final !== "string" || !candidate.final.trim() ||
        !Array.isArray(candidate.nodes) || !Array.isArray(candidate.sources)) {
      return reject("UnverifiedCompletion")
    }
    const { final, nodes, sources, citation } = candidate
    const result: JobResult = { final, nodes, sources, ...(citation ? { citation } : {}) }
    const projectId = (job.runConfig as WorkConfig | null)?.projectId
    if (projectId && (!job.userId || !await jobEvidenceCurrent(tx, id, { userId: job.userId, projectId }, "publish"))) {
      return reject("EvidenceChanged")
    }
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
        const data = { conversationId: target.conversationId, title: hit.title, content: hit.content }
        // The locked running -> done transition already fences duplicate commits. A pre-existing
        // legacy ID can be an edited or shared document. Publish a new version-1 document in that case.
        const inserted = await tx.document.createMany({ data: [{ id: documentId, ...data }], skipDuplicates: true })
        const doc = inserted.count
          ? await tx.document.findUniqueOrThrow({ where: { id: documentId, conversationId: target.conversationId } })
          : await tx.document.create({ data })
        document = { ...doc, createdAt: doc.createdAt.toISOString(), updatedAt: doc.updatedAt.toISOString() }
      }
    }
    const payload = { ...result, displayContent, ...(document ? { document } : {}) }
    if (target) {
      await tx.message.updateMany({
        where: { ...target, role: "assistant" },
        data: { content: displayContent, metadata: toJson({ sources: result.sources, citation: result.citation, ...(document ? { canvas: { documentId: document.id, generatedVersion: document.version } } : {}) }) },
      })
      await tx.conversation.updateMany({ where: { id: target.conversationId }, data: { updatedAt: new Date() } })
    }
    await tx.agentJob.update({ where: { id }, data: {
      result: toJson(payload),
      checkpoint: toJson({ ...(job.checkpoint as object | null), phase: "done", nodes: result.nodes, sources: result.sources, citation: result.citation }),
    } })
    return appendEvent(tx, id, published.eventSequence, "done", payload)
  })
  if (done) reportSettlement(done.type === "error" ? "failed" : "completed")
  return done
}

async function endLockedJob(
  tx: Prisma.TransactionClient, id: string, message: string, where: Prisma.AgentJobWhereInput,
  requiredStatus: Prisma.AgentJobWhereInput["status"], status: "cancelled" | "error", code?: "cancelled" | "replan",
) {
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
    : jobFailureText(message, config?.lang === "en")
  const target = await messageTarget(tx, job)
  if (target) {
    await tx.message.updateMany({ where: { ...target, role: "assistant" }, data: { content: displayContent } })
  }
  await tx.agentJob.update({ where: { id }, data: {
    checkpoint: toJson({ ...(job.checkpoint as object | null), phase: status, humanInterventionPending: null }),
  } })
  const event = await appendEvent(tx, id, job.eventSequence, "error", { message, code, displayContent })
  return { status: job.status, event }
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
    return endLockedJob(tx, id, message, where, requiredStatus, status, code)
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
