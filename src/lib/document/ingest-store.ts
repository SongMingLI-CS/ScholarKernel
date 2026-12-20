import { randomUUID } from "node:crypto"
import { Prisma, type LibraryDocument } from "../../../generated/prisma/client"
import { withOrganization } from "@/lib/auth/rbac"
import { ProjectPolicyChanged } from "./external-request"
import { projectProvidersAllowed } from "@/lib/retrieval/project-policy"
import { searchTerms } from "@/lib/retrieval/lexical-text"
import type { extractLibraryDocument } from "./library-layout"

export type DocumentTask = { id: string; userId: string; ingestGeneration: number }
export type IngestFailure = "invalid_source" | "extract_failed" | "embedding_failed" | "index_failed" | "lease_expired" | "policy_changed"
type Extracted = Awaited<ReturnType<typeof extractLibraryDocument>>
const now = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`
const nextLease = Prisma.sql`${now} + INTERVAL '30 seconds'`
export const DOCUMENT_RENEW_MS = 8_000
export const MAX_INGEST_ATTEMPTS = 3

function identity({ id, userId, ingestGeneration }: DocumentTask) {
  return Prisma.sql`id = ${id} AND "userId" = ${userId} AND "organizationId" = ${userId}
    AND "ingestGeneration" = ${ingestGeneration}`
}

export function claimDocument(task: DocumentTask) {
  return withOrganization(task.userId, task.userId, "write", async tx => {
    const [document] = await tx.$queryRaw<LibraryDocument[]>`
      UPDATE "LibraryDocument"
      SET status = 'processing', "ingestLeaseUntil" = ${nextLease}, "ingestRetryAt" = NULL, "updatedAt" = ${now}
      WHERE ${identity(task)} AND status = 'queued'
        AND ("ingestRetryAt" IS NULL OR "ingestRetryAt" <= ${now})
      RETURNING *
    `
    return document ? { ...document, localOnly: !await projectProvidersAllowed(tx, task.userId) } : null
  })
}

// A queued statement can outlive its lease while waiting on another
// transaction. Evaluate expiry after locking, also for heartbeat and failure.
function lockedDocument(task: DocumentTask, expired = false) {
  const expiry = expired ? Prisma.sql`"ingestLeaseUntil" <= ${now}` : Prisma.sql`"ingestLeaseUntil" > ${now}`
  return Prisma.sql`
    WITH locked AS MATERIALIZED (
      SELECT id, "ingestLeaseUntil" FROM "LibraryDocument"
      WHERE ${identity(task)} AND status = 'processing' FOR UPDATE
    )
    SELECT id FROM locked WHERE ${expiry}`
}

export function renewDocument(task: DocumentTask, beforeExternalBatch = false) {
  return withOrganization(task.userId, task.userId, "write", async tx => {
    if (beforeExternalBatch && !await projectProvidersAllowed(tx, task.userId)) throw new ProjectPolicyChanged()
    return (await tx.$executeRaw`
      UPDATE "LibraryDocument" SET "ingestLeaseUntil" = ${nextLease}
      WHERE id IN (${lockedDocument(task)})
    `) === 1
  })
}

// Both automatic retry and takeover fence the previous delivery, even if
// the old BullMQ lock is still live. Retry count is durable across Redis loss.
export function failDocument(task: DocumentTask, code: IngestFailure) {
  const expired = code === "lease_expired"
  const terminal = Prisma.sql`("ingestFailures" + 1 >= ${MAX_INGEST_ATTEMPTS} OR ${code === "invalid_source"})`
  return withOrganization(task.userId, task.userId, "write", async tx => {
    const [result] = await tx.$queryRaw<(DocumentTask & { status: string; ingestFailures: number })[]>`
      UPDATE "LibraryDocument"
      SET "ingestFailures" = "ingestFailures" + 1, "ingestError" = ${code}, "updatedAt" = ${now},
          "ingestLeaseUntil" = NULL, "ingestGeneration" = "ingestGeneration" + 1,
          status = CASE WHEN ${terminal} THEN 'failed' ELSE 'queued' END,
          "ingestRetryAt" = CASE WHEN ${terminal} OR ${expired} THEN NULL
            ELSE ${now} + (1 + "ingestFailures") * INTERVAL '1 second' END
      WHERE id IN (${lockedDocument(task, expired)})
      RETURNING id, "userId", status, "ingestGeneration", "ingestFailures"
    `
    if (!result) return "stale" as const
    if (result.status === "failed") return "failed" as const
    return { retry: { id: result.id, userId: result.userId, ingestGeneration: result.ingestGeneration },
      delayMs: expired ? 0 : result.ingestFailures * 1000 }
  })
}

// Acquire only around a checkpoint or the final atomic publication, never
// around object I/O, parsing or an embedding request.
async function lockLease(tx: Prisma.TransactionClient, task: DocumentTask) {
  const [row] = await tx.$queryRaw<{ id: string }[]>(lockedDocument(task))
  return !!row
}

export function reusableHashes(task: DocumentTask, version: string, hashes: string[]) {
  return withOrganization(task.userId, task.userId, "write", async tx => {
    if (!await lockLease(tx, task)) return null
    await tx.documentIngestCheckpoint.deleteMany({
      where: { documentId: task.id, OR: [{ embeddingVersion: { not: version } }, { inputHash: { notIn: hashes } }] },
    })
    const cached = await tx.documentIngestCheckpoint.findMany({
      where: { documentId: task.id, embeddingVersion: version }, select: { inputHash: true },
    })
    return new Set(cached.map(row => row.inputHash))
  })
}

export function checkpointBatch(task: DocumentTask, version: string, hashes: string[], vectors: number[][], external = false) {
  if (hashes.length !== vectors.length || vectors.some(v => v.length !== 1536 || !v.every(Number.isFinite))) {
    throw new Error("InvalidEmbeddings")
  }
  const rows = hashes.map((hash, i) => ({ hash, vector: vectors[i] }))
  return withOrganization(task.userId, task.userId, "write", async tx => {
    if (!await lockLease(tx, task)) return false
    if (external && !await projectProvidersAllowed(tx, task.userId)) throw new ProjectPolicyChanged()
    await tx.$executeRaw`
      INSERT INTO "DocumentIngestCheckpoint" ("documentId", "inputHash", "embeddingVersion", embedding)
      SELECT ${task.id}, c.hash, ${version}, c.vector::text::vector
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS c(hash text, vector jsonb)
      ON CONFLICT ("documentId", "inputHash") DO NOTHING
    `
    return true
  })
}

export function publishDocument(task: DocumentTask, version: string, hashes: string[], extracted: Extracted, external = false) {
  const { chunks, ...metadata } = extracted
  // Only passage metadata crosses this boundary. Vectors stay in PostgreSQL.
  return withOrganization(task.userId, task.userId, "write", async tx => {
    if (!await lockLease(tx, task)) return false
    if (external && !await projectProvidersAllowed(tx, task.userId)) throw new ProjectPolicyChanged()
    await tx.documentChunk.deleteMany({ where: { documentId: task.id } })
    const titleTerms = searchTerms(metadata.title)
    for (let start = 0; start < chunks.length; start += 200) {
      const batch = chunks.slice(start, start + 200).map((chunk, i) => ({
        ...chunk, ordinal: start + i, id: randomUUID(), hash: hashes[start + i],
        terms: [...titleTerms, ...searchTerms(chunk.text)].join(" "),
      }))
      const count = await tx.$executeRaw`
        INSERT INTO "DocumentChunk" (id, "documentId", ordinal, text, page, "pageBasis", bbox, "sectionTitle", embedding, tsv)
        SELECT c.id, ${task.id}, c.ordinal, c.text, c.page, c."pageBasis", c.bbox, c."sectionTitle", p.embedding, to_tsvector('simple', c.terms)
        FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          AS c(id text, ordinal integer, text text, page integer, "pageBasis" text, bbox jsonb, "sectionTitle" text, hash text, terms text)
        JOIN "DocumentIngestCheckpoint" p ON p."documentId" = ${task.id}
          AND p."inputHash" = c.hash AND p."embeddingVersion" = ${version}
      `
      if (count !== batch.length) throw new Error("IncompleteCheckpoint")
    }
    await tx.documentIngestCheckpoint.deleteMany({ where: { documentId: task.id } })
    await tx.libraryDocument.update({
      where: { id: task.id, ingestGeneration: task.ingestGeneration, status: "processing" },
      data: { ...metadata, status: "ready", ingestLeaseUntil: null, ingestRetryAt: null, ingestError: null, embeddingVersion: version },
    })
    return true
  }, { timeout: 120_000 }) // HNSW maintenance for up to 5,000 passages can exceed Prisma's 5s default.
}
