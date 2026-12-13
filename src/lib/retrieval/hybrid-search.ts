import { createHash } from "node:crypto"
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

export function searchTerms(text: string) {
  const segments = text.normalize("NFKC").toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? []
  return segments.flatMap(segment => {
    if (!/\p{Script=Han}/u.test(segment) || segment.length < 2) return [segment.slice(0, 120)]
    return Array.from(segment.slice(1), (_, i) => segment.slice(i, i + 2))
  })
}

// Offline deployments use signed feature hashing. Both ingestion and query use the same vector space.
export function localEmbedding(text: string): number[] {
  const vector: number[] = Array(1536).fill(0)
  for (const term of searchTerms(text)) {
    const digest = createHash("sha256").update(term).digest()
    vector[digest.readUInt32BE() % vector.length] += (digest[4] & 1) ? 1 : -1
  }
  const norm = Math.hypot(...vector) || 1
  return vector.map(value => value / norm)
}

export async function embedTexts(texts: string[]) {
  const url = process.env.EMBEDDING_API_URL
  if (!url) return texts.map(localEmbedding)
  const vectors: number[][] = []
  for (let i = 0; i < texts.length; i += 32) {
    const input = texts.slice(i, i + 32)
    const headers = new Headers({ "Content-Type": "application/json" })
    if (process.env.EMBEDDING_API_KEY) headers.set("Authorization", "Bearer " + process.env.EMBEDDING_API_KEY)
    const response = await fetch(url, {
      method: "POST", headers, signal: AbortSignal.timeout(20_000), redirect: "error",
      body: JSON.stringify({ model: process.env.EMBEDDING_MODEL || "text-embedding-3-small", input, dimensions: 1536 }),
    })
    if (!response.ok) throw new Error("EmbeddingUnavailable")
    const { data } = await response.json() as { data: { index: number; embedding: number[] }[] }
    if (!Array.isArray(data) || data.length !== input.length) throw new Error("InvalidEmbeddings")
    data.sort((a, b) => a.index - b.index).forEach(({ index, embedding }, order) => {
      if (index !== order || !Array.isArray(embedding) || embedding.length !== 1536 || !embedding.every(Number.isFinite)) {
        throw new Error("InvalidEmbeddings")
      }
      vectors.push(embedding)
    })
  }
  return vectors
}

type Candidate = {
  id: string; documentId: string; title: string; text: string; doi: string | null; arxivId: string | null
  sectionTitle: string | null; page: number | null; bbox: number[] | null; channel: string; rank: number
}

export type LibraryHit = {
  comparison?: Comparison
  source_id: string; title: string; url: string; snippet: string; doi?: string; arxivId?: string
  sectionTitle: string | null; page: number | null; bbox: number[] | null; documentId: string; chunkId: string
}

export async function hybridSearch(input: { userId: string; projectId: string; query: string; limit?: number; includeComparison?: boolean }): Promise<LibraryHit[]> {
  const { userId, projectId, query } = input
  const limit = Math.max(1, Math.min(100, input.limit ?? 8))
  const recall = Math.max(40, limit * 4)
  const { withOrganization } = await import("@/lib/auth/rbac")
  const project = await withOrganization(userId, userId, "read", tx =>
    tx.project.findFirst({ where: { id: projectId, userId, organizationId: userId }, select: { id: true } }))
  if (!project) return []
  return traced("retrieval.hybrid", { limit }, async span => {
    const [vector] = await embedTexts([query.slice(0, 4000)])
    const terms = Array.from(new Set(searchTerms(query))).slice(0, 48).join(" | ")
    const rows = await withOrganization(userId, userId, "read", tx => tx.$queryRaw<Candidate[]>`
      WITH eligible AS NOT MATERIALIZED (
        SELECT c.id, c."documentId", d.title, d.doi, d."arxivId", c."text", c."sectionTitle", c.page, c.bbox, c.embedding, c.tsv
        FROM "DocumentChunk" c JOIN "LibraryDocument" d ON d.id = c."documentId"
        WHERE d."projectId" = ${projectId} AND d."userId" = ${userId}
          AND d."organizationId" = ${userId} AND d.status = 'ready'
      ), semantic AS (
        SELECT id, (row_number() OVER (ORDER BY embedding <=> ${JSON.stringify(vector)}::vector, id))::integer AS rank
        FROM eligible WHERE embedding IS NOT NULL ORDER BY rank LIMIT ${recall}
      ), lexical AS (
        SELECT id, (row_number() OVER (ORDER BY ts_rank_cd(tsv, q) DESC, id))::integer AS rank
        FROM eligible CROSS JOIN to_tsquery('simple', ${terms}) AS q WHERE tsv @@ q ORDER BY rank LIMIT ${recall}
      )
      SELECT e.id, e."documentId", e.title, e.doi, e."arxivId", e."text", e."sectionTitle", e.page, e.bbox, r.channel, r.rank
      FROM (
        SELECT id, 'vector' AS channel, rank FROM semantic
        UNION ALL SELECT id, 'fts', rank FROM lexical
      ) r JOIN eligible e ON e.id = r.id ORDER BY r.rank, r.channel
    `)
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
          chunkId: id, page: row.page, sectionTitle: row.sectionTitle, text: row.text,
        })
        evidence.set(row.documentId, passages)
      }
      if (byPaper.has(row.documentId)) continue
      byPaper.set(row.documentId, {
        title: row.title, snippet: row.text, source_id: String(byPaper.size + 1), chunkId: id,
        documentId: row.documentId, sectionTitle: row.sectionTitle, page: row.page, bbox: row.bbox,
        doi: row.doi ?? undefined, arxivId: row.arxivId ?? undefined,
        url: appPath("/api/documents/" + encodeURIComponent(row.documentId) + "/preview?chunkId=" + encodeURIComponent(id)),
      })
    }
    const candidates = Array.from(byPaper.values())
    const result = await rerankAcademicHits(query, candidates, { finalTopK: limit, recallLimit: recall })
    span.setAttribute("provider", result.rerankProvider)
    const byUrl = new Map(candidates.map(hit => [hit.url, hit]))
    return result.hits.map(hit => {
      const paper = byUrl.get(hit.url)!
      const passages = evidence.get(paper.documentId)
      return { ...paper, source_id: hit.source_id, ...(passages && { comparison: extractComparison(passages) }) }
    })
  })
}
