import { recordOperation } from "@/lib/ops/observability"
import { context, propagation } from "@opentelemetry/api"
import { Queue, UnrecoverableError, Worker } from "bullmq"
import { Prisma } from "../../../generated/prisma/client"
import { prisma } from "@/lib/prisma"
import { ingestDocument } from "./ingest"
import { failDocument, type DocumentTask } from "./ingest-store"
import { traced } from "@/lib/trace"

type Task = { id: string; userId: string; ingestGeneration?: number; traceparent?: string }
const name = "scholarkernel-document"
const state = globalThis as typeof globalThis & { scholarDocumentQueue?: Queue<Task> }

export async function closeDocumentQueue() {
  const queue = state.scholarDocumentQueue
  delete state.scholarDocumentQueue
  await queue?.close()
}

export async function enqueueDocuments(docs: Task[], url = process.env.REDIS_URL, delay = 0) {
  if (!docs.length) return
  if (!url) throw new Error("QueueUnavailable")
  if (!state.scholarDocumentQueue) {
    const queue = new Queue<Task>(name, {
      connection: { url, connectTimeout: 1500, commandTimeout: 2500, maxRetriesPerRequest: 1 },
      defaultJobOptions: {
        attempts: 3, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: true, removeOnFail: true,
      },
    })
    queue.on("error", () => console.warn("[library] delivery interrupted"))
    state.scholarDocumentQueue = queue
  }
  const started = performance.now()
  const carrier: Record<string, string> = {}
  propagation.inject(context.active(), carrier)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const jobs = docs.map(({ id, userId, ingestGeneration = 0 }) => ({
      name: "ingest", data: { id, userId, ingestGeneration, traceparent: carrier.traceparent },
      opts: { jobId: `${id}-g${ingestGeneration}`, delay },
    }))
    await Promise.race([
      state.scholarDocumentQueue.addBulk(jobs),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("QueueTimeout")), 3000) }),
    ])
    recordOperation("document.dispatch", started, "ok")
  } catch {
    // The durable queued rows are reconciled by each worker during Redis recovery.
    recordOperation("document.dispatch", started, "deferred")
    console.warn("[library] dispatch deferred to queue reconciliation")
  } finally {
    clearTimeout(timer)
  }
}

/** Recover both a lost dispatch and a hard-interrupted consumer. Only the
 * metadata view is unscoped; every write checks tenant, generation and time. */
export async function reconcileDocuments(redisUrl: string, userId?: string) {
  const filter = userId ? Prisma.sql`AND "userId" = ${userId}` : Prisma.empty
  const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`
  const expired = await prisma.$queryRaw<DocumentTask[]>`
    SELECT id, "userId", "ingestGeneration" FROM sk_document_queue
    WHERE status = 'processing' AND "ingestLeaseUntil" <= ${now} ${filter}
    ORDER BY "ingestLeaseUntil", id LIMIT 200
  `
  for (const task of expired) {
    try {
      await failDocument(task, "lease_expired")
    } catch {
      // A removed membership must not block recovery for other tenants.
      console.warn("[library] lease recovery deferred")
    }
  }
  const pending = await prisma.$queryRaw<DocumentTask[]>`
    SELECT id, "userId", "ingestGeneration" FROM sk_document_queue
    WHERE status = 'queued' AND ("ingestRetryAt" IS NULL OR "ingestRetryAt" <= ${now})
      AND ("ingestGeneration" > 0 OR "updatedAt" < ${now} - INTERVAL '30 seconds') ${filter}
    ORDER BY "updatedAt", id LIMIT 200
  `
  await enqueueDocuments(pending, redisUrl)
}

export function startDocumentWorker(redisUrl: string) {
  const worker = new Worker<Task>(name, async job => {
    const { id, userId, ingestGeneration = 0 } = job.data
    const parent = propagation.extract(context.active(), job.data)
    return context.with(parent, () => traced("document.ingest", {
      "document.generation": ingestGeneration,
    }, async span => {
      const outcome = await ingestDocument({ id, userId, ingestGeneration }).catch(() => {
        // Never copy a Prisma error, parser body, or upstream credential to Redis.
        throw new Error("DocumentIngestUnavailable")
      })
      if (typeof outcome === "object") {
        span.setAttribute("document.outcome", "retry")
        await enqueueDocuments([outcome.retry], redisUrl, outcome.delayMs)
      } else {
        span.setAttribute("document.outcome", outcome)
        if (outcome === "failed") throw new UnrecoverableError("DocumentIngestFailed")
      }
    }))
  }, { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 2 })
  worker.on("error", () => console.warn("[library] worker connection error"))
  worker.on("failed", () => console.warn("[library] ingestion attempt failed"))
  let reconciling: Promise<void> | undefined
  const sweep = () => {
    reconciling ??= reconcileDocuments(redisUrl)
      .catch(() => console.warn("[library] document reconciliation interrupted"))
      .finally(() => { reconciling = undefined })
  }
  const timer = setInterval(sweep, 10_000)
  sweep()
  return {
    worker,
    async close() {
      clearInterval(timer)
      await Promise.all([worker.close(), reconciling])
      await closeDocumentQueue()
    },
  }
}
