import type { Prisma } from "../../../generated/prisma/client"
import { Bm25Index } from "@/lib/document/bm25"
import { buildDocumentChunkRows, indexDocumentChunkEmbeddings } from "@/lib/document/document-chunk-index"
import { configuredLocalEmbeddingProvider, cosineSimilarity, readStoredEmbedding } from "@/lib/document/embedding-gateway"
import { rerankWithLocalService } from "@/lib/document/rerank-gateway"
import { conversationOwnerWhere } from "@/lib/auth-user"
import { prisma } from "@/lib/prisma"
import { fuseAcademicSearchHits } from "@/lib/tools/academic-search-strategy"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

const RECALL_TOP_K = 28
const DEFAULT_TOP_K = 8
const MAX_CHUNK_SCAN = 1000
const MAX_LAZY_EMBEDDINGS_PER_QUERY = 128
const MAX_EVIDENCE_CHARS = 1400

function isReferenceSection(section: string): boolean {
  return /^(?:references?|bibliography|参考文献)$/i.test(section.trim())
}

export type LocalChunkSearchResult = {
  hits: AcademicSearchHit[]
  retrievers: { bm25: boolean; dense: boolean; rrf: boolean; reranker: string | null }
  scannedChunks: number
  embeddingModel?: string
  embeddingRevision?: string
}

function toHit(row: {
  id: string
  documentId: string
  section: string
  pageNumber: number | null
  content: string
  document: { title: string }
}, score: { retrievalScore?: number; denseScore?: number; retrieverModel?: string } = {}): AcademicSearchHit {
  return {
    source_id: "",
    title: `${row.document.title} · ${row.section}`,
    url: `scholarkernel://documents/${encodeURIComponent(row.documentId)}/chunks/${encodeURIComponent(row.id)}`,
    snippet: row.content.slice(0, MAX_EVIDENCE_CHARS),
    source: "ScholarKernel local document",
    sourceKind: "local_document",
    documentId: row.documentId,
    chunkId: row.id,
    section: row.section,
    ...(row.pageNumber ? { pageNumber: row.pageNumber } : {}),
    ...score,
  }
}

function safeConfiguredEmbeddingProvider() {
  try {
    return configuredLocalEmbeddingProvider()
  } catch (error) {
    console.warn("[local retrieval] embedding configuration invalid; using BM25 only", error)
    return null
  }
}

export async function searchConversationDocumentChunks(
  userId: string,
  conversationId: string,
  query: string,
  topK = DEFAULT_TOP_K
): Promise<LocalChunkSearchResult> {
  const empty = (): LocalChunkSearchResult => ({ hits: [], retrievers: { bm25: false, dense: false, rrf: false, reranker: null }, scannedChunks: 0 })
  const normalizedQuery = query.trim()
  if (!userId || !conversationId || !normalizedQuery) return empty()

  const ownerWhere = conversationOwnerWhere(userId)
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, ...ownerWhere },
    select: { id: true },
  })
  if (!conversation) return empty()

  const legacyDocuments = await prisma.document.findMany({
    where: { conversationId, chunks: { none: {} }, content: { not: "" } },
    orderBy: { updatedAt: "desc" },
    take: 100,
    select: { id: true, content: true },
  })
  for (const document of legacyDocuments) {
    const rows = buildDocumentChunkRows(document.id, document.content)
    if (rows.length) await prisma.documentChunk.createMany({ data: rows, skipDuplicates: true })
  }

  const relationFilter: Prisma.DocumentChunkWhereInput = {
    document: { is: { conversationId, conversation: { is: ownerWhere } } },
  }
  const rows = await prisma.documentChunk.findMany({
    where: relationFilter,
    orderBy: [{ documentId: "asc" }, { chunkIndex: "asc" }],
    take: MAX_CHUNK_SCAN,
    select: {
      id: true,
      documentId: true,
      chunkIndex: true,
      section: true,
      pageNumber: true,
      content: true,
      embedding: true,
      embeddingModel: true,
      embeddingRevision: true,
      document: { select: { id: true, title: true } },
    },
  })
  if (!rows.length) return empty()

  const searchableRows = rows.filter((row) => !isReferenceSection(row.section))
  const lexicalChunks = searchableRows.map((row, index) => ({
    text: `${row.document.title}\n${row.section}\n${row.content}`,
    metadata: { index, section: row.section, ...(row.pageNumber ? { page: row.pageNumber } : {}) },
  }))
  const lexicalResults = new Bm25Index(lexicalChunks).search(normalizedQuery, RECALL_TOP_K)
  const lexical = lexicalResults.map(({ chunk, score }) => {
    const row = searchableRows[chunk.metadata.index]!
    return toHit(row, { retrievalScore: score, retrieverModel: "bm25-char-bigram-v1" })
  })

  const provider = safeConfiguredEmbeddingProvider()
  let queryVector: number[] | null = null
  let embeddingModel: string | undefined
  let embeddingRevision: string | undefined
  if (provider) {
    try {
      const queryEmbedding = await provider.embedBatch([normalizedQuery], "query")
      queryVector = queryEmbedding.vectors[0] ?? null
      embeddingModel = queryEmbedding.model
      embeddingRevision = queryEmbedding.revision
    } catch (error) {
      console.warn("[local retrieval] query embedding failed; using BM25 only", error)
    }
  }

  if (provider && queryVector) {
    const stale = searchableRows
      .filter((row) => !row.embedding || row.embeddingModel !== provider.model || row.embeddingRevision !== provider.revision)
      .slice(0, MAX_LAZY_EMBEDDINGS_PER_QUERY)
    if (stale.length) {
      try {
        const staleByDocument = new Map<string, string[]>()
        for (const row of stale) staleByDocument.set(row.documentId, [...(staleByDocument.get(row.documentId) ?? []), row.id])
        for (const [documentId, ids] of staleByDocument) await indexDocumentChunkEmbeddings(documentId, ids)
      } catch (error) {
        console.warn("[local retrieval] lazy embedding index failed; using available vectors", error)
      }
    }
  }

  const currentRows = provider && queryVector
    ? await prisma.documentChunk.findMany({
        where: { ...relationFilter, id: { in: rows.map((row) => row.id) } },
        orderBy: [{ documentId: "asc" }, { chunkIndex: "asc" }],
        take: MAX_CHUNK_SCAN,
        select: {
          id: true,
          documentId: true,
          chunkIndex: true,
          section: true,
          pageNumber: true,
          content: true,
          embedding: true,
          embeddingModel: true,
          embeddingRevision: true,
          document: { select: { id: true, title: true } },
        },
      })
    : rows
  const dense = provider && queryVector
    ? currentRows.filter((row) => !isReferenceSection(row.section)).flatMap((row) => {
        if (row.embeddingModel !== embeddingModel || row.embeddingRevision !== embeddingRevision) return []
        const vector = readStoredEmbedding(row.embedding)
        if (!vector) return []
        const score = cosineSimilarity(queryVector!, vector)
        return Number.isFinite(score) ? [toHit(row, { denseScore: score, retrieverModel: `${embeddingModel}@${embeddingRevision}` })] : []
      }).sort((a, b) => (b.denseScore ?? -Infinity) - (a.denseScore ?? -Infinity) || (a.chunkId ?? "").localeCompare(b.chunkId ?? ""))
        .slice(0, RECALL_TOP_K)
    : []

  const fused = fuseAcademicSearchHits([lexical, dense], Math.max(1, Math.min(20, topK)))
  let hits = fused
  let reranker: string | null = null
  try {
    const result = await rerankWithLocalService(normalizedQuery, fused.map((hit) => `${hit.title}\n${hit.snippet ?? ""}`))
    if (result) {
      reranker = `${result.model}@${result.revision}`
      hits = [...result.scores]
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, Math.max(1, Math.min(20, topK)))
        .map((row, index) => ({ ...fused[row.index]!, source_id: String(index + 1), rerankScore: row.score, rerankerModel: reranker! }))
    }
  } catch (error) {
    console.warn("[local retrieval] CrossEncoder unavailable; preserving RRF order", error)
  }

  return {
    hits,
    retrievers: { bm25: lexical.length > 0, dense: dense.length > 0, rrf: dense.length > 0 && lexical.length > 0, reranker },
    scannedChunks: rows.length,
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(embeddingRevision ? { embeddingRevision } : {}),
  }
}
