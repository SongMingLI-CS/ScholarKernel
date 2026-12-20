import { expect, it, vi } from "vitest"
import { parseMessageMetadata, prismaMessageToChat, chatMessageToCreateBody } from "../db-types"
import { citationLabel, citationSummary, verifyCitations } from "../tools/citation-verifier"
import { quoteLocation } from "../retrieval/comparison"
import { validBox, readBytes } from "../document/parse-limits"
import { extractLibraryDocument } from "../document/library-layout"
import type { LibraryDocument } from "../../../generated/prisma/client"

it("distinguishes a bibliography from evidence-bearing prose and flags mixed records", () => {
  const sources = [
    { source_id: "1", title: "A", url: "https://doi.org/10.1234/a", doi: "10.1234/a" },
    { source_id: "2", title: "B", url: "https://doi.org/10.1234/b", doi: "10.1234/b" },
  ]
  const report = verifyCitations("No claim.\n## References\n- [1] [B](https://doi.org/10.1234/b)", sources)
  expect(report.bodyChecked).toBe(0)
  expect(report.unsupported).toContain("[1] B")
  expect(verifyCitations("Claim [2].\n## 参考文献\n- [1] A", sources)).toMatchObject({
    bodyChecked: 1, verificationKind: "identifiers_only", unmatched: [],
  })
})

it("marks uncertain page positions and rejects inverted highlights", async () => {
  const doc = await extractLibraryDocument({ title: "Synthetic", content: "Abstract", objectKey: null } as LibraryDocument, true)
  expect(doc.chunks[0]).toMatchObject({ page: null, pageBasis: "unknown" })
  expect(quoteLocation({ sectionTitle: null, page: 2, pageBasis: "estimated" })).toContain("约")
  expect(quoteLocation({ sectionTitle: null, page: 1, pageBasis: null })).toBe("")
  expect(validBox([0.9, 0, 0.2, 1])).toBe(false)
  expect(validBox([0, 0, 1, 1])).toBe(true)
})

it("bounds actual streamed bytes even without a declared length", async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(8)) }, cancel })
  await expect(readBytes(new Response(body), 12)).rejects.toThrow("ByteBudgetExceeded")
  expect(cancel).toHaveBeenCalled()
})

it("keeps body and appendix checks independent across hydration, but never sends client verdicts", () => {
  const sources = [{ source_id: "1", title: "A", url: "https://example.org/a" }]
  const citation = citationSummary(verifyCitations("Example [1].\n## References\n[1] A\n[2] B", sources))
  expect(citation).toEqual({ bodyChecked: 1, unmatched: 0, verificationKind: "identifiers_only", appendixChecked: 2, appendixUnmatched: 1 })
  expect(citationLabel(citation, "zh")).toContain("语义未核实")
  const row = { id: "m1", role: "assistant", content: "card", metadata: { citation, sources } }
  const restored = prismaMessageToChat(row)
  expect(restored.citation).toEqual(citation)
  expect(chatMessageToCreateBody(restored).metadata?.citation).toBeUndefined()
  expect(prismaMessageToChat({ ...row, role: "user" }).citation).toBeUndefined()
  for (const patch of [{ verificationKind: "verified" }, { unmatched: 1 }, { bodyChecked: -1 }, { appendixUnmatched: 3 }, { unmatched: "0" }]) {
    expect(parseMessageMetadata({ citation: { ...citation, ...patch } }).citation).toBeUndefined()
  }
  for (const header of ["## 参考文献", "References:", "**参考文献**", "### Bibliography"]) {
    const report = verifyCitations(`Prose\n${header}\n- [1] A`, sources)
    expect(report).toMatchObject({ bodyChecked: 0, appendixChecked: 1, verificationKind: "no_body_keys" })
    expect(citationLabel(citationSummary(report), "zh")).toContain("未发现正文引文")
  }
  expect(verifyCitations("~~~\n[3]\n~~~\n[1] [Other](https://example.org/a)", sources).verificationKind).toBe("unmatched")
})

it("binds inline links, every DOI and bibliography titles to the same source", () => {
  const sources = [
    { source_id: "1", title: "Method A", url: "https://doi.org/10.1234/a", doi: "10.1234/a" },
    { source_id: "2", title: "Method B", url: "https://doi.org/10.1234/b", doi: "10.1234/b" },
    { source_id: "3", title: "Same", url: "/api/documents/doc3/preview?chunkId=c3" },
    { source_id: "4", title: "Same", url: "/api/documents/doc4/preview?chunkId=c4" },
  ]
  for (const text of [
    "Claim [1](https://doi.org/10.1234/b) and [1].",
    "Claim [[1]](https://doi.org/10.1234/b).",
    "Claim [1] [Method B](https://doi.org/10.1234/b)",
    "Claim [1](https://example.invalid/other).",
    "Claim [3] [Same](/api/documents/doc4/preview?chunkId=c4)",
    "Claim [3](/api/documents/doc3/preview?chunkId=c4)",
  ]) expect(verifyCitations(text, sources).verificationKind, text).toBe("unmatched")
  for (const text of [
    "[1] [Method A](https://doi.org/10.1234/a) DOI 10.1234/b",
    "[1] Method B. DOI: 10.1234/a",
    "[1] Method B",
    "[1] Method A. DOI: 10.1234/b",
  ]) expect(verifyCitations("Body [2].\n## References\n" + text, sources).appendixUnmatched, text).toBeGreaterThan(0)
  for (const text of [
    "[1](https://doi.org/10.1234/A) with [2](https://doi.org/10.1234/b).",
    "[3] [Same](/api/documents/doc3/preview?chunkId=c3)",
    "[1] We propose a method. [2] We evaluate it.",
    "[1] [Method A](https://doi.org/10.1234/a) [2] [Method B](https://doi.org/10.1234/b)",
    "Claim [1].\n## References\n[1] Method A. DOI: 10.1234/a",
  ]) expect(verifyCitations(text, sources).unsupported, text).toEqual([])
})

it("does not promote an absent or unrecognized page basis to a confirmed location", () => {
  for (const pageBasis of [undefined, null, "", "unknown", "unsupported"]) {
    expect(quoteLocation({ page: 7, pageBasis, sectionTitle: "Method" })).toBe("Method")
  }
})
