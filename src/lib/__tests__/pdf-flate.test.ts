import { describe, expect, it } from "vitest"

import { extractPdfFromBuffer } from "@/lib/document/pdf-text-extract"
import { createTextPdfBuffer } from "@/lib/__tests__/fixtures/text-pdf"

describe("PDF.js FlateDecode extraction", () => {
  it("extracts readable text and page metadata from compressed content streams", async () => {
    const parsed = await extractPdfFromBuffer(createTextPdfBuffer([
      { lines: ["Compressed academic content is readable."] },
      { lines: ["The second compressed page remains page two."] },
    ], { compress: true }))

    expect(parsed.text).toContain("Compressed academic content is readable.")
    expect(parsed.blocks.some((block) => block.text.includes("second compressed page") && block.page === 2)).toBe(true)
    expect(parsed.pageGeometries).toHaveLength(2)
  })
})
