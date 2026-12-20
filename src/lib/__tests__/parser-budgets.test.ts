import { afterEach, expect, it, vi } from "vitest"
import { deflateSync } from "node:zlib"
import { parseLayoutAwareDocument, setExternalLayoutParser } from "../document/layout-aware-parser"
import { extractLibraryDocument, pdfPassages } from "../document/library-layout"
import { inflatePdfStream } from "../document/pdf-text-extract"
import { PARSE_LIMITS } from "../document/parse-limits"
import type { LibraryDocument } from "../../../generated/prisma/client"

const pdf = vi.hoisted(() => ({
  pages: 1, layer: [] as { str: string; width: number; height: number }[], destroy: vi.fn(), getPage: vi.fn(async () => ({
    getViewport: () => ({ width: 10, height: 10 }), getTextContent: () => ({ items: pdf.layer }), cleanup: vi.fn(),
  })),
}))
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  Util: { transform: () => [1, 0, 0, 1, 1, 3] },
  getDocument: () => ({ promise: Promise.resolve({ numPages: pdf.pages, getPage: pdf.getPage }), destroy: pdf.destroy }),
}))
const source = vi.hoisted(() => Buffer.from("%PDF-fixture"))
vi.mock("../storage/object-store", () => ({
  objectStore: () => ({ read: async () => new Response(source).body }),
}))
const sample = { filename: "fixture.txt", buffer: Buffer.from("Local text") }
afterEach(() => { pdf.pages = 1; pdf.layer = []; setExternalLayoutParser(null); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks() })

it("limits the inflated content stream and preserves the exact boundary", () => {
  const zipped = deflateSync("fixture").toString("latin1")
  expect(inflatePdfStream(zipped, 7)).toBe("fixture")
  expect(() => inflatePdfStream(zipped, 6)).toThrow("PdfStreamBudgetExceeded")
})

it("keeps text when coordinate work exceeds its page or block allowance", async () => {
  pdf.pages = PARSE_LIMITS.coordinatePages
  expect(await pdfPassages(Buffer.from("fixture"))).toEqual([])
  expect(pdf.getPage).toHaveBeenCalledTimes(PARSE_LIMITS.coordinatePages)
  pdf.pages++
  await expect(pdfPassages(Buffer.from("fixture"))).rejects.toThrow("PageLimit")
  expect(pdf.getPage).toHaveBeenCalledTimes(PARSE_LIMITS.coordinatePages)
  expect(pdf.destroy).toHaveBeenCalledTimes(2)
  const blocks = Array.from({ length: PARSE_LIMITS.coordinateBlocks + 1 }, () => ({
    text: "Text", x: 1, y: 1, page: 1,
  }))
  setExternalLayoutParser(async () => ({ text: "Complete text", blocks }))
  const result = await parseLayoutAwareDocument(sample)
  expect(result.warnings).toContain("CoordinateBudgetExceeded")
  expect(result.layoutBlocks).toBeUndefined()
  expect(result.text).toBe("Complete text")
})

it("rejects partial coordinate sets instead of publishing only the valid subset", async () => {
  vi.stubEnv("LAYOUT_PARSER_URL", "https://fixture.invalid")
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    text: "First\nSecond", blocks: [{ page: 1, text: "First", bbox: [0, 0, 1, 1] }, { text: "Second" }],
  })))
  const result = await parseLayoutAwareDocument(sample)
  expect(result.layoutBlocks).toBeUndefined()
  expect(result.text).toContain("Second")
})

it("uses local extraction after excess external text, but stops when the lease is lost", async () => {
  setExternalLayoutParser(async () => ({ text: "x".repeat(PARSE_LIMITS.textChars + 1) }))
  const result = await parseLayoutAwareDocument(sample)
  expect(result).toMatchObject({ text: "Local text", parser: "local" })
  expect(result.warnings).toContain("ExternalParserOverBudget")
  const ctrl = new AbortController()
  await expect(parseLayoutAwareDocument({ ...sample, signal: ctrl.signal,
    beforeRequest: async () => { ctrl.abort(new Error("lease lost")) },
  })).rejects.toThrow("lease lost")
})

it("checks the final passage count even when there is only one abstract", async () => {
  const doc = { title: "T", content: "a".repeat(1600 * PARSE_LIMITS.chunks), objectKey: null } as LibraryDocument
  await expect(extractLibraryDocument(doc, true)).rejects.toThrow(/TextBudgetExceeded|InvalidChunkCount/)
})

it.each([
  ["missing paragraph", ["First"]],
  ["duplicated paragraph", ["First", "First"]],
  ["replacement of equal length", ["First", "Other"]],
  ["malformed x", ["First", "Final"]],
])("does not discard external text when individually valid blocks differ from the document: %s", async (issue, lines) => {
  setExternalLayoutParser(async () => ({
    text: "First\nFinal",
    blocks: lines.map((text, y) => ({ page: 1, x: issue === "malformed x" ? Number.NaN : 0,
      y, text, bbox: [0, y / 2, 1, (y + 1) / 2] })),
  }))
  const result = await parseLayoutAwareDocument(sample)
  expect(result.text).toBe("First\nFinal")
  expect(result.layoutBlocks).toBeUndefined()
  expect(result.warnings).toContain("CoordinatesUnavailable")
})

it("preserves complete coordinates and rejects an excess section before constructing all chunks", async () => {
  setExternalLayoutParser(async () => ({ text: "First\nSecond", blocks: [
    { text: "First", x: 0, y: 0, page: 1 }, { text: "Second", x: 0, y: 0, page: 2 },
  ] }))
  expect((await parseLayoutAwareDocument(sample)).layoutBlocks).toHaveLength(2)
  const { semanticChunkAcademicText } = await import("../document/academic-semantic-chunker")
  expect(() => semanticChunkAcademicText({ text: "# Methods\n".repeat(PARSE_LIMITS.chunks + 1) })).toThrow("InvalidChunkCount")
})

it.each(["Visible", "Visible and OCR-only text"])("accepts PDF.js positioning only with complete text: %s", async text => {
  pdf.layer = [{ str: "Visible", width: 4, height: 1 }]
  setExternalLayoutParser(async () => ({ text }))
  const doc = { objectKey: "fixture", mimeType: "application/pdf", title: "fixture.pdf", size: source.length } as LibraryDocument
  const result = await extractLibraryDocument(doc)
  expect(result.content).toBe(text)
  expect(result.chunks).toHaveLength(1)
  if (text === "Visible") expect(result.chunks[0]).toMatchObject({ page: 1, pageBasis: "pdfjs", bbox: [0.1, 0.2, 0.5, 0.3] })
  else {
    expect(result.chunks[0]).toMatchObject({ page: null, pageBasis: "unknown" })
    expect(result.chunks[0].bbox).toBeUndefined()
  }
})

it("keeps legacy short preambles and bounds Markdown heading metadata without losing the body", async () => {
  const { semanticChunkAcademicText } = await import("../document/academic-semantic-chunker")
  const long = "# " + "a".repeat(511)
  const result = semanticChunkAcademicText({ text: "Introduction\nshort\n# Preamble\nnote\n# Results\n" + long })
  expect(result.map(c => c.metadata.section)).toEqual(["Introduction", "Results"])
  expect(result[0].text).toContain("# Preamble\nnote")
  expect(result[1].text).toContain(long)
})
