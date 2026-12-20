import type { Prisma } from "../../../generated/prisma/client"
import { createHash } from "node:crypto"
import { z } from "zod"
import { appPath } from "@/lib/app-path"
import type { WorkflowCheckpoint } from "@/lib/agent/job-step-checkpoint"
import type { LibraryHit } from "./hybrid-search"
import { projectEvidence } from "./project-context"

const step = { stepKey: "project_evidence:v1", nodeType: "project_evidence" }
const manifestSchema = z.object({
  schema: z.literal(1), packingVersion: z.literal(1),
  projectId: z.string().min(1),
  mode: z.enum(["hybrid", "fts-only", "empty"]),
  ordered: z.array(z.object({
    sourceId: z.string().min(1), documentId: z.string().min(1), chunkId: z.string().min(1),
    embeddingVersion: z.string().nullable(), contentDigest: z.string().length(64),
  }).strict()).max(16),
}).strict()
type Manifest = z.infer<typeof manifestSchema>
type Scope = { userId: string; projectId: string; signal?: AbortSignal }

// Fixed-order arrays preserve nulls and exact line endings across PostgreSQL JSONB round trips.
// Hash the complete chunk because it is also displayed in the citation preview.
export function describeProjectEvidence(hit: LibraryHit) {
  const content = JSON.stringify([
    hit.title, hit.snippet, hit.doi, hit.arxivId, hit.sectionTitle, hit.page, hit.pageBasis, hit.bbox,
  ])
  return {
    sourceId: hit.source_id, documentId: hit.documentId, chunkId: hit.chunkId,
    embeddingVersion: hit.embeddingVersion ?? null,
    contentDigest: createHash("sha256").update(content).digest("hex"),
  }
}

function changed(): never { throw new Error("EvidenceChanged") }

export async function restoreProjectEvidence({ userId, projectId, signal }: Scope, value: unknown) {
  signal?.throwIfAborted()
  const { withOrganization } = await import("@/lib/auth/rbac")
  const result = await withOrganization(userId, userId, "read", tx =>
    readEvidence(tx, { userId, projectId }, value)
  ).catch(error => {
    if (error instanceof Error && error.message === "Forbidden") return changed()
    throw error
  })
  signal?.throwIfAborted()
  return result
}

async function readEvidence(tx: Prisma.TransactionClient, { userId, projectId }: Scope, value: unknown, lock = false) {
  const data = manifestSchema.safeParse(value)
  if (!data.success || data.data.projectId !== projectId) return changed()
  const { ordered } = data.data
  if (new Set(ordered.map(row => row.documentId)).size !== ordered.length ||
      ordered.some((row, i) => row.sourceId !== String(i + 1))) return changed()
  const owner = await tx.project.findFirst({
    where: { id: projectId, userId, organizationId: userId }, select: { id: true },
  })
  if (!owner) return changed()
  if (!ordered.length) return []
  if (lock) {
    // Writers replace all passages under a parent document lock. Hold the same
    // documents in a stable order through publication without taking write permissions on chunks.
    const docs = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "LibraryDocument" WHERE "projectId" = ${projectId} AND "userId" = ${userId}
        AND "organizationId" = ${userId} AND status = 'ready' AND id = ANY(${ordered.map(row => row.documentId)}::text[])
      ORDER BY id FOR SHARE
    `
    if (docs.length !== ordered.length) return changed()
  }
  const rows = await tx.documentChunk.findMany({
    where: {
      id: { in: ordered.map(row => row.chunkId) },
      document: { userId, organizationId: userId, projectId, status: "ready" },
    },
    select: {
      id: true, documentId: true, text: true, page: true, pageBasis: true, bbox: true, sectionTitle: true,
      document: { select: { title: true, doi: true, arxivId: true, embeddingVersion: true } },
    },
  })
  const byId = new Map(rows.map(row => [row.id, row]))
  const result = ordered.map(item => {
    const row = byId.get(item.chunkId)
    if (!row || row.documentId !== item.documentId || row.document.embeddingVersion !== item.embeddingVersion) return changed()
    const hit: LibraryHit = {
      source_id: item.sourceId, chunkId: row.id, documentId: row.documentId,
      title: row.document.title, doi: row.document.doi ?? undefined, arxivId: row.document.arxivId ?? undefined,
      embeddingVersion: row.document.embeddingVersion, snippet: row.text,
      sectionTitle: row.sectionTitle, page: row.page, pageBasis: row.pageBasis,
      bbox: Array.isArray(row.bbox) && row.bbox.every(n => typeof n === "number") ? row.bbox as number[] : null,
      url: appPath("/api/documents/" + encodeURIComponent(row.documentId) + "/preview?chunkId=" + encodeURIComponent(row.id)),
    }
    if (describeProjectEvidence(hit).contentDigest !== item.contentDigest) return changed()
    return hit
  })
  if (projectEvidence(result).sources.length !== ordered.length) return changed()
  return result
}

// Reuse the billing/job transaction rather than opening another connection. A
// failed database read must defer the commit. Only a definite mismatch is terminal.
export async function jobEvidenceCurrent(
  tx: Prisma.TransactionClient, jobId: string, scope: Scope, mode: "resume" | "publish",
) {
  const { userId, projectId } = scope
  const [member] = await tx.$queryRaw<Array<{ role: string }>>`
    SELECT role FROM "OrganizationMember" WHERE "organizationId" = ${userId} AND "userId" = ${userId} FOR SHARE
  `
  if (!member) return false
  const saved = await tx.agentJobStep.findUnique({
    where: { jobId_stepKey: { jobId, stepKey: step.stepKey } }, select: { status: true, output: true },
  })
  if (saved?.status !== "done") {
    if (mode === "publish") return false
    const dependent = await tx.agentJobStep.findFirst({
      where: { jobId, status: "done", stepKey: { not: "plan" } }, select: { id: true },
    })
    return !dependent && !!await tx.project.findFirst({
      where: { id: projectId, userId, organizationId: userId }, select: { id: true },
    })
  }
  try {
    await readEvidence(tx, scope, saved.output, true)
    return true
  } catch (error) {
    if (error instanceof Error && error.message === "EvidenceChanged") return false
    throw error
  }
}

export async function prepareProjectEvidence(input: Scope & {
  query: string; limit: number; checkpoint?: WorkflowCheckpoint; legacyReview?: boolean; localOnly?: boolean
}): Promise<LibraryHit[]> {
  const { checkpoint, query, limit, userId, projectId, signal, localOnly } = input
  signal?.throwIfAborted()
  if (checkpoint?.completed.has(step.stepKey)) {
    return restoreProjectEvidence(input, checkpoint.completed.get(step.stepKey))
  }
  // A plan alone predates the first evidence-dependent task. Never reinterpret a saved answer.
  if (input.legacyReview || (checkpoint && [...checkpoint.completed.keys()].some(key => key !== "plan"))) return changed()
  await checkpoint?.save({ ...step, status: "running" })
  const manifest: Manifest = { schema: 1, packingVersion: 1, projectId, mode: "empty", ordered: [] }
  const hits = limit ? await (await import("./hybrid-search")).hybridSearch({
    userId, projectId, query, limit, signal, localOnly, onMode: mode => { manifest.mode = mode },
  }) : []
  signal?.throwIfAborted()
  const kept = hits.slice(0, projectEvidence(hits).sources.length)
  if (!checkpoint) return kept
  manifest.ordered = kept.map(describeProjectEvidence)
  if (kept.some((h, i) => h.source_id !== String(i + 1)) ||
      new Set(kept.map(h => h.documentId)).size !== kept.length) return changed()
  await checkpoint.save({ ...step, status: "done", output: manifestSchema.parse(manifest) })
  // A missing project and an empty successful query are distinct even for the first attempt.
  if (!kept.length) return restoreProjectEvidence(input, manifest)
  return kept
}
