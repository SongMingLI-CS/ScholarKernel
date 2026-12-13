import { randomUUID } from "node:crypto"
import { context, propagation } from "@opentelemetry/api"
import { Queue, Worker } from "bullmq"
import { withOrganization } from "@/lib/auth/rbac"
import { prisma } from "@/lib/prisma"
import { embedTexts, searchTerms } from "@/lib/retrieval/hybrid-search"
import { traced } from "@/lib/trace"

type Task = { id: string; userId: string; traceparent?: string }
const name = "scholarkernel-document"
const state = globalThis as typeof globalThis & { scholarDocumentQueue?: Queue<Task> }

export async function closeDocumentQueue() {
  const queue = state.scholarDocumentQueue
  delete state.scholarDocumentQueue
  await queue?.close()
}

export async function enqueueDocuments(docs: Task[], url = process.env.REDIS_URL) {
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
  const carrier: Record<string, string> = {}
  propagation.inject(context.active(), carrier)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const jobs = docs.map(({ id, userId }) => ({
      name: "ingest", data: { id, userId, traceparent: carrier.traceparent }, opts: { jobId: id },
    }))
    await Promise.race([
      state.scholarDocumentQueue.addBulk(jobs),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("QueueTimeout")), 3000) }),
    ])
  } catch {
    // The durable queued rows are reconciled by each worker during Redis recovery.
    console.warn("[library] dispatch deferred to queue reconciliation")
  } finally {
    clearTimeout(timer)
  }
}

async function ingest({ id, userId }: Task) {
  const where = { id, userId, organizationId: userId, status: "queued" }
  const doc = await withOrganization(userId, userId, "write", tx => tx.libraryDocument.findFirst({ where }))
  if (!doc) return
  const { extractLibraryDocument } = await import("./library-layout")
  const { chunks, ...metadata } = await extractLibraryDocument(doc)
  const vectors = await embedTexts(chunks.map(c => c.text))
  await withOrganization(userId, userId, "write", async tx => {
    // The status transition and passage replacement commit together, including after a stalled-job replay.
    const locked = await tx.libraryDocument.updateMany({ where, data: { ...metadata, status: "ready" } })
    if (!locked.count) return
    await tx.documentChunk.deleteMany({ where: { documentId: id } })
    for (let offset = 0; offset < chunks.length; offset += 100) {
      const batch = chunks.slice(offset, offset + 100).map((chunk, i) => ({
        ...chunk, id: randomUUID(), ordinal: offset + i, embedding: vectors[offset + i],
        terms: searchTerms(metadata.title + " " + chunk.text).join(" "),
      }))
      await tx.$executeRaw`
        INSERT INTO "DocumentChunk" (id, "documentId", ordinal, text, page, bbox, "sectionTitle", embedding, tsv)
        SELECT id, ${id}, ordinal, text, page, bbox, "sectionTitle", embedding::text::vector, to_tsvector('simple', terms)
        FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          AS c(id text, ordinal integer, text text, page integer, bbox jsonb, "sectionTitle" text, embedding jsonb, terms text)
      `
    }
  })
}

export function startDocumentWorker(redisUrl: string) {
  const worker = new Worker<Task>(name, async job => {
    const { id, userId } = job.data
    try {
      const parent = propagation.extract(context.active(), job.data)
      await context.with(parent, () => traced("document.ingest", { "document.id": id }, () => ingest(job.data)))
    } catch {
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
        await withOrganization(userId, userId, "write", tx => tx.libraryDocument.updateMany({
          where: { id, userId, organizationId: userId, status: "queued" }, data: { status: "failed" },
        }))
      }
      throw new Error("DocumentIngestFailed")
    }
  }, { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 2 })
  worker.on("error", () => console.warn("[library] worker connection error"))
  worker.on("failed", () => console.warn("[library] ingestion attempt failed"))
  async function reconcile() {
    try {
      const pending = await prisma.libraryDocument.findMany({
        where: { status: "queued", updatedAt: { lt: new Date(Date.now() - 30_000) } },
        select: { id: true, userId: true }, orderBy: { updatedAt: "asc" }, take: 200,
      })
      await enqueueDocuments(pending, redisUrl)
    } catch {
      console.warn("[library] queued document reconciliation interrupted")
    }
  }
  const timer = setInterval(reconcile, 30_000)
  return {
    async close() {
      clearInterval(timer)
      await worker.close()
      await closeDocumentQueue()
    },
  }
}
