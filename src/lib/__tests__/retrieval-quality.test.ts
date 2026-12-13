import { afterEach, expect, it, vi } from "vitest"
import { lexicalRerankScores } from "../document/rerank-gateway"
import { localEmbedding, searchTerms } from "../retrieval/hybrid-search"
import { evaluateRetrieval, rankMetrics, summarizeGroup } from "../../../evals/retrieval-metrics"

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it("computes binary recovery, graded gain and reciprocal rank independently at five", () => {
  const ideal = rankMetrics(["a", "b"], ["a", "b"])
  expect(ideal).toEqual({ recallAt5: 1, ndcgAt5: 1, mrr: 1 })
  const missed = rankMetrics(["x", "b", "y", "z", "w", "a"], ["a", "b"])
  expect(missed.recallAt5).toBe(0.5)
  expect(missed.mrr).toBe(0.5)
  expect(missed.ndcgAt5).toBeCloseTo((1 / Math.log2(3)) / (3 + 1 / Math.log2(3)))
  expect(() => rankMetrics(["a", "a"], ["a", "b"])).toThrow()
})

it("a single complete miss fails the language gate even above mean thresholds", () => {
  const good = rankMetrics(["a", "b"], ["a", "b"])
  const empty = rankMetrics([], ["a", "b"])
  const report = summarizeGroup("zh", [...Array(20).fill(good), empty])
  expect(report.recallAt5).toBeGreaterThan(0.9)
  expect(report.passed).toBe(false)
  expect(() => summarizeGroup("zh", [])).toThrow()
})

it("runs identical bilingual gates even when public and private API keys are configured", async () => {
  vi.stubEnv("COHERE_API_KEY", "mock")
  vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
  vi.stubEnv("PROJECT_RERANK_PROVIDER", "cohere")
  const fetch = vi.fn().mockRejectedValue(new Error("Offline gate attempted network access"))
  vi.stubGlobal("fetch", fetch)
  const report = await evaluateRetrieval()
  expect(report).toEqual(await evaluateRetrieval())
  expect(report.offline).toBe(true)
  expect(report.passed).toBe(true)
  expect(report.groups.map(g => [g.language, g.queries])).toEqual([["zh", 8], ["en", 8]])
  expect(fetch).not.toHaveBeenCalled()
})


it("rejoins PDF Chinese glyphs only for lexical ranking and keeps original vector compatibility", () => {
  expect(searchTerms("机 器 学 习")).toEqual(["机器", "器学", "学习"])
  expect(searchTerms("𠀀 字 典")).toEqual(["𠀀字", "字典"])
  expect(searchTerms("ＡＢＣ 机 器\n学 习")).toEqual(["abc", "机器", "学习"])
  const [negative, positive] = lexicalRerankScores("机器学习", ["机器", "机 器 学 习"])
  expect(positive.score).toBeGreaterThan(negative.score)
  // V1 hashes the raw characters when input glyphs are separated.
  expect(localEmbedding("机 器 学 习")).not.toEqual(localEmbedding("机器学习"))
})
