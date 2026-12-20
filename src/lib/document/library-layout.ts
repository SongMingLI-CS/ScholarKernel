import type { LibraryDocument } from "../../../generated/prisma/client"
import { objectStore } from "@/lib/storage/object-store"
import { searchScholarlySources } from "@/lib/tools/scholarly-sources"
import { detectSectionTitle } from "./academic-semantic-chunker"
import { normalizeAcademicFormulas } from "./formula-normalizer"
import { parseLayoutAwareDocument } from "./layout-aware-parser"

import type { ExternalRequestGuard } from "./external-request"
import { PARSE_LIMITS, readBytes, ensureTextBudget, validBox } from "./parse-limits"

type Passage = {
  text: string; sectionTitle: string; page: number | null; bbox?: number[]
  pageBasis: "pdfjs" | "external" | "estimated" | "line_match" | "unknown"
}

export async function pdfPassages(buffer: Buffer, signal?: AbortSignal) {
  const { getDocument, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const loading = getDocument({ data: new Uint8Array(buffer), verbosity: 0 })
  const passages: Passage[] = []
  let sectionTitle = "Document"
  try {
    const pdf = await loading.promise
    if (pdf.numPages > PARSE_LIMITS.coordinatePages) throw new Error("PageLimit")
    let chars = 0
    for (let page = 1; page <= pdf.numPages; page++) {
      signal?.throwIfAborted()
      const sheet = await pdf.getPage(page)
      const view = sheet.getViewport({ scale: 1 })
      const { items } = await sheet.getTextContent()
      let current: Passage | undefined
      for (const item of items) {
        if (!("str" in item) || !item.str.trim()) continue
        const text = item.str.trim().replaceAll("\0", "")
        chars += text.length
        if (chars > PARSE_LIMITS.textChars) throw new Error("TextBudgetExceeded")
        const [, , , , x, y] = Util.transform(view.transform, item.transform)
        const box = [x / view.width, (y - item.height) / view.height, (x + item.width) / view.width, y / view.height]
          .map(value => Math.max(0, Math.min(1, value)))
        const heading = detectSectionTitle(text)
        if (heading) sectionTitle = heading
        const last = current?.bbox
        if (current && last && !heading && current.text.length + text.length < 850 &&
            box[1] <= last[3] + 0.04 && box[1] >= last[1] - 0.01 && box[0] < last[2] + 0.04) {
          current.text += " " + text
          current.bbox = [Math.min(last[0], box[0]), Math.min(last[1], box[1]), Math.max(last[2], box[2]), Math.max(last[3], box[3])]
        } else {
          current = { text, sectionTitle, bbox: validBox(box) ? box : undefined, page, pageBasis: "pdfjs" }
          passages.push(current)
          if (passages.length > PARSE_LIMITS.coordinateBlocks) throw new Error("ChunkLimit")
        }
      }
      sheet.cleanup()
    }
    return passages
  } finally {
    await loading.destroy()
  }
}

async function filePassages(doc: LibraryDocument, localOnly: boolean, guard: ExternalRequestGuard) {
  const body = await objectStore().read(doc.objectKey!, doc.size!)
  const buffer = Buffer.from(await readBytes(new Response(body), doc.size!))
  guard.signal?.throwIfAborted()
  if (buffer.byteLength !== doc.size || (doc.mimeType === "application/pdf" && buffer.toString("ascii", 0, 5) !== "%PDF-")) {
    throw new Error("InvalidUpload")
  }
  const parsed = await parseLayoutAwareDocument({ ...guard, buffer, localOnly, filename: doc.title, mimeType: doc.mimeType ?? undefined })
  if (parsed.format === "pdf") {
    const blocks = parsed.layoutBlocks
    if (parsed.parser === "external" && blocks?.length && blocks.every(b =>
      validBox(b.bbox) && Number.isSafeInteger(b.page) && b.page >= 1 && b.page <= PARSE_LIMITS.coordinatePages)) {
      let sectionTitle = "Document"
      return blocks.map(b => {
        sectionTitle = detectSectionTitle(b.text) ?? sectionTitle
        return { text: b.text, page: b.page, bbox: b.bbox, sectionTitle, pageBasis: "external" as const }
      })
    }
    try {
      const passages = await pdfPassages(buffer, guard.signal)
      // The external parser can supply OCR text absent from the PDF text layer.
      // Only substitute PDF.js coordinates when all authored text is accounted for.
      if (passages.length && (parsed.parser !== "external" ||
        passages.map(p => p.text).join(" ").trim().replace(/\s+/gu, " ") === parsed.text.trim().replace(/\s+/gu, " "))) {
        return passages
      }
    } catch (error) {
      guard.signal?.throwIfAborted()
      if (error instanceof Error && error.message === "TextBudgetExceeded") throw error
      console.warn("[library] PDF coordinates unavailable, using extracted sections")
    }
  }
  return parsed.chunks.map((c): Passage => {
    const page = parsed.format === "pdf" && Number.isSafeInteger(c.metadata.page) && Number(c.metadata.page) > 0
      ? Number(c.metadata.page) : null
    return { text: c.text, sectionTitle: c.metadata.section, page, pageBasis: !page ? "unknown" : c.metadata.pageBasis === "line_match" ? "line_match" : "estimated" }
  })
}

export async function extractLibraryDocument(doc: LibraryDocument, localOnly = false, guard: ExternalRequestGuard = {}) {
  guard.signal?.throwIfAborted()
  let title = doc.title
  let raw: Passage[]
  if (doc.objectKey) {
    raw = await filePassages(doc, localOnly, guard)
  } else {
    const identifier = doc.doi || doc.arxivId
    let abstract = doc.content
    if (!localOnly && !abstract && identifier) {
      const results = await searchScholarlySources(identifier, 8, guard)
      const hit = results.find(r => (doc.doi && r.doi === doc.doi) || (doc.arxivId && r.arxivId === doc.arxivId))
      if (hit) {
        title = hit.title
        abstract = hit.snippet || hit.bibtex || ""
      } else if (title === identifier) {
        throw new Error("UnresolvedReference")
      }
    }
    raw = [{ text: [title, abstract, identifier].filter(Boolean).join("\n"), page: null, pageBasis: "unknown", sectionTitle: "Abstract" }]
  }
  const chunks: Passage[] = []
  let chars = 0
  for (const chunk of raw) {
    guard.signal?.throwIfAborted()
    ensureTextBudget(chunk.text)
    const text = normalizeAcademicFormulas(chunk.text).replaceAll("\0", "")
    for (const [part] of text.matchAll(/[\s\S]{1,1600}/gu)) {
      if (chunks.length >= PARSE_LIMITS.chunks) throw new Error("InvalidChunkCount")
      chars += part.length + (chunks.length ? 1 : 0)
      if (chars > PARSE_LIMITS.textChars) throw new Error("TextBudgetExceeded")
      chunks.push({ ...chunk, text: part })
    }
  }
  if (!chunks.length) throw new Error("InvalidChunkCount")
  const content = chunks.map(chunk => chunk.text).join("\n")
  ensureTextBudget(content)
  const formulas = content.match(/\$\$[\s\S]+?\$\$|\$[^$\n]+\$/g) ?? []
  const sections = chunks.flatMap((chunk, i) => i && chunk.sectionTitle === chunks[i - 1].sectionTitle
    ? [] : [{ title: chunk.sectionTitle, page: chunk.page, firstChunk: i }])
  return { title, content, sections, formulas, chunks }
}
