import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { parseLayoutAwareDocument } from "../document/layout-aware-parser"
import { rerankAcademicHits } from "../document/rerank-gateway"
import { embedTexts } from "../retrieval/hybrid-search"
import { searchScholarlySources } from "../tools/scholarly-sources"

const transport = vi.fn<typeof fetch>()
const source = { buffer: Buffer.from("paper sample"), filename: "paper.txt", mimeType: "text/plain" }

beforeEach(() => {
  transport.mockReset()
  vi.stubGlobal("fetch", transport)
  vi.stubEnv("REDIS_URL", "")
  vi.stubEnv("LAYOUT_PARSER_TIMEOUT_MS", "5000")
  vi.stubEnv("LAYOUT_PARSER_URL", "https://parser.invalid/layout")
  vi.stubEnv("LAYOUT_PARSER_API_KEY", "fixture")
  vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it("negotiates JSON only on HTTP 415 using the original deadline and authentication", async () => {
  transport.mockResolvedValueOnce(new Response(null, { status: 415 }))
    .mockResolvedValueOnce(Response.json({ markdown: "Remote result" }))
  const parsed = await parseLayoutAwareDocument(source)
  expect(parsed).toMatchObject({ parser: "external", text: "Remote result" })
  const [[, first], [, second]] = transport.mock.calls
  expect(first?.body).toBeInstanceOf(FormData)
  expect(second?.signal).toBe(first?.signal)
  expect(new Headers(second?.headers).get("authorization")).toBe("Bearer fixture")
  expect(JSON.parse(String(second?.body))).toEqual({
    filename: "paper.txt", mimeType: "text/plain", content_base64: source.buffer.toString("base64"),
  })
})

it("does not resend an upload or log request details after an ambiguous transport failure", async () => {
  transport.mockRejectedValue(new Error("diagnostic-with-private-document-data"))
  const parsed = await parseLayoutAwareDocument(source)
  expect(transport).toHaveBeenCalledOnce()
  expect(parsed).toMatchObject({ parser: "local", text: "paper sample" })
  expect(JSON.stringify([parsed.warnings, vi.mocked(console.warn).mock.calls])).not.toContain("private-document-data")
})

it("restores embedding order, checks dimensions, and refuses a mixed local/remote vector space", async () => {
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid/embeddings")
  vi.stubEnv("EMBEDDING_API_KEY", "fixture")
  vi.stubEnv("EMBEDDING_MODEL", "fixture-model")
  transport.mockResolvedValueOnce(Response.json({ data: [
    { index: 1, embedding: Array(1536).fill(2) }, { index: 0, embedding: Array(1536).fill(1) },
  ] })).mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1] }] }))
  const vectors = await embedTexts(["first", "second"])
  expect(vectors.map(row => row[0])).toEqual([1, 2])
  const [, init] = transport.mock.calls[0]
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture")
  expect(JSON.parse(String(init?.body))).toEqual({ dimensions: 1536, model: "fixture-model", input: ["first", "second"] })
  await expect(embedTexts(["third"])).rejects.toThrow("InvalidEmbeddings")
})

it("uses the HTTP reranker if Cohere declines, and maps new ranks to the right source", async () => {
  vi.stubEnv("COHERE_API_KEY", "cohere-fixture")
  vi.stubEnv("RERANK_API_URL", "https://rank.invalid/v1")
  vi.stubEnv("RERANK_API_KEY", "bge-fixture")
  transport.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ scores: [0.1, 0.9] }))
  const result = await rerankAcademicHits("query", ["A", "B"].map(title => ({
    source_id: title, title, url: "https://paper.invalid/" + title, snippet: "demo",
  })))
  expect(result.rerankProvider).toBe("bge-http")
  expect(result.hits[0]).toMatchObject({ source_id: "1", title: "B" })
  const [[, a], [url, b]] = transport.mock.calls
  expect(url).toBe("https://rank.invalid/v1")
  expect(new Headers(a?.headers).get("authorization")).toBe("Bearer cohere-fixture")
  expect(new Headers(b?.headers).get("authorization")).toBe("Bearer bge-fixture")
})

it("maps four synthetic scholarly feeds, isolates provider keys and merges duplicate DOIs", async () => {
  vi.stubEnv("OPENALEX_API_KEY", "alex-fixture")
  vi.stubEnv("SEMANTIC_SCHOLAR_API_KEY", "semantic-fixture")
  transport.mockImplementation(async input => {
    switch (new URL(String(input)).hostname) {
      case "api.openalex.org":
        return Response.json({ results: [{ title: "Work A", doi: "https://doi.org/10.1234/A" }] })
      case "api.semanticscholar.org":
        return Response.json({ data: [{ title: "Work B", externalIds: { DOI: "10.1234/B" } }] })
      case "export.arxiv.org":
        return new Response("<feed><entry><title>Work C</title><id>https://arxiv.org/abs/1000.0001</id></entry></feed>")
      case "api.crossref.org":
        return Response.json({ message: { items: [
          { title: ["Work A"], DOI: "10.1234/a" }, { title: ["Work D"], DOI: "10.1234/d" },
        ] } })
      default: throw new Error("Unexpected provider")
    }
  })
  const hits = await searchScholarlySources("离线 fixture", 5)
  expect(hits.map(hit => hit.title)).toEqual(["Work A", "Work B", "Work C", "Work D"])
  expect(transport).toHaveBeenCalledTimes(4)
  for (const [input, init] of transport.mock.calls) {
    const url = new URL(String(input))
    expect(url.searchParams.get("api_key")).toBe(url.hostname === "api.openalex.org" ? "alex-fixture" : null)
    expect(new Headers(init?.headers).get("x-api-key")).toBe(url.hostname === "api.semanticscholar.org" ? "semantic-fixture" : null)
  }
})
