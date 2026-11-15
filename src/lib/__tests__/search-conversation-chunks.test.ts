import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  findConversation: vi.fn(),
  findDocuments: vi.fn(),
  createChunks: vi.fn(),
  findChunks: vi.fn(),
  embedBatch: vi.fn(),
  rerank: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({ conversationOwnerWhere: (userId: string) => ({ userId }) }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findFirst: state.findConversation },
    document: { findMany: state.findDocuments },
    documentChunk: { createMany: state.createChunks, findMany: state.findChunks },
  },
}))
vi.mock("@/lib/document/embedding-gateway", async () => {
  const actual = await vi.importActual<typeof import("@/lib/document/embedding-gateway")>("@/lib/document/embedding-gateway")
  return {
    ...actual,
    configuredLocalEmbeddingProvider: () => ({ model: "embed-model", revision: "rev-1", dimensions: 2, embedBatch: state.embedBatch }),
  }
})
vi.mock("@/lib/document/document-chunk-index", () => ({
  buildDocumentChunkRows: vi.fn(() => []),
  indexDocumentChunkEmbeddings: vi.fn(),
}))
vi.mock("@/lib/document/rerank-gateway", async () => {
  const actual = await vi.importActual<typeof import("@/lib/document/rerank-gateway")>("@/lib/document/rerank-gateway")
  return { ...actual, rerankWithLocalService: state.rerank }
})

import { searchConversationDocumentChunks } from "@/lib/document/search-conversation-chunks"

function row(input: {
  id: string
  index: number
  section: string
  page: number | null
  content: string
  embedding: number[]
}) {
  return {
    id: input.id,
    documentId: "doc-1",
    chunkIndex: input.index,
    section: input.section,
    pageNumber: input.page,
    content: input.content,
    embedding: input.embedding,
    embeddingModel: "embed-model",
    embeddingRevision: "rev-1",
    document: { id: "doc-1", title: "Research paper" },
  }
}

describe("conversation-scoped local document retrieval", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.findConversation.mockResolvedValue({ id: "conv-a" })
    state.findDocuments.mockResolvedValue([])
    state.findChunks.mockResolvedValue([
      row({ id: "chunk-a", index: 0, section: "Introduction", page: 2, content: "attention mechanism routes information", embedding: [0.9, 0.1] }),
      row({ id: "chunk-b", index: 1, section: "Methodology", page: 4, content: "mechanism design improves attention modeling", embedding: [0.5, 0.5] }),
      row({ id: "chunk-ref", index: 2, section: "References", page: 13, content: "attention mechanism references", embedding: [1, 0] }),
    ])
    state.embedBatch.mockResolvedValue({ model: "embed-model", revision: "rev-1", dimensions: 2, vectors: [[1, 0]] })
    state.rerank.mockResolvedValue(null)
  })

  it("fuses BM25 and dense rankings and keeps physical page metadata", async () => {
    const result = await searchConversationDocumentChunks("user-a", "conv-a", "attention mechanism", 5)

    expect(result.retrievers).toMatchObject({ bm25: true, dense: true, rrf: true })
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits.every((hit) => hit.sourceKind === "local_document" && hit.pageNumber !== undefined)).toBe(true)
    expect(result.hits.some((hit) => hit.section === "References")).toBe(false)
    expect(state.findChunks.mock.calls[0]?.[0]).toMatchObject({
      where: { document: { is: { conversationId: "conv-a", conversation: { is: { userId: "user-a" } } } } },
      take: 1000,
    })
  })

  it("returns no evidence and reads no chunks for a conversation owned by someone else", async () => {
    state.findConversation.mockResolvedValueOnce(null)

    const result = await searchConversationDocumentChunks("user-a", "conv-other", "attention")

    expect(result.hits).toEqual([])
    expect(state.findChunks).not.toHaveBeenCalled()
  })
})
