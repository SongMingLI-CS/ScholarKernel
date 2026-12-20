import { recordHeartbeat, recordRecoveryBacklog } from "@/lib/ops/observability"
import type { Worker } from "bullmq"
import type { PrismaClient } from "../../generated/prisma/client"
import { assertRuntimeRole } from "@/lib/ops/runtime-role"
import { BEAT_INTERVAL, publishWorkerHealth, workerIdentity, type QueueAges } from "@/lib/ops/worker-health"

type Consumer = Pick<Worker, "isRunning" | "isPaused" | "getBackend">
type Database = Pick<PrismaClient, "$queryRaw">

/** Inspect only durable dispatchable work, not completed rows, human approvals,
 * in-flight leases or document uploads deliberately waiting for retry backoff. */
export async function queueAges(db: Database) {
  const [sample] = await db.$queryRaw<(QueueAges & { expired: number; abandoned: number })[]>`
    WITH clock AS (SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now)
    SELECT
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now - (
        SELECT MIN("executionDeadline") FROM public.sk_agent_queue
        WHERE status IN ('pending','running','waiting_approval') AND "executionDeadline" <= now
      )))))::int AS expired,
      (SELECT COUNT(*) FROM public.sk_agent_queue WHERE status = 'running'
        AND "executionDeadline" > now AND "workerLeaseUntil" <= now)::int AS abandoned,
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now - (
        SELECT MIN("updatedAt") FROM public.sk_agent_queue
        WHERE status = 'pending' AND "executionDeadline" > now
      )))))::int AS "agentSeconds",
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now - (
        SELECT MIN(GREATEST("updatedAt", "ingestRetryAt")) FROM public.sk_document_queue
        WHERE status = 'queued' AND ("ingestRetryAt" IS NULL OR "ingestRetryAt" <= now)
      )))))::int AS "documentSeconds"
    FROM clock`
  if (!sample) throw new Error("MissingQueueAges")
  recordRecoveryBacklog(sample.expired, sample.abandoned)
  return { agentSeconds: sample.agentSeconds, documentSeconds: sample.documentSeconds }
}

export function startWorkerHeartbeat(url: string, db: Database, agents: Consumer, documents: Consumer) {
  const identity = workerIdentity(process.pid)
  let pending: Promise<void> | undefined
  let stopping = false
  let warning = false

  async function beat() {
    try {
      const start = performance.now()
      const clients = await Promise.all([agents, documents].flatMap(worker => {
        const backend = worker.getBackend()
        return [backend.connection.client, backend.blockingConnection?.client]
      }))
      await assertRuntimeRole("worker")
      const ages = await queueAges(db)
      if (stopping) return
      if (performance.now() - start >= BEAT_INTERVAL || clients.some(client => client?.status !== "ready") ||
          [agents, documents].some(worker => !worker.isRunning() || worker.isPaused())) throw new Error()
      await publishWorkerHealth(url, identity, ages)
      recordHeartbeat(ages)
      warning = false
    } catch {
      if (!warning) console.warn("[worker] consumer heartbeat unavailable")
      warning = true
      // A failed refresh expires in Redis. Never enqueue a write on a disconnected client.
    }
  }

  function tick() {
    pending ??= beat().finally(() => { pending = undefined })
  }
  const timer = setInterval(tick, BEAT_INTERVAL)
  tick()
  return async () => {
    stopping = true
    clearInterval(timer)
    // Allow a final bounded Redis write to finish, not a stuck BullMQ or DB connection.
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([pending, new Promise(resolve => { timeout = setTimeout(resolve, 2000) })])
    clearTimeout(timeout)
    await publishWorkerHealth(url, identity, null).catch(() => { /* Expiration covers outages. */ })
  }
}
