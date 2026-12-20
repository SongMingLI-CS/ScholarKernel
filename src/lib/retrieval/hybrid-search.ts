import { createHash } from "node:crypto"
import { Prisma } from "../../../generated/prisma/client"
import { configuredProjectReranker, projectProvidersAllowed, type ProjectReranker } from "./project-policy"
import { searchTerms } from "./lexical-text"
export { searchTerms } from "./lexical-text"
import { embeddingVersion } from "./embedding-version"
import { appPath } from "@/lib/app-path"
import { rerankAcademicHits } from "@/lib/document/rerank-gateway"
import { extractComparison, type Comparison, type ComparisonPassage } from "./comparison"
import { traced } from "@/lib/trace"

export function reciprocalRankFusion(lists: string[][]) {
  const scores = new Map<string, number>()
  for (const list of lists) {
    list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + i)))
  }
  return Array.from(scores.keys()).sort((a, b) => scores.get(b)! - scores.get(a)!)
}

// Frozen tokenization for already published signed-feature-hashing-v1 vectors.
function featureTermsV1(text: string) {
  const segments = text.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? []
  return segments.flatMap(segment => {
    if (!/\p{Script=Han}/u.test(segment) || segment.length < 2) return [segment.slice(0, 120)]
    return Array.from(segment.slice(1), (_, i) => segment.slice(i, i + 2))
  })
}

// Offline deployments use signed feature hashing. Both ingestion and query use the same vector space.
export function localEmbedding(text: string): number[] {
  const vector: number[] = Array(1536).fill(0)
  for (const term of featureTermsV1(text)) {
    const digest = createHash("sha256").update(term).digest()
    vector[digest.readUInt32BE() % vector.length] += (digest[4] & 1) ? 1 : -1
  }
  const norm = Math.hypot(...vector) || 1
  return vector.map(value => value / norm)
}

class EmbeddingProviderError extends Error {
  constructor(readonly code: "EmbeddingUnavailable" | "EmbeddingTimeout" | "InvalidEmbeddings") {
    super(code)
  }
}

type EmbeddingOptions = { signal?: AbortSignal; timeoutMs?: number; localOnly?: boolean }

/** Ingestion remains fail-closed. Never replace an unavailable remote space with feature hashing. */
export async function embedTexts(texts: string[], opts: EmbeddingOptions = {}) {
  opts.signal?.throwIfAborted()
  const url = !opts.localOnly && process.env.EMBEDDING_API_URL
  if (!url) return texts.map(localEmbedding)
  const vectors: number[][] = []
  for (let i = 0; i < texts.length; i += 32) {
    opts.signal?.throwIfAborted()
    const input = texts.slice(i, i + 32)
    const headers = new Headers({ "Content-Type": "application/json" })
    if (process.env.EMBEDDING_API_KEY) headers.set("Authorization", "Bearer " + process.env.EMBEDDING_API_KEY)
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 20_000)
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
    let data: unknown
    try {
      const response = await fetch(url, {
        method: "POST", headers, signal, redirect: "error",
        body: JSON.stringify({ model: process.env.EMBEDDING_MODEL || "text-embedding-3-small", input, dimensions: 1536 }),
      })
      if (!response.ok) throw new EmbeddingProviderError("EmbeddingUnavailable")
      data = (await response.json())?.data
      signal.throwIfAborted()
    } catch (error) {
      // Cancellation or an end-to-end deadline always wins over a provider outage.
      opts.signal?.throwIfAborted()
      if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        throw new EmbeddingProviderError("EmbeddingTimeout")
      }
      if (error instanceof SyntaxError) throw new EmbeddingProviderError("InvalidEmbeddings")
      if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) {
        throw new EmbeddingProviderError("EmbeddingUnavailable")
      }
      throw error
    }
    if (!Array.isArray(data) || data.length !== input.length || data.some(item => !Number.isInteger(item?.index))) {
      throw new EmbeddingProviderError("InvalidEmbeddings")
    }
    data.sort((a, b) => a.index - b.index).forEach(({ index, embedding }, order) => {
      if (index !== order || !Array.isArray(embedding) || embedding.length !== 1536 ||
          !embedding.every(x => Number.isFinite(x) && Number.isFinite(Math.fround(x))) ||
          !embedding.some(x => Math.fround(x) !== 0)) {
        throw new EmbeddingProviderError("InvalidEmbeddings")
      }
      vectors.push(embedding)
    })
  }
  return vectors
}

type Candidate = {
  embeddingVersion: string | null
  id: string; documentId: string; title: string; text: string; doi: string | null; arxivId: string | null
  sectionTitle: string | null; page: number | null; pageBasis?: string | null; bbox: number[] | null; channel: string; rank: number
}

export type LibraryHit = {
  embeddingVersion?: string | null
  comparison?: Comparison
  source_id: string; title: string; url: string; snippet: string; doi?: string; arxivId?: string
  sectionTitle: string | null; page: number | null; pageBasis?: string | null; bbox: number[] | null; documentId: string; chunkId: string
}

/**
 * Keep the scoped query exact: ordering directly by <=> allows the planner
 * to use global HNSW before the project/version filter. That can silently
 * change ties or underfill Top-K. Adding zero keeps the metric unchanged but
 * does not match the approximate index ordering (see evals/retrieval-plan.ts).
 */
export function projectDistance(vector: number[]) {
  return Prisma.sql`(embedding <=> ${JSON.stringify(vector)}::vector) + 0`
}

export async function hybridSearch(input: { userId: string; projectId: string; query: string; limit?: number; includeComparison?: boolean; signal?: AbortSignal; localOnly?: boolean; onMode?: (mode: "hybrid" | "fts-only") => void }): Promise<LibraryHit[]> {
  const { userId, projectId, query, signal } = input
  signal?.throwIfAborted()
  const limit = Math.max(1, Math.min(100, input.limit ?? 8))
  const recall = Math.max(40, limit * 4)
  const boundedQuery = query.slice(0, 4000)
  const terms = Array.from(new Set(searchTerms(boundedQuery))).slice(0, 48).join(" | ")
  if (!terms) return []
  const { withOrganization } = await import("@/lib/auth/rbac")
  const configured = configuredProjectReranker()
  const project = await withOrganization(userId, userId, "read", async tx => {
    const owner = await tx.project.findFirst({
      where: { id: projectId, userId, organizationId: userId }, select: { id: true },
    })
    if (!owner) return null
    const remoteConfigured = !!process.env.EMBEDDING_API_URL || configured !== "lexical"
    const localOnly = !!input.localOnly || (remoteConfigured && !await projectProvidersAllowed(tx, userId))
    const version = embeddingVersion(localOnly)
    // Legacy and stale-only projects need FTS, not a paid query embedding.
    const skipEmbedding = !!process.env.EMBEDDING_API_URL && !localOnly && !await tx.libraryDocument.findFirst({
      where: { userId, organizationId: userId, projectId, status: "ready", embeddingVersion: version },
      select: { id: true },
    })
    return { localOnly, version, skipEmbedding }
  })
  signal?.throwIfAborted()
  if (!project) return []
  return traced("retrieval.hybrid", { limit }, async span => {
    let vector: number[] | undefined
    try {
      if (project.skipEmbedding) {
        span.setAttribute("retrieval.fallback_reason", "NoCurrentIndex")
      } else {
        const [embedding] = await traced("retrieval.embedding", {}, () =>
          embedTexts([boundedQuery], { signal, timeoutMs: 3000, localOnly: project.localOnly }))
        if (embeddingVersion(project.localOnly) === project.version) vector = embedding
        else span.setAttribute("retrieval.fallback_reason", "EmbeddingVersionChanged")
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof EmbeddingProviderError)) throw error
      span.setAttribute("retrieval.fallback_reason", error.code)
    }
    signal?.throwIfAborted()
    input.onMode?.(vector ? "hybrid" : "fts-only")
    span.setAttribute("retrieval.mode", vector ? "hybrid" : "fts-only")
    let projectProvider: ProjectReranker = "lexical"
    // Limit before WindowAgg with deterministic ID ties. A missing or old
    // fingerprint may still match FTS, but never shares the current vector space.
    const semantic = vector ? Prisma.sql`
      SELECT id, (row_number() OVER (ORDER BY distance, id))::integer AS rank FROM (
        SELECT id, ${projectDistance(vector)} AS distance
        FROM eligible WHERE embedding IS NOT NULL AND "embeddingVersion" = ${project.version}
        ORDER BY distance, id LIMIT ${recall}
      ) nearest
    ` : Prisma.sql`SELECT NULL::text AS id, NULL::integer AS rank WHERE false`
    const rows = await traced("retrieval.db", { recall }, () =>
      withOrganization(userId, userId, "read", async tx => {
        signal?.throwIfAborted()
        const candidates = await tx.$queryRaw<Candidate[]>`
          WITH eligible AS NOT MATERIALIZED (
            SELECT c.id, c."documentId", d.title, d.doi, d."arxivId", c."text", c."sectionTitle", c.page, c."pageBasis", c.bbox, c.embedding, c.tsv, d."embeddingVersion"
            FROM "DocumentChunk" c JOIN "LibraryDocument" d ON d.id = c."documentId"
            WHERE d."projectId" = ${projectId} AND d."userId" = ${userId}
              AND d."organizationId" = ${userId} AND d.status = 'ready'
          ), semantic AS (${semantic}), lexical AS (
            SELECT id, (row_number() OVER (ORDER BY ts_rank_cd(tsv, q) DESC, id))::integer AS rank
            FROM eligible CROSS JOIN to_tsquery('simple', ${terms}) AS q WHERE tsv @@ q ORDER BY rank LIMIT ${recall}
          )
          SELECT e.id, e."documentId", e.title, e.doi, e."arxivId", e."text", e."sectionTitle", e.page, e."pageBasis", e.bbox, e."embeddingVersion", r.channel, r.rank
          FROM (
            SELECT id, 'vector' AS channel, rank FROM semantic
            UNION ALL SELECT id, 'fts', rank FROM lexical
          ) r JOIN eligible e ON e.id = r.id ORDER BY r.rank, r.channel
        `
        if (candidates.length && !project.localOnly && configured !== "lexical" &&
            configured === configuredProjectReranker() && await projectProvidersAllowed(tx, userId)) {
          projectProvider = configured
        }
        return candidates
      }))
    signal?.throwIfAborted()
    span.setAttribute("retrieval.rows", rows.length)
    const index = new Map(rows.map(row => [row.id, row]))
    const ranked = reciprocalRankFusion(["vector", "fts"].map(channel =>
      rows.filter(r => r.channel === channel).map(r => r.id)))
    // Keep the strongest passage for each paper so one long PDF cannot crowd out the rest of a review.
    const byPaper = new Map<string, LibraryHit>()
    const evidence = new Map<string, ComparisonPassage[]>()
    for (const id of ranked) {
      const row = index.get(id)!
      // Reuse already scoped retrieval candidates, never send extra passages to the reranker or agent.
      if (input.includeComparison) {
        const passages = evidence.get(row.documentId) ?? []
        if (passages.length < 8) passages.push({
          chunkId: id, page: row.page, pageBasis: row.pageBasis ?? null, sectionTitle: row.sectionTitle, text: row.text,
        })
        evidence.set(row.documentId, passages)
      }
      if (byPaper.has(row.documentId)) continue
      byPaper.set(row.documentId, {
        title: row.title, snippet: row.text, source_id: String(byPaper.size + 1), chunkId: id,
        embeddingVersion: row.embeddingVersion ?? null,
      documentId: row.documentId, sectionTitle: row.sectionTitle, page: row.page, pageBasis: row.pageBasis ?? null, bbox: row.bbox,
        doi: row.doi ?? undefined, arxivId: row.arxivId ?? undefined,
        url: appPath("/api/documents/" + encodeURIComponent(row.documentId) + "/preview?chunkId=" + encodeURIComponent(id)),
      })
    }
    const candidates = Array.from(byPaper.values())
    const result = await traced("retrieval.rerank", {}, () =>
      rerankAcademicHits(boundedQuery, candidates, { finalTopK: limit, recallLimit: recall, signal, projectProvider }))
    signal?.throwIfAborted()
    span.setAttribute("retrieval.candidates", result.recallCount)
    span.setAttribute("retrieval.results", result.hits.length)
    span.setAttribute("provider", result.rerankProvider)
    const byUrl = new Map(candidates.map(hit => [hit.url, hit]))
    return result.hits.map(hit => {
      const paper = byUrl.get(hit.url)!
      const passages = evidence.get(paper.documentId)
      return { ...paper, source_id: hit.source_id, ...(passages && { comparison: extractComparison(passages) }) }
    })
  })
}
