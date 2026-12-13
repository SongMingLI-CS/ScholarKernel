import { createHash } from "node:crypto"
import { parseCitations } from "@/lib/utils/citation-parser"

type Entry = { title: string; doi?: string; arxivId?: string; content?: string; sourceKey: string }
const clean = (value: unknown) => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : ""

export function parseBibliography(raw: string): Entry[] {
  const records = new Map<string, Entry>()
  function add(title: string, id: string, abstract = "") {
    const doi = id.match(/10\.\d{4,9}\/[-._;()/:a-z\d]+/i)?.[0].toLowerCase()
    const arxivId = id.match(/(?:^|arxiv:|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z]+)?\/\d{7}(?:v\d+)?)/i)?.[1]
    const label = (title || doi || arxivId || "").slice(0, 500)
    if (!label || (doi && doi.length > 512)) return
    const sourceKey = doi || arxivId || createHash("sha256").update(label.toLowerCase()).digest("hex")
    if (!records.has(sourceKey)) {
      records.set(sourceKey, { title: label, doi, arxivId, content: abstract.slice(0, 20_000) || undefined, sourceKey })
    }
    if (records.size > 200) throw new Error("TooManyRecords")
  }

  const input = raw.trim()
  if (/^[\[{]/.test(input)) {
    const data = JSON.parse(input)
    const items = Array.isArray(data) ? data : data?.items
    if (!Array.isArray(items)) throw new Error("InvalidBibliography")
    for (const item of items) {
      const row = item?.data ?? item
      add(clean(row?.title), clean(row?.DOI || row?.doi || row?.url || row?.URL), clean(row?.abstractNote || row?.abstract))
    }
  } else if (/^@\w+\s*[{(]|^TY\s+-/im.test(input)) {
    for (const record of parseCitations(input)) {
      const abstract = record.raw.match(/abstract\s*=\s*[{"]([^}"]+)/i)?.[1]
      add(clean(record.title), clean(record.doi || record.raw), clean(abstract))
    }
  } else {
    for (const item of input.split(/[\s,]+/)) add("", item)
  }
  return Array.from(records.values())
}
