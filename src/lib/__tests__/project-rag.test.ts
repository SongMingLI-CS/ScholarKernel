import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { embedTexts, hybridSearch } from "../retrieval/hybrid-search"
import { projectEvidence, projectLookupLimit, estimateEvidenceTokens } from "../retrieval/project-context"

const { scope, sql, attrs } = vi.hoisted(() => ({ scope: vi.fn(), sql: vi.fn(), attrs: vi.fn() }))
vi.mock("../auth/rbac", () => ({ withOrganization: scope }))
vi.mock("../trace", () => ({
  traced: (_name: string, _attrs: object, work: (s: object) => unknown) => work({ setAttribute: attrs }),
}))

const input = { userId: "owner", projectId: "project", query: "文献检索 retrieval" }
const row = {
  id: "c1", documentId: "d1", channel: "fts", rank: 1, text: "数据库检索 retrieval",
  title: "Paper", page: 1, bbox: null, sectionTitle: "Results",
}
const transport = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.stubEnv("COHERE_API_KEY", "")
  vi.stubEnv("RERANK_API_URL", "")
  vi.stubEnv("EMBEDDING_API_URL", "https://embedding.invalid")
  vi.stubEnv("EMBEDDING_API_KEY", "")
  vi.stubGlobal("fetch", transport)
  transport.mockReset()
  sql.mockReset().mockResolvedValue([row])
  scope.mockReset().mockImplementation((_actor, _org, _mode, work) =>
    work({ organization: { findUnique: async () => ({ allowedProviders: [] }) },
      libraryDocument: { findFirst: async () => ({ id: "doc" }) }, project: { findFirst: async () => ({ id: "project" }) }, $queryRaw: sql }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe("bounded project lookup", () => {
  it("skips only social/identity turns, not questions about the selected corpus", () => {
    for (const text of ["你好！", "hey", "你是谁？", "谢谢", "help"]) expect(projectLookupLimit(text)).toBe(0)
    for (const text of ["介绍一下数据集", "hello, compare the two papers", "检索中文论文", "how does it help?"]) {
      expect(projectLookupLimit(text)).toBeGreaterThan(0)
    }
    expect(projectLookupLimit("比较两篇论文的方法")).toBeGreaterThan(projectLookupLimit("总结这个实验"))
  })
  it("bounds ranked evidence, preserves source IDs and Unicode, and leaves metadata untouched", () => {
    for (const text of ["中文😀", "long English text "]) {
      const hits = Array.from({ length: 60 }, (_, i) => ({
        title: text.repeat(300), snippet: text.repeat(900), source_id: String(i + 1), url: "https://example.invalid/" + i,
      }))
      const packed = projectEvidence(hits)
      expect(packed.sources.length).toBeGreaterThan(2)
      expect(packed.sources.length).toBeLessThanOrEqual(16)
      expect(packed.content.length).toBeLessThanOrEqual(6000)
      expect(estimateEvidenceTokens(packed.content)).toBeLessThanOrEqual(3072)
      expect(packed.content).not.toMatch(/[\ud800-\udfff]/u)
      expect(packed.sources).toEqual(hits.slice(0, packed.sources.length))
      for (const hit of packed.sources) expect(packed.content).toContain("[" + hit.source_id + "]")
      expect(hits[0].title).toBe(text.repeat(300))
    }
  })
  it.each(["503", "network", "malformed", "shape", "timeout"])("uses only FTS for a failed %s embedding, never for ingestion", async kind => {
    transport.mockImplementation(async () => {
      if (kind === "network") throw new TypeError("network")
      if (kind === "timeout") throw new DOMException("deadline", "TimeoutError")
      if (kind === "503") return new Response(null, { status: 503 })
      if (kind === "malformed") return new Response("not-json")
      return Response.json({ data: [null] })
    })
    expect((await hybridSearch(input))[0]).toMatchObject({ title: "Paper", source_id: "1" })
    expect(sql).toHaveBeenCalledOnce()
    expect(attrs).toHaveBeenCalledWith("retrieval.mode", "fts-only")
    await expect(embedTexts(["index me"])).rejects.toThrow()
  })
  it("never masks DB errors or access denials", async () => {
    transport.mockRejectedValue(new TypeError("network"))
    sql.mockRejectedValue(new Error("db failed"))
    await expect(hybridSearch(input)).rejects.toThrow("db failed")
    scope.mockRejectedValueOnce(new Error("Forbidden"))
    await expect(hybridSearch(input)).rejects.toThrow("Forbidden")
    expect(transport).toHaveBeenCalledOnce()
  })
  it("does not call providers for pre-cancelled work", async () => {
    await expect(hybridSearch({ ...input, signal: AbortSignal.abort(new Error("cancelled")) })).rejects.toThrow("cancelled")
    expect(scope).not.toHaveBeenCalled()
    expect(transport).not.toHaveBeenCalled()
  })
  it("does not reinterpret a caller deadline as an optional-provider timeout", async () => {
    const controller = new AbortController()
    transport.mockImplementationOnce(async (_, init) => {
      controller.abort(new DOMException("caller deadline", "TimeoutError"))
      expect(init?.signal?.aborted).toBe(true)
      throw new TypeError("network")
    })
    await expect(hybridSearch({ ...input, signal: controller.signal })).rejects.toThrow("caller deadline")
    expect(sql).not.toHaveBeenCalled()
  })
  it("does not retry a cancelled rerank on another provider or affect a parallel request", async () => {
    vi.stubEnv("EMBEDDING_API_URL", "")
    vi.stubEnv("PROJECT_RERANK_PROVIDER", "cohere")
    vi.stubEnv("COHERE_API_KEY", "fixture")
    vi.stubEnv("RERANK_API_URL", "https://rerank.invalid")
    const controller = new AbortController()
    const inFlight = Promise.withResolvers<void>()
    transport.mockImplementation(async (url, init) => {
      expect(String(url)).toContain("cohere")
      if (JSON.parse(String(init?.body)).query === "cancel") {
        inFlight.resolve()
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new TypeError("network"))))
      }
      controller.abort(new Error("user stopped"))
      return Response.json({ results: [{ index: 0, relevance_score: 1 }] })
    })
    const first = hybridSearch({ ...input, query: "cancel", signal: controller.signal })
    await inFlight.promise
    const [stopped, ok] = await Promise.allSettled([first, hybridSearch(input)])
    expect(stopped).toMatchObject({ status: "rejected", reason: controller.signal.reason })
    if (ok.status === "rejected") throw ok.reason
    expect(ok).toMatchObject({ status: "fulfilled", value: [{ title: "Paper" }] })
    expect(transport).toHaveBeenCalledTimes(2)
  })
})
