import type { LibraryDocument } from "../../../generated/prisma/client"
import { objectStore } from "@/lib/storage/object-store"
import { searchScholarlySources } from "@/lib/tools/scholarly-sources"
import { detectSectionTitle } from "./academic-semantic-chunker"
import { normalizeAcademicFormulas } from "./formula-normalizer"
import { parseLayoutAwareDocument } from "./layout-aware-parser"

type Passage = { text: string; sectionTitle: string; page: number; bbox?: number[] }

export async function pdfPassages(buffer: Buffer) {
  const { getDocument, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const loading = getDocument({ data: new Uint8Array(buffer), verbosity: 0 })
  const passages: Passage[] = []
  let sectionTitle = "Document"
  try {
    const pdf = await loading.promise
    if (pdf.numPages > 1500) throw new Error("PageLimit")
    for (let page = 1; page <= pdf.numPages; page++) {
      const sheet = await pdf.getPage(page)
      const view = sheet.getViewport({ scale: 1 })
      const { items } = await sheet.getTextContent()
      let current: Passage | undefined
      for (const item of items) {
        if (!("str" in item) || !item.str.trim()) continue
        const text = item.str.trim().replaceAll("\0", "")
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
          current = { text, sectionTitle, bbox: box, page }
          passages.push(current)
          if (passages.length > 5000) throw new Error("ChunkLimit")
        }
      }
      sheet.cleanup()
    }
    return passages
  } finally {
    await loading.destroy()
  }
}

async function filePassages(doc: LibraryDocument, localOnly: boolean) {
  const body = await objectStore().read(doc.objectKey!, doc.size!)
  const buffer = Buffer.from(await new Response(body).arrayBuffer())
  if (buffer.byteLength !== doc.size || (doc.mimeType === "application/pdf" && buffer.toString("ascii", 0, 5) !== "%PDF-")) {
    throw new Error("InvalidUpload")
  }
  const parsed = await parseLayoutAwareDocument({ buffer, localOnly, filename: doc.title, mimeType: doc.mimeType ?? undefined })
  if (parsed.format === "pdf") {
    const blocks = parsed.layoutBlocks
    if (parsed.parser === "external" && blocks?.length && blocks.every(b =>
      b.bbox?.length === 4 && b.bbox.every(v => Number.isFinite(v) && v >= 0 && v <= 1))) {
      let sectionTitle = "Document"
      return blocks.map(b => {
        sectionTitle = detectSectionTitle(b.text) ?? sectionTitle
        return { text: b.text, page: b.page, bbox: b.bbox, sectionTitle }
      })
    }
    try {
      const passages = await pdfPassages(buffer)
      if (passages.length) return passages
    } catch {
      console.warn("[library] PDF coordinates unavailable, using extracted sections")
    }
  }
  return parsed.chunks.map(c => ({ text: c.text, sectionTitle: c.metadata.section, page: c.metadata.page ?? 1 }))
}

export async function extractLibraryDocument(doc: LibraryDocument, localOnly = false) {
  let title = doc.title
  let raw: Passage[]
  if (doc.objectKey) {
    raw = await filePassages(doc, localOnly)
  } else {
    const identifier = doc.doi || doc.arxivId
    let abstract = doc.content
    if (!localOnly && !abstract && identifier) {
      const results = await searchScholarlySources(identifier, 8)
      const hit = results.find(r => (doc.doi && r.doi === doc.doi) || (doc.arxivId && r.arxivId === doc.arxivId))
      if (hit) {
        title = hit.title
        abstract = hit.snippet || hit.bibtex || ""
      } else if (title === identifier) {
        throw new Error("UnresolvedReference")
      }
    }
    raw = [{ text: [title, abstract, identifier].filter(Boolean).join("\n"), page: 1, sectionTitle: "Abstract" }]
  }
  const chunks = raw.flatMap(chunk => {
    const text = normalizeAcademicFormulas(chunk.text).replaceAll("\0", "")
    return (text.match(/[\s\S]{1,1600}/gu) ?? []).map(part => ({ ...chunk, text: part }))
  })
  if (!chunks.length || chunks.length > 5000) throw new Error("InvalidChunkCount")
  const content = chunks.map(chunk => chunk.text).join("\n")
  const formulas = content.match(/\$\$[\s\S]+?\$\$|\$[^$\n]+\$/g) ?? []
  const sections = chunks.flatMap((chunk, i) => i && chunk.sectionTitle === chunks[i - 1].sectionTitle
    ? [] : [{ title: chunk.sectionTitle, page: chunk.page, firstChunk: i }])
  return { title, content, sections, formulas, chunks }
}
