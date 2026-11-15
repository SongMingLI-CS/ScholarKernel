import { describe, expect, it } from "vitest"

import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"
import { createTextPdfBuffer } from "@/lib/__tests__/fixtures/text-pdf"

describe("real PDF parsing and chunking regression", () => {
  it("bounds chunks while keeping exact physical PDF pages for multi-page prose", async () => {
    const buildLines = (page: number) => Array.from({ length: 30 }, (_, index) =>
      `Page ${page} paragraph line ${index + 1} describes attention mechanisms, long-range dependencies, and sequence modeling in detail.`
    )
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ lines: buildLines(1) }, { lines: buildLines(2) }]),
      filename: "bounded-academic-paper.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.text).toContain("Page 1 paragraph line 30")
    expect(parsed.text).toContain("Page 2 paragraph line 1")
    expect(parsed.chunks.length).toBeGreaterThan(2)
    expect(parsed.chunks.every((chunk) => chunk.text.length <= 2400)).toBe(true)
    expect(new Set(parsed.chunks.map((chunk) => chunk.metadata.page))).toEqual(new Set([1, 2]))
  })

  it("retains paragraph gaps inferred from positioned PDF text", async () => {
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ lines: [
        { text: "First paragraph starts here.", y: 720 },
        { text: "First paragraph continues here.", y: 708 },
        { text: "Second paragraph starts after a visible vertical gap.", y: 680 },
        { text: "Second paragraph continues here.", y: 668 },
      ] }]),
      filename: "paragraphs.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.text).toContain("First paragraph continues here.\n\nSecond paragraph starts after a visible vertical gap.")
  })

  it("marks a textless PDF with a specific extraction warning", async () => {
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ lines: [] }]),
      filename: "scanned-or-blank.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.text).toBe("")
    expect(parsed.chunks).toEqual([])
    expect(parsed.warnings).toContain("PdfParseFailed:PDF_NO_TEXT")
  })
})
