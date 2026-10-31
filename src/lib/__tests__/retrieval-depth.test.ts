import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ rerank: vi.fn(), findMany: vi.fn() }))
vi.mock("@/lib/prisma", () => ({ prisma: { document: { findMany: async () => [] }, documentChunk: { findMany: state.findMany } } }))
vi.mock("@/lib/document/embedding-gateway", () => ({ configuredLocalEmbeddingProvider: () => null, readStoredEmbedding: () => null, cosineSimilarity: () => 0 }))
vi.mock("@/lib/document/rerank-gateway", async importOriginal => ({ ...await importOriginal<object>(), rerankWithLocalService: state.rerank }))
import { normalizeRetrievalDepth } from "@/lib/document/retrieval-depth"
import { searchConversationDocumentChunks } from "@/lib/document/search-conversation-chunks"

beforeEach(() => {
  state.findMany.mockImplementation(async (args: { where: { id?: unknown } }) => args.where.id ? [] :
    Array.from({ length: 100 }, (_, index) => ({ id: `chunk-${String(index).padStart(3, "0")}`, documentId: "doc", section: "Results", pageNumber: index === 49 ? 7 : null, content: `battery 电池 evidence marker-${index}`, embedding: null, document: { id: "doc", title: "Study" } })))
  state.rerank.mockImplementation(async (_query: string, docs: string[]) => ({ model: "mock-reranker", revision: "r2", scores: docs.map((text, index) => ({ index, score: text.includes("marker-49") ? 100 : -index })) }))
})

describe("retrieval depth", () => {
  it("keeps legacy final top-k separate from bounded candidate defaults", () => {
    expect(normalizeRetrievalDepth(8)).toEqual({ retrievalCandidateK: 28, rerankCandidateK: 28, finalTopK: 8 })
    expect(normalizeRetrievalDepth(30).finalTopK).toBe(20)
  })
  it.each(["retrievalCandidateK", "rerankCandidateK", "finalTopK"] as const)("rejects invalid %s before database work", key => {
    for (const value of [0, -1, 101, NaN, 2.5]) {
      expect(() => normalizeRetrievalDepth({ [key]: value })).toThrow()
    }
  })
  it("accepts the documented maximum depths", () => {
    expect(normalizeRetrievalDepth({ retrievalCandidateK: 100, rerankCandidateK: 100, finalTopK: 20 })).toEqual({ retrievalCandidateK: 100, rerankCandidateK: 100, finalTopK: 20 })
  })
  it("rejects inverted candidate depths", () => {
    expect(() => normalizeRetrievalDepth({ retrievalCandidateK: 8, rerankCandidateK: 20 })).toThrow()
    expect(() => normalizeRetrievalDepth({ finalTopK: 20, rerankCandidateK: 8 })).toThrow()
  })
  it("reranks 50 candidates before returning eight, with stable bilingual source mapping", async () => {
    let trace: import("@/lib/document/retrieval-depth").RetrievalCandidateTrace | undefined
    const hits = await searchConversationDocumentChunks("user", "conversation", "battery 电池", { retrievalCandidateK: 100, rerankCandidateK: 50, finalTopK: 8 }, undefined, value => { trace = value })
    expect(state.rerank.mock.calls[0][1]).toHaveLength(50)
    expect(trace?.bm25Ids).toHaveLength(100)
    // This unit fixture has no embedding provider; dense depth is exercised by the PostgreSQL integration test.
    expect(trace?.denseIds).toHaveLength(0)
    expect(trace?.fusedIds).toHaveLength(50)
    expect(trace?.rerankedIds).toHaveLength(50)
    expect(hits).toHaveLength(8)
    expect(hits[0]).toMatchObject({ documentId: "doc", chunkId: "chunk-049", pageNumber: 7, source_id: "1", title: "Study · Results" })
    expect(hits[0].url).toContain("/chunks/chunk-049")
  })
  it("keeps candidate retrieval depth independent from reranker input depth", async () => {
    let trace: import("@/lib/document/retrieval-depth").RetrievalCandidateTrace | undefined
    const hits = await searchConversationDocumentChunks("user", "conversation", "battery 电池", { retrievalCandidateK: 100, rerankCandidateK: 20, finalTopK: 8 }, undefined, value => { trace = value })
    expect(trace?.bm25Ids).toHaveLength(100)
    expect(trace?.fusedIds).toHaveLength(20)
    expect(state.rerank.mock.calls[0][1]).toHaveLength(20)
    expect(hits).toHaveLength(8)
  })
  it("falls back to eight fused hits if reranker is unavailable or throws", async () => {
    for (const throws of [false, true]) {
      state.rerank.mockImplementation(async () => { if (throws) throw new Error("offline"); return null })
      const hits = await searchConversationDocumentChunks("u", "c", "battery 电池", { retrievalCandidateK: 100, rerankCandidateK: 50, finalTopK: 8 })
      expect(hits).toHaveLength(8)
      expect(hits[0].pageNumber).toBeUndefined()
      expect(hits.map(hit => hit.source_id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"])
    }
  })
})
