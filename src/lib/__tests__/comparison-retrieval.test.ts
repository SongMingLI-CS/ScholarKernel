import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { hybridSearch, type LibraryHit } from "../retrieval/hybrid-search"

const { scope, rerank } = vi.hoisted(() => ({
  scope: vi.fn(), rerank: vi.fn((_: string, hits: LibraryHit[]) => ({ hits, rerankProvider: "local" })),
}))
vi.mock("../auth/rbac", () => ({ withOrganization: scope }))
vi.mock("../document/rerank-gateway", () => ({ rerankAcademicHits: rerank }))

const input = { userId: "alice", projectId: "a", query: "method" }
const rows = [
  { id: "A1", documentId: "A", page: 1, channel: "vector", text: "We propose a new design." },
  { id: "B1", documentId: "B", page: 2, channel: "fts", text: "Dataset: B-private." },
  { id: "A2", documentId: "A", page: 3, channel: "vector", text: "Accuracy: 70%." },
]
beforeEach(() => {
  vi.stubEnv("EMBEDDING_API_URL", "")
  scope.mockReset().mockResolvedValueOnce({ id: "a" }).mockResolvedValueOnce(rows)
  rerank.mockClear()
})
afterEach(() => { vi.unstubAllEnvs() })

it("extracts from secondary chunks without cross-document leaks or forwarding them to the reranker", async () => {
  const hits = await hybridSearch({ ...input, includeComparison: true })
  expect(hits).toHaveLength(2)
  expect(hits[0].comparison?.metric).toMatchObject({ page: 3, chunkId: "A2", text: "Accuracy: 70%." })
  expect(hits[0].comparison?.dataset).toBeUndefined()
  expect(hits[1].comparison?.method).toBeUndefined()
  expect(hits[1].comparison?.dataset?.chunkId).toBe("B1")
  const forwarded = rerank.mock.calls[0][1]
  expect(forwarded.map(hit => hit.chunkId)).toEqual(["A1", "B1"])
  expect(forwarded.every(hit => !("comparison" in hit))).toBe(true)
})
it("keeps the smaller default agent payload", async () => {
  expect((await hybridSearch(input)).every(hit => !("comparison" in hit))).toBe(true)
})
it("returns no evidence when access to the project is denied", async () => {
  scope.mockReset().mockResolvedValueOnce(null)
  expect(await hybridSearch({ ...input, includeComparison: true })).toEqual([])
  expect(scope).toHaveBeenCalledOnce()
  expect(rerank).not.toHaveBeenCalled()
})
