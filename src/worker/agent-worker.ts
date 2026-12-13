import { Prisma } from "../../generated/prisma/client"
import { requeueAbandonedJob } from "@/lib/agent-job-lease"
import { context, propagation } from "@opentelemetry/api"
import { Worker } from "bullmq"
import { executeAgentJob } from "@/lib/agent-job-runner"
import { getStreamJobStatus } from "@/lib/agent-job-store"
import { agentQueueName, dispatchAgentJob, type AgentQueuePayload } from "@/lib/agent-queue"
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

/** Recover expired leases and missed dispatches. Discovery exposes only queue
 * metadata; every mutation is tenant-scoped and rechecks ownership in SQL. */
export async function reconcileJobs(userId?: string) {
  const filter = userId ? Prisma.sql`AND "userId" = ${userId}` : Prisma.empty
  const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`
  const expired = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM sk_agent_queue
    WHERE status IN ('pending', 'running', 'waiting_approval') AND "executionDeadline" <= ${now} ${filter}
    ORDER BY "executionDeadline", id LIMIT 100
  `
  // Settle expired holds first; a hard timeout must never acquire a new lease.
  // A single unavailable ledger / job must not starve unrelated tenants or
  // the pending dispatch pass. Failed rows remain eligible on the next sweep.
  let deferred = 0
  for (const { id } of expired) {
    try { await getStreamJobStatus(id) } catch { deferred++ }
  }
  const abandoned = await prisma.$queryRaw<{ id: string; executionAttempt: number; workerGeneration: number }[]>`
    SELECT id, "executionAttempt", "workerGeneration" FROM sk_agent_queue
    WHERE status = 'running' AND "workerLeaseUntil" <= ${now} AND "executionDeadline" > ${now} ${filter}
    ORDER BY "workerLeaseUntil", id LIMIT 100
  `
  for (const job of abandoned) {
    try { await requeueAbandonedJob(job.id, job.executionAttempt, job.workerGeneration) }
    catch { deferred++ }
  }
  if (deferred) console.warn("[agent worker] job recoveries deferred", deferred)

  // A fresh generation also changes the BullMQ ID, bypassing any stranded
  // Redis lock. Duplicate/stale deliveries are harmless at claim time.
  const pending = await prisma.$queryRaw<AgentQueuePayload[]>`
    SELECT id, "executionAttempt", "eventSequence", "workerGeneration" FROM sk_agent_queue
    WHERE status = 'pending' AND "executionDeadline" > ${now} ${filter}
    ORDER BY "executionDeadline", id LIMIT 100
  `
  await Promise.all(pending.map(job =>
    dispatchAgentJob(job, job.executionAttempt > 1 || job.eventSequence > 0 || job.workerGeneration ? "resume_job" : "run_job")
  ))
}
