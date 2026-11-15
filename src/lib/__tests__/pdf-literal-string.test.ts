import { describe, expect, it } from "vitest"

import { extractPdfFromBuffer } from "@/lib/document/pdf-text-extract"
import { createTextPdfBuffer } from "@/lib/__tests__/fixtures/text-pdf"

describe("PDF.js text decoding", () => {
  it("preserves parentheses, backslashes, and punctuation in extracted text", async () => {
    const text = "Nested (parenthetical) text and a literal backslash \\ remain intact."
    const parsed = await extractPdfFromBuffer(createTextPdfBuffer([{ lines: [text] }]))

    expect(parsed.text).toContain(text)
  })
})
