import assert from "node:assert/strict"
import { test } from "node:test"
import { retrieveLexical, validateCorpus } from "./r4_retrieval"

test("real production BM25 ranks informative text, resolves ties by raw ID and keeps final eight fixed", () => {
  const corpus = Array.from({ length: 12 }, (_, index) => ({ _id: String(index).padStart(2, "0"), title: "", text: "academic evidence" })).reverse()
  corpus.push({ _id: "best", title: "academic evidence", text: "academic academic evidence evidence" })
  const small = retrieveLexical(corpus, "academic evidence", 8, { k1: 1.2, b: 0.75 })
  const large = retrieveLexical(corpus, "academic evidence", 20, { k1: 1.2, b: 0.75 })
  assert.equal(small.candidateIds.length, 8)
  assert.deepEqual(large.finalIds, small.finalIds)
  assert.equal(large.finalIds[0], "best")
  assert.deepEqual(large.candidateIds.slice(1), Array.from({ length: 12 }, (_, index) => String(index).padStart(2, "0")))
  assert.equal(large.rerankerInputCount, 0)
  assert.equal(large.fallbackReason, "reranker-disabled-lexical-only")
})

test("does not fill no-hit rankings with arbitrary zero-score documents", () => {
  const result = retrieveLexical([{ _id: "a", title: "", text: "paper" }], "unmatched", 8, { k1: 1.2, b: 0.75 })
  assert.deepEqual(result.candidateIds, [])
  assert.deepEqual(result.finalIds, [])
})

test("rejects duplicate IDs and invalid candidate depths instead of silently altering the protocol", () => {
  assert.throws(() => validateCorpus([{ _id: "a", title: "", text: "x" }, { _id: "a", title: "", text: "y" }]), /duplicate/i)
  assert.throws(() => retrieveLexical([], "query", 7, { k1: 1.2, b: 0.75 }), /depth/i)
})
