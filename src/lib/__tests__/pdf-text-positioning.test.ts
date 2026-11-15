import { describe, expect, it } from "vitest"

import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"
import { extractPdfFromBuffer } from "@/lib/document/pdf-text-extract"
import { createTextPdfBuffer } from "@/lib/__tests__/fixtures/text-pdf"

describe("PDF.js text positioning", () => {
  it("retains each text line's coordinates and orders lines from top to bottom", async () => {
    const parsed = await extractPdfFromBuffer(createTextPdfBuffer([{ lines: [
      { text: "Top line.", x: 80, y: 700 },
      { text: "Bottom line.", x: 80, y: 680 },
    ] }]))

    expect(parsed.blocks).toHaveLength(2)
    expect(parsed.blocks.map((block) => block.text)).toEqual(["Top line.", "Bottom line."])
    expect(parsed.blocks.map((block) => block.x)).toEqual([80, 80])
    expect(parsed.blocks.map((block) => block.y)).toEqual([700, 680])
  })

  it("joins a line-break hyphen without leaving a false space or hyphen", async () => {
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ lines: [
        { text: "Attention supports transduc-", x: 72, y: 720 },
        { text: "tion across long input sequences.", x: 72, y: 704 },
      ] }]),
      filename: "hyphenated-line-break.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.text).toContain("transduction across")
    expect(parsed.text).not.toContain("transduc-\ntion")
  })
})
