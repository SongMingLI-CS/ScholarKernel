import { describe, expect, it } from "vitest"

import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"
import { extractPdfFromBuffer } from "@/lib/document/pdf-text-extract"
import { createTextPdfBuffer } from "@/lib/__tests__/fixtures/text-pdf"

describe("PDF.js layout extraction", () => {
  it("preserves text, page geometry, and one-based physical page numbers", async () => {
    const pdf = createTextPdfBuffer([
      { lines: ["First page opening text.", "First page second line."] },
      { lines: ["Second page source text."] },
    ])

    const parsed = await extractPdfFromBuffer(pdf)

    expect(parsed.pageGeometries).toHaveLength(2)
    expect(parsed.pageGeometries.map((page) => page.width)).toEqual([612, 612])
    expect(parsed.blocks.some((block) => block.text === "First page opening text." && block.page === 1)).toBe(true)
    expect(parsed.blocks.some((block) => block.text === "Second page source text." && block.page === 2)).toBe(true)
  })

  it("orders coordinate-bearing two-column text left column before right column", async () => {
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ streams: [
        [
          { text: "LEFT TOP.", x: 50, y: 720 },
          { text: "LEFT BOTTOM.", x: 50, y: 700 },
        ],
        [
          { text: "RIGHT TOP.", x: 340, y: 720 },
          { text: "RIGHT BOTTOM.", x: 340, y: 700 },
        ],
      ] }]),
      filename: "two-column.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.layout).toBe("double")
    expect(parsed.text.indexOf("LEFT TOP.")).toBeLessThan(parsed.text.indexOf("LEFT BOTTOM."))
    expect(parsed.text.indexOf("LEFT BOTTOM.")).toBeLessThan(parsed.text.indexOf("RIGHT TOP."))
    expect(parsed.text.indexOf("RIGHT TOP.")).toBeLessThan(parsed.text.indexOf("RIGHT BOTTOM."))
  })

  it("keeps single-column lines in top-to-bottom order", async () => {
    const parsed = await parseLayoutAwareDocument({
      buffer: createTextPdfBuffer([{ lines: [
        { text: "Opening paragraph line.", y: 720 },
        { text: "Following paragraph line.", y: 700 },
      ] }]),
      filename: "single-column.pdf",
      mimeType: "application/pdf",
    })

    expect(parsed.layout).toBe("single")
    expect(parsed.text.indexOf("Opening paragraph line.")).toBeLessThan(parsed.text.indexOf("Following paragraph line."))
  })
})
