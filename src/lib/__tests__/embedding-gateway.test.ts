import { afterEach, describe, expect, it, vi } from "vitest"

import { createHttpEmbeddingProvider, cosineSimilarity, readStoredEmbedding } from "@/lib/document/embedding-gateway"

const MODEL = "intfloat/multilingual-e5-small"
const REVISION = "fd1525a9fd15316a2d503bf26ab031a61d056e98"

afterEach(() => vi.unstubAllGlobals())

describe("local dense embedding gateway", () => {
  it("sends the retrieval task and rejects model or vector mismatches", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: MODEL, revision: REVISION, input: ["attention"], task: "query" })
      return Response.json({ model: MODEL, revision: REVISION, dimensions: 3, embeddings: [[3, 4, 0]] })
    })
    vi.stubGlobal("fetch", fetchMock)
    const provider = createHttpEmbeddingProvider({ endpoint: "http://127.0.0.1:8787/embed", model: MODEL, revision: REVISION, dimensions: 3 })

    const result = await provider.embedBatch(["attention"], "query")

    expect(result.vectors[0]).toEqual([0.6, 0.8, 0])
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it("rejects non-loopback service URLs", () => {
    expect(() => createHttpEmbeddingProvider({ endpoint: "https://example.com/embed", model: MODEL, revision: REVISION, dimensions: 384 }))
      .toThrow("LocalEmbeddingEndpointMustUseLoopback")
  })

  it("rejects mismatched revision and invalid vectors instead of storing them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ model: MODEL, revision: "other", dimensions: 3, embeddings: [[1, 0, 0]] })))
    const provider = createHttpEmbeddingProvider({ endpoint: "http://localhost:8787/embed", model: MODEL, revision: REVISION, dimensions: 3 })
    await expect(provider.embedBatch(["x"], "passage")).rejects.toThrow("EmbeddingServiceVersionMismatch")
    expect(readStoredEmbedding([1, 0, Number.NaN])).toBeNull()
  })

  it("computes cosine similarity for normalized vectors", () => {
    expect(cosineSimilarity([1, 0], [0.6, 0.8])).toBeCloseTo(0.6)
    expect(cosineSimilarity([1, 0], [0, 0])).toBe(Number.NEGATIVE_INFINITY)
  })
})
