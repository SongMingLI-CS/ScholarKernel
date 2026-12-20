import type { Prisma } from "../../../generated/prisma/client"

export type RevisionMode = "plain" | "collaborative" | "version_gap" | "content_mismatch" | "missing_snapshot"
export type RevisionReview = {
  version: number
  content: string
  revisionVersion: number | null
  revisionContent: string | null
  snapshot: boolean
  mode: RevisionMode
}

type TextVersion = { version: number; content: string }

/** Never re-seed over an existing Yjs lineage. Plain legacy revisions can
 * still be seeded when their text and version exactly match the document. */
export function revisionMode(doc: TextVersion, latest: TextVersion | undefined, snapshotVersion?: number): RevisionMode {
  if (!latest) return snapshotVersion == null ? "plain" : "missing_snapshot"
  if (latest.version !== doc.version) return "version_gap"
  if (latest.content !== doc.content) return "content_mismatch"
  if (snapshotVersion == null) return "plain"
  return snapshotVersion === latest.version ? "collaborative" : "missing_snapshot"
}

/** Caller has verified ownership, and holds a document lock for writes.
 * One statement gives an internally consistent comparison, without binary state. */
export async function readRevisionReview(tx: Prisma.TransactionClient, conversationId: string, id: string) {
  const [row] = await tx.$queryRaw<(Omit<RevisionReview, "mode" | "snapshot"> & { snapshotVersion: number | null })[]>`
    SELECT d.version, d.content, tip.version AS "revisionVersion", tip.content AS "revisionContent",
      (SELECT r.version FROM "DocumentRevision" r WHERE r."documentId" = d.id AND r.state IS NOT NULL
        ORDER BY r.version DESC LIMIT 1) AS "snapshotVersion"
    FROM "Document" d LEFT JOIN LATERAL (
      SELECT version, content FROM "DocumentRevision" WHERE "documentId" = d.id ORDER BY version DESC LIMIT 1
    ) tip ON true
    WHERE d.id = ${id} AND d."conversationId" = ${conversationId}
  `
  if (!row) return null
  const { snapshotVersion, ...review } = row
  const tip = row.revisionVersion === null || row.revisionContent === null
    ? undefined : { version: row.revisionVersion, content: row.revisionContent }
  return {
    ...review, mode: revisionMode(review, tip, snapshotVersion ?? undefined),
    snapshot: snapshotVersion !== null && snapshotVersion === row.revisionVersion,
  } satisfies RevisionReview
}
