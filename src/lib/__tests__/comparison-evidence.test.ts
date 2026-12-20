import { describe, expect, it } from "vitest"
import { comparisonTable, extractComparison, type ComparisonPassage } from "../retrieval/comparison"

const passage = (text: string, page = 2): ComparisonPassage => ({
  text, page, pageBasis: "pdfjs", sectionTitle: null, chunkId: "chunk-" + page,
})

describe("evidence-backed method comparison", () => {
  it("extracts only literal spans and records the correct page and chunk for each field", () => {
    const inputs = [
      passage("We propose a two-stage retriever. We evaluate on the MS MARCO dataset."),
      passage("Results: MRR@10 = 0.375. Limitations: only English queries were tested.", 8),
    ]
    const fields = extractComparison(inputs)
    expect(fields.method?.text).toBe("We propose a two-stage retriever.")
    expect(fields.dataset?.text).toContain("MS MARCO")
    expect(fields.metric?.text).toContain("0.375")
    expect(fields.limitation?.page).toBe(8)
    for (const field of Object.values(fields)) {
      const source = inputs.find(input => input.chunkId === field.chunkId)!
      expect(source.text.slice(field.start, field.end)).toBe(field.text)
    }
  })
  it("keeps metric decimals and negative results in Chinese, including secondary chunks", () => {
    const info = extractComparison([passage("本文提出分阶段重排。数据集：中文问答库。"),
      passage("F1 值达 78.03%；但本方法仍无法处理缺失文档。", 7)])
    expect(info.method?.text).toContain("分阶段重排")
    expect(info.dataset?.text).toContain("中文问答库")
    expect(info.metric?.text).toContain("78.03%")
    expect(info.limitation?.text).toContain("仍无法")
    const md = comparisonTable([{ title: "A|B", source_id: "2", page: 2, sectionTitle: "正文",
      snippet: "第一条命中", comparison: info }])
    expect(md).toContain("方法 | 数据集 | 指标 | 局限")
    expect(md).toContain("第 7 页")
    expect(md).toContain("第一条命中")
    expect(md).toContain("A\\|B")
    expect(md.split("\n")).toHaveLength(3)
  })
  it("does not infer from empty headings, references, or unsupported text", () => {
    expect(extractComparison([passage("Dataset:\nMethods:\nLimitations:")])).toEqual({})
    expect(extractComparison([{ ...passage("We propose the FastQA method."), sectionTitle: "References" }])).toEqual({})
    expect(extractComparison([passage("In 2024 the team collected 500 documents.")])).toEqual({})
    const md = comparisonTable([{ title: "Paper", source_id: "3", page: null,
      sectionTitle: null, snippet: "Notes\n![image](https://example.org) | <tag>" }])
    expect(md.match(/未检出/g)).toHaveLength(4)
    expect(md).not.toContain("![image]")
    expect(md).not.toContain("<tag>")
  })
  it("prefers an explicit quantitative result over an earlier generic metric mention", () => {
    const found = extractComparison([passage("We report accuracy and F1."), passage("F1 = 0.81.", 4)])
    expect(found.metric).toMatchObject({ text: "F1 = 0.81.", page: 4 })
  })
})

it("handles spaced PDF glyphs, but indexes the exact original text", () => {
  const zh = passage("文 本 。 本 文 提 出 联 合 学 习 。 采 用 数 据 集 A 。")
  const fields = extractComparison([zh])
  expect(fields.dataset?.text).toBe("采 用 数 据 集 A 。")
  expect(fields.method?.start).toEqual(zh.text.indexOf("本 文 提"))
  expect(fields.method?.text).toBe("本 文 提 出 联 合 学 习 。")
})

it("prefers measured percentages over training settings and general metric discussion", () => {
  const fields = extractComparison([passage("Accuracy guided tuning with λ=1.5. Accuracy increased to 79.4%.")])
  expect(fields.metric?.text).toBe("Accuracy increased to 79.4%.")
})

it("does not promote research questions to methods or detach a number from its baseline", () => {
  const fields = extractComparison([passage("Can we train a model? We propose a dual-encoder model. Results: 91% vs. 73% in accuracy.")])
  expect(fields.method?.text).toBe("We propose a dual-encoder model.")
  expect(fields.metric?.text).toBe("Results: 91% vs. 73% in accuracy.")
})
