import { describe, expect, it } from "vitest"
import { Bm25Index, formatBm25Excerpt } from "@/lib/document/bm25"
import type { AcademicChunk } from "@/lib/document/academic-semantic-chunker"

function chunk(text: string, index: number, page: number): AcademicChunk {
  return { text, metadata: { section: "Methodology", index, page } }
}

describe("Bm25Index", () => {
  it("ranks chunks matching more query terms above partial matches", () => {
    const index = new Bm25Index([
      chunk("Attention mechanism computes token relevance", 0, 3),
      chunk("Attention helps sequence models", 1, 4),
      chunk("Mechanism design for network protocols", 2, 8),
    ])

    const results = index.search("attention mechanism", 3)

    expect(results.map((result) => result.chunk.metadata.index)).toEqual([0, 1, 2])
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0)
  })

  it("applies document-length normalization", () => {
    const index = new Bm25Index([
      chunk("attention study", 0, 1),
      chunk(`attention ${"unrelated ".repeat(200)}`, 1, 2),
    ])

    const results = index.search("attention", 2)

    expect(results.map((result) => result.chunk.metadata.index)).toEqual([0, 1])
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? 0)
  })

  it("returns no matches for an empty query and retains citation metadata", () => {
    const source = chunk("Page citations stay attached to matching evidence", 7, 12)
    const index = new Bm25Index([source])

    expect(index.search("   ")).toEqual([])
    expect(index.search("citations")[0]).toEqual({ chunk: source, score: expect.any(Number) })
    expect(index.search("citations")[0]?.chunk.metadata).toEqual({ section: "Methodology", index: 7, page: 12 })
  })

  it("matches Chinese phrases by overlapping bigrams", () => {
    const index = new Bm25Index([
      chunk("注意力机制用于建模长距离依赖", 0, 6),
      chunk("本节讨论图像增强", 1, 9),
    ])

    expect(index.search("注意力机制", 2)[0]?.chunk.metadata.index).toBe(0)
  })

  it("shows a query-centered excerpt when the matching passage is beyond the document prefix", () => {
    const text = `${"unrelated context ".repeat(60)}The attention mechanism routes information across tokens.`

    const excerpt = formatBm25Excerpt(text, "attention mechanism", 100)

    expect(excerpt).toContain("attention mechanism")
    expect(excerpt.length).toBeLessThanOrEqual(100)
  })
})
