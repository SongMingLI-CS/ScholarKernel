import { scanRecovery, type RecoveryCursor } from "@/lib/recovery-scan"
import { recordRecovery } from "@/lib/ops/observability"
import { Prisma } from "../../generated/prisma/client"
import { requeueAbandonedJob } from "@/lib/agent-job-lease"
import { context, propagation } from "@opentelemetry/api"
import { Worker } from "bullmq"
import { executeAgentJob } from "@/lib/agent-job-runner"
import { getStreamJobStatus } from "@/lib/agent-job-store"
import { agentQueueName, tryDispatchAgentJob, type AgentQueuePayload } from "@/lib/agent-queue"
import { prisma } from "@/lib/prisma"
import { traced } from "@/lib/trace"

export function startAgentWorker(url: string) {
  const concurrency = Number(process.env.AGENT_WORKER_CONCURRENCY)
  const worker = new Worker<AgentQueuePayload>(agentQueueName, async ({ data, name }) => {
    const parent = propagation.extract(context.active(), { traceparent: data.traceparent })
    return context.with(parent, () => traced("agent.queue.process", {
      "messaging.operation.name": name,
      "agent.attempt": data.executionAttempt,
    }, () => executeAgentJob(data.id, data.executionAttempt, data.eventSequence, data.workerGeneration)))
  }, {
    connection: { url, maxRetriesPerRequest: null },
    concurrency: Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 128 ? concurrency : 4,
  })
  worker.on("error", () => console.error("[agent worker] queue connection failed"))
  worker.on("failed", () => console.error("[agent worker] delivery failed"))
  return worker
}

const scans = ["expired", "abandoned", "pending"] as const
type Sweep = typeof scans[number]
export function createReconciler() {
  const cursors = new Map<string, RecoveryCursor>()
  return (userId?: string) => reconcile(cursors, userId)
}
export const reconcileJobs = createReconciler()
type Row = AgentQueuePayload & { due: Date }

/** Redis delivery stays idempotent. All mutations still recheck generation and lease. */
async function reconcile(cursors: Map<string, RecoveryCursor>, userId?: string) {
  const filter = userId ? Prisma.sql`AND "userId" = ${userId}` : Prisma.empty
  const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`
  const predicates = {
    expired: Prisma.sql`status IN ('pending', 'running', 'waiting_approval') AND "executionDeadline" <= ${now}`,
    abandoned: Prisma.sql`status = 'running' AND "workerLeaseUntil" <= ${now} AND "executionDeadline" > ${now}`,
    pending: Prisma.sql`status = 'pending' AND "executionDeadline" > ${now}`,
  }
  async function scan(kind: Sweep) {
    const key = kind + ":" + (userId ?? "")
    const column = kind === "abandoned" ? Prisma.sql`"workerLeaseUntil"` : Prisma.sql`"executionDeadline"`
    const result = await scanRecovery<Row>(cursors.get(key), (after, limit) => {
      const page = after ? Prisma.sql`AND (${column}, id) > (${after.due}, ${after.id})` : Prisma.empty
      return prisma.$queryRaw<Row[]>`
        SELECT id, "executionAttempt", "eventSequence", "workerGeneration", ${column} AS due
        FROM sk_agent_queue WHERE ${predicates[kind]} ${filter} ${page}
        ORDER BY ${column}, id LIMIT ${limit}
      `
    }, async ({ id, executionAttempt, eventSequence, workerGeneration }) => {
      if (kind === "expired") {
        const job = await getStreamJobStatus(id)
        return !job || ["cancelled", "error", "done"].includes(job.status) || job.executionAttempt !== executionAttempt
      }
      if (kind === "abandoned") {
      // The concurrent pending scan may already have completed. Only the winner
      // can notify this generation now. A failed dispatch remains discoverable.
      const generation = workerGeneration ?? 0
      if (!await requeueAbandonedJob(id, executionAttempt, generation)) return true
      return tryDispatchAgentJob({ id, executionAttempt, eventSequence, workerGeneration: generation + 1 }, "resume_job")
    }
      return tryDispatchAgentJob({ id, executionAttempt, eventSequence, workerGeneration },
        executionAttempt > 1 || eventSequence > 0 || workerGeneration ? "resume_job" : "run_job")
    })
    if (result.next) cursors.set(key, result.next)
    else cursors.delete(key)
    recordRecovery(kind, result)
    if (result.deferred) console.warn("[agent worker] job recoveries deferred", kind, result.deferred)
  }
  const result = await Promise.allSettled(scans.map(scan))
  if (result.some(row => row.status === "rejected")) throw new Error("RecoveryScanUnavailable")
}
