import { createHash } from "node:crypto"
import { embeddingVersion } from "@/lib/retrieval/embedding-version"
import { embedTexts } from "@/lib/retrieval/hybrid-search"
import {
  checkpointBatch, claimDocument, DOCUMENT_RENEW_MS, failDocument, publishDocument,
  renewDocument, reusableHashes, type DocumentTask, type IngestFailure,
} from "./ingest-store"

const batchSize = 32
const invalidSource = new Set(["InvalidUpload", "InvalidObjectSize", "PageLimit", "ChunkLimit", "InvalidChunkCount"])

export function inputHash(text: string) {
  return createHash("sha256").update(text).digest("hex")
}

/** The queue is a wake-up only. Every external embedding batch is preceded
 * by a fresh ownership check and followed by its own durable commit. */
export async function ingestDocument(task: DocumentTask) {
  const doc = await claimDocument(task)
  if (!doc) return "stale" as const
  const lost = new AbortController()
  const signal = AbortSignal.any([lost.signal, AbortSignal.timeout(60 * 60_000)])
  let renewing = false
  const heartbeat = setInterval(async () => {
    if (renewing || signal.aborted) return
    renewing = true
    try {
      if (!await renewDocument(task)) lost.abort()
    } catch {
      // When ownership is uncertain, let reconciliation decide, not this worker.
      lost.abort()
    } finally {
      renewing = false
    }
  }, DOCUMENT_RENEW_MS)
  heartbeat.unref()

  let phase: IngestFailure = "extract_failed"
  try {
    const { extractLibraryDocument } = await import("./library-layout")
    const extracted = await extractLibraryDocument(doc, doc.localOnly)
    signal.throwIfAborted()
    phase = "embedding_failed"
    const version = embeddingVersion(doc.localOnly)
    const hashes = extracted.chunks.map(chunk => inputHash(chunk.text))
    const unique = new Map(hashes.map((hash, i) => [hash, extracted.chunks[i].text]))
    const cached = await reusableHashes(task, version, Array.from(unique.keys()))
    if (!cached) return "stale" as const
    const missing = Array.from(unique).filter(([hash]) => !cached.has(hash))
    for (let offset = 0; offset < missing.length; offset += batchSize) {
      const batch = missing.slice(offset, offset + batchSize)
      signal.throwIfAborted()
      if (!await renewDocument(task, !doc.localOnly && !!process.env.EMBEDDING_API_URL)) return "stale" as const
      if (embeddingVersion(doc.localOnly) !== version) throw new Error("EmbeddingVersionChanged")
      const vectors = await embedTexts(batch.map(([, text]) => text), { signal, localOnly: doc.localOnly })
      signal.throwIfAborted()
      if (embeddingVersion(doc.localOnly) !== version) throw new Error("EmbeddingVersionChanged")
      if (!await checkpointBatch(task, version, batch.map(([hash]) => hash), vectors)) return "stale" as const
    }
    signal.throwIfAborted()
    if (embeddingVersion(doc.localOnly) !== version) throw new Error("EmbeddingVersionChanged")
    phase = "index_failed"
    return await publishDocument(task, version, hashes, extracted) ? "ready" as const : "stale" as const
  } catch (error) {
    if (lost.signal.aborted) return "stale" as const
    const permanent = phase === "extract_failed" && error instanceof Error && invalidSource.has(error.message)
    return failDocument(task, permanent ? "invalid_source" : phase)
  } finally {
    clearInterval(heartbeat)
  }
}
