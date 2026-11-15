import { describe, expect, it } from "vitest"

import { rerankPrefixPreservingTail } from "@/lib/document/rerank-evaluation"

describe("rerank evaluation ranking", () => {
  it("reorders only the reranked prefix and preserves the full candidate pool", () => {
    const base = ["a", "b", "c", "d", "e"].map((id, index) => ({ id, score: 1 / (index + 1) }))

    expect(rerankPrefixPreservingTail(base, ["b", "a"])).toEqual([
      base[1], base[0], base[2], base[3], base[4],
    ])
  })

  it("ignores unknown and duplicate reranked IDs without dropping candidates", () => {
    const base = ["a", "b", "c"].map((id, index) => ({ id, score: index }))

    expect(rerankPrefixPreservingTail(base, ["missing", "c", "c", "a"])).toEqual([
      base[2], base[0], base[1],
    ])
  })
})
