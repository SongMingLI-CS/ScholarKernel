import { describe, expect, it } from "vitest"
import { validateUpload } from "@/lib/storage/object-store"
import { parseBibliography } from "@/lib/document/bibliography"
import { reciprocalRankFusion, localEmbedding } from "@/lib/retrieval/hybrid-search"

describe("project library", () => {
  it("restricts signed uploads to a matching extension, MIME and bounded size", () => {
    expect(validateUpload("paper.pdf", "application/pdf", 100)).toBe(true)
    expect(validateUpload("paper.PDF", "text/plain", 100)).toBe(false)
    expect(validateUpload("../x.txt", "text/plain", 1)).toBe(false)
    expect(validateUpload("paper.pdf", "application/pdf", 51 * 1024 * 1024)).toBe(false)
    expect(validateUpload("paper.pdf", "application/pdf", 0)).toBe(false)
    expect(validateUpload("paper.exe", "application/octet-stream", 50)).toBe(false)
  })

  it("merges ranked lists by reciprocal rank, preserving a single copy per hit", () => {
    expect(reciprocalRankFusion([["a", "b", "c"], ["b", "d", "a"]])).toEqual(["b", "a", "d", "c"])
    expect(localEmbedding("机器学习 transformer")).toHaveLength(1536)
    expect(localEmbedding("机器学习 transformer").some(x => x !== 0)).toBe(true)
  })

  it("normalizes DOI, arXiv, BibTeX and Zotero records, deduplicating before enqueuing", () => {
    expect(parseBibliography("https://doi.org/10.1234/ABC\n10.1234/abc\narXiv:2301.00123v2")).toMatchObject([
      { doi: "10.1234/abc" }, { arxivId: "2301.00123v2" },
    ])
    expect(parseBibliography('@article{a, title={Deep blue}, doi={10.1234/abc}}')).toMatchObject([{ title: "Deep blue", doi: "10.1234/abc" }])
    expect(parseBibliography(JSON.stringify(Array.from({length: 55}, (_, i) => ({ title: "Paper " + i, abstractNote: "Evidence " + i }))))).toHaveLength(55)
  })
})

it("builds a comparison table from retrieved passages and preserves original source IDs", async () => {
  const { comparisonTable } = await import("../retrieval/comparison")
  const body = comparisonTable([{ title: "A | B", source_id: "7", snippet: "Methods\nOne", page: 3, sectionTitle: "Methods" }])
  expect(body).toContain("A \\| B")
  expect(body).toContain("[7]")
  expect(body).toContain("Methods One")
  expect(body.split("\n")).toHaveLength(3)
})
