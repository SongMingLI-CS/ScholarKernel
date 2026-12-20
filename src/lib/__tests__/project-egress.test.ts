import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { hybridSearch, embedTexts } from "../retrieval/hybrid-search"
import { embeddingVersion } from "../retrieval/embedding-version"
import { rerankAcademicHits } from "../document/rerank-gateway"
import { parseLayoutAwareDocument, setExternalLayoutParser } from "../document/layout-aware-parser"

const { scope, sql, policy } = vi.hoisted(() => ({ scope: vi.fn(), sql: vi.fn(), policy: vi.fn() }))
vi.mock("../auth/rbac", () => ({ withOrganization: scope }))
const mock = vi.fn<typeof fetch>()
const input = { userId: "owner", projectId: "private", query: "检索" }
const rows = [1, 2].map(i => ({
  id: "internal-chunk-" + i, documentId: "internal-doc-" + i, text: "paragraph " + i, title: "版本对照",
  page: 1, sectionTitle: "方法", channel: "fts", rank: i,
}))

beforeEach(() => {
  vi.stubEnv("EMBEDDING_API_URL", "")
  vi.stubEnv("EMBEDDING_API_KEY", "")
  vi.stubEnv("PROJECT_RERANK_PROVIDER", "")
  vi.stubEnv("COHERE_API_KEY", "mock")
  vi.stubEnv("RERANK_API_URL", "https://rerank.invalid")
  vi.stubEnv("RERANK_API_KEY", "mock")
  vi.stubGlobal("fetch", mock)
  mock.mockReset().mockResolvedValue(new Response(null, { status: 503 }))
  policy.mockReset().mockResolvedValue({ allowedProviders: [] })
  sql.mockReset().mockResolvedValue(rows)
  scope.mockReset().mockImplementation((_u, _o, _p, work) => work({
    organization: { findUnique: policy }, libraryDocument: { findFirst: async () => ({ id: "doc" }) },
    project: { findFirst: async () => ({ id: input.projectId }) },
    $queryRaw: sql,
  }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  setExternalLayoutParser(null)
})

it.each(["", "lexical", "AUTO", "unknown"])("does not share project text based solely on public API keys (%s)", async value => {
  vi.stubEnv("PROJECT_RERANK_PROVIDER", value)
  const hits = await hybridSearch(input)
  expect(mock).not.toHaveBeenCalled()
  expect(hits.map(h => h.documentId)).toEqual(rows.map(r => r.documentId))
})

it.each(["cohere", "bge-http"])("only sends candidate text to the selected provider (%s); falls back locally", async provider => {
  vi.stubEnv("PROJECT_RERANK_PROVIDER", provider)
  const hits = await hybridSearch(input)
  expect(hits).toHaveLength(2)
  expect(mock).toHaveBeenCalledTimes(1)
  const [url, options] = mock.mock.calls[0]
  expect(new URL(String(url)).hostname).toBe(provider === "cohere" ? "api.cohere.com" : "rerank.invalid")
  expect(options?.redirect).toBe("error")
  const body = JSON.parse(String(options?.body))
  expect(body.documents).toEqual(rows.map(row => row.title + "\n" + row.text))
  expect(String(options?.body)).not.toMatch(/internal-|preview|owner/)
})
it("keeps the requested 60 distinct papers including equal titles and does not accept a truncated provider result", async () => {
  const docs = Array.from({ length: 60 }, (_, i) => ({
    title: "Untitled", snippet: "passage " + i, source_id: String(i + 1), url: "/internal/" + i,
  }))
  mock.mockResolvedValueOnce(Response.json({ results: [{ index: 0, relevance_score: 1 }] }))
  const result = await rerankAcademicHits("passage", docs, { finalTopK: 60, recallLimit: 60, projectProvider: "cohere" })
  expect(JSON.parse(String(mock.mock.calls[0][1]?.body)).top_n).toBe(60)
  expect(result.rerankProvider).toBe("lexical")
  expect(result.hits).toHaveLength(60)
})
it("does not send any query or snippets with restrictive or absent org policy", async () => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  vi.stubEnv("PROJECT_RERANK_PROVIDER", "cohere")
  for (const org of [{ allowedProviders: ["ollama"] }, null]) {
    policy.mockResolvedValue(org)
    expect(await hybridSearch(input)).toHaveLength(2)
    expect(mock).not.toHaveBeenCalled()
  }
})
it("rechecks policy before reranking after the first provider responded", async () => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  vi.stubEnv("PROJECT_RERANK_PROVIDER", "cohere")
  policy.mockResolvedValueOnce({ allowedProviders: [] }).mockResolvedValue({ allowedProviders: ["ollama"] })
  await hybridSearch(input)
  expect(mock).toHaveBeenCalledTimes(1)
  expect(mock.mock.calls[0][0]).toBe("https://vector.invalid")
})
it("skips empty lexical queries and cannot mix a changing vector space", async () => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  expect(await hybridSearch({ ...input, query: "！？" })).toEqual([])
  expect(mock).not.toHaveBeenCalled()
  mock.mockImplementationOnce(async () => {
    vi.stubEnv("EMBEDDING_MODEL_VERSION", "changed")
    return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(1) }] })
  })
  await hybridSearch(input)
  expect(sql.mock.calls[0].flat(Infinity).some(arg => arg?.sql?.includes("embedding <=>"))).toBe(false)
})
it("uses a distinct local vector fingerprint and bypasses remote parsing under policy", async () => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  expect(embeddingVersion(true)).not.toBe(embeddingVersion())
  const parser = vi.fn(async () => ({ text: "remote" }))
  setExternalLayoutParser(parser)
  const result = await parseLayoutAwareDocument({ buffer: Buffer.from("local"), filename: "test.txt", localOnly: true })
  expect(result.parser).toBe("local")
  expect(parser).not.toHaveBeenCalled()
  expect((await embedTexts(["local"], { localOnly: true }))[0]).toHaveLength(1536)
  expect(mock).not.toHaveBeenCalled()
})

it.each([0, 1e280, 1e-270])("rejects remote vectors that collapse or overflow in pgvector: %s", async value => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  mock.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: Array(1536).fill(value) }] }))
  await expect(embedTexts(["sample"])).rejects.toThrow("InvalidEmbeddings")
})

it("rechecks authorization before resending after a 415 and preserves the policy error", async () => {
  vi.stubEnv("LAYOUT_PARSER_URL", "https://parser.invalid/doc")
  const beforeRequest = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("policy changed"))
  mock.mockResolvedValueOnce(new Response(null, { status: 415 }))
  await expect(parseLayoutAwareDocument({ buffer: Buffer.from("s"), filename: "a.txt", beforeRequest }))
    .rejects.toThrow("ProviderPolicyChanged")
  expect(beforeRequest).toHaveBeenCalledTimes(2)
  expect(mock).toHaveBeenCalledTimes(1)
})

it("never sends a document after ownership was lost during an authorization check", async () => {
  vi.stubEnv("LAYOUT_PARSER_URL", "https://parser.invalid/doc")
  const lost = new AbortController()
  const beforeRequest = async () => lost.abort()
  await expect(parseLayoutAwareDocument({ buffer: Buffer.from("s"), filename: "a.txt", signal: lost.signal, beforeRequest }))
    .rejects.toMatchObject({ name: "AbortError" })
  expect(mock).not.toHaveBeenCalled()
})

it("does not turn policy denial on an enrichment retry into upstream downtime", async () => {
  vi.stubEnv("REDIS_URL", "")
  const { searchScholarlySources } = await import("../tools/scholarly-sources")
  let allows = 4
  const beforeRequest = vi.fn(async () => {
    if (--allows < 0) throw new Error("restricted")
  })
  await expect(searchScholarlySources("10.1234/test", 2, { beforeRequest })).rejects.toThrow("ProviderPolicyChanged")
  expect(mock).toHaveBeenCalledTimes(4)
  expect(beforeRequest).toHaveBeenCalledTimes(8)
})
