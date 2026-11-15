import { deflateSync } from "node:zlib"

export type PdfFixtureLine = string | { text: string; x?: number; y?: number }

export type PdfFixturePage = {
  lines?: PdfFixtureLine[]
  streams?: PdfFixtureLine[][]
  mediaBox?: [number, number, number, number]
}

function escapePdfString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")
}

/** Builds a small, valid text PDF with xref offsets, page tree, font resources, and optional Flate streams. */
export function createTextPdfBuffer(
  pages: PdfFixturePage[],
  options: { compress?: boolean } = {}
): Buffer {
  const streamLines = pages.map((page) => page.streams ?? [page.lines ?? []])
  const pageObjectNumbers: number[] = []
  const contentObjectNumbers: number[][] = []
  let nextObjectNumber = 4
  for (const streams of streamLines) {
    pageObjectNumbers.push(nextObjectNumber++)
    contentObjectNumbers.push(streams.map(() => nextObjectNumber++))
  }

  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from(
      `<< /Type /Pages /Kids [${pageObjectNumbers.map((number) => `${number} 0 R`).join(" ")}] /Count ${pages.length} >>`,
      "latin1"
    ),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "latin1"),
  ]

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex]!
    const contents = contentObjectNumbers[pageIndex]!
    const contentRefs = contents.map((number) => `${number} 0 R`).join(" ")
    const mediaBox = page.mediaBox ?? [0, 0, 612, 792]
    objects.push(Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox.join(" ")}] /Resources << /Font << /F1 3 0 R >> >> /Contents [${contentRefs}] >>`,
      "latin1"
    ))

    for (const stream of streamLines[pageIndex]!) {
      const text = stream.map((line, lineIndex) => {
        const value = typeof line === "string" ? line : line.text
        const x = typeof line === "string" ? 72 : line.x ?? 72
        const y = typeof line === "string" ? 740 - lineIndex * 16 : line.y ?? 740 - lineIndex * 16
        return `BT /F1 10 Tf ${x} ${y} Td (${escapePdfString(value)}) Tj ET`
      }).join("\n")
      const plainBytes = Buffer.from(text, "latin1")
      const streamBytes = options.compress ? deflateSync(plainBytes) : plainBytes
      const filter = options.compress ? " /Filter /FlateDecode" : ""
      objects.push(Buffer.concat([
        Buffer.from(`<< /Length ${streamBytes.length}${filter} >>\nstream\n`, "latin1"),
        streamBytes,
        Buffer.from("\nendstream", "latin1"),
      ]))
    }
  }

  const parts = [Buffer.from("%PDF-1.7\n", "latin1")]
  const offsets: number[] = []
  let byteLength = parts[0]!.length
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(byteLength)
    const object = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, "latin1"),
      objects[index]!,
      Buffer.from("\nendobj\n", "latin1"),
    ])
    parts.push(object)
    byteLength += object.length
  }

  const xrefOffset = byteLength
  const xref = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "]
  for (const offset of offsets) xref.push(`${String(offset).padStart(10, "0")} 00000 n `)
  parts.push(Buffer.from(
    `${xref.join("\n")}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
    "latin1"
  ))
  return Buffer.concat(parts)
}
