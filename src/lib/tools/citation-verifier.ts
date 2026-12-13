import { appPath } from "@/lib/app-path"
import type { AcademicSearchHit } from "./search-tool"

export function citationChecks(text: string, sources: AcademicSearchHit[]) {
  const checked = new Map<string, boolean>()
  const ids = new Set(sources.map((hit, index) => hit.source_id || String(index + 1)))
  const dois = new Set(sources.map(hit => (hit.doi || hit.url.match(/10\.\d{4,9}\/\S+/i)?.[0])?.toLowerCase()))
  const titles = new Set(sources.map(hit => normalizeTitle(hit.title)))
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`/g, "")
  for (const match of prose.matchAll(/\[(\d+(?:\s*[,，–-]\s*\d+)*)\]/g)) {
    for (const part of match[1].split(/[,，]/)) {
      const [start, end = start] = part.split(/[–-]/).map(Number)
      if (end < start || end - start > 200 || !Number.isSafeInteger(end)) {
        checked.set(match[0], false)
        continue
      }
      for (let id = start; id <= end; id++) checked.set(`[${id}]`, ids.has(String(id)))
    }
  }
  for (const match of prose.matchAll(/10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+/gi)) {
    const doi = match[0].replace(/[.,;:]+$/, "").replace(/\)$/, value => match[0].includes("(") ? value : "").toLowerCase()
    checked.set(doi, dois.has(doi))
  }
  for (const match of prose.matchAll(/(?:^|\n)\s*(?:[-*]\s*)?\[\d+\]\s*\[([^\]]+)\]\(/g)) {
    checked.set(match[1], titles.has(normalizeTitle(match[1])))
  }
  return checked
}

export function verifyCitations(text: string, sources: AcademicSearchHit[]) {
  const checked = citationChecks(text, sources)
  const unsupported = Array.from(checked).filter(([, valid]) => !valid).map(([key]) => key)
  return { checked: checked.size, unsupported, score: checked.size ? 1 - unsupported.length / checked.size : 1 }
}

function normalizeTitle(title: string) {
  return title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
}

export function isProjectPreview(url: string) {
  const prefix = appPath("/api/documents/")
  return url.startsWith(prefix) && /^[\w-]+\/preview\?chunkId=[\w-]+$/.test(url.slice(prefix.length))
}

/** Keep code, existing Markdown links and non-library references unchanged. */
export function linkProjectCitations(text: string, sources: AcademicSearchHit[]) {
  const links = new Map(sources.filter(hit => isProjectPreview(hit.url)).map(hit => [hit.source_id, hit.url]))
  if (!links.size) return text
  return text.replace(/```[\s\S]*?```|`[^`]*`|(?<![!\\[])\[(\d+)\](?![\](])/g, (raw, id) => {
    const url = links.get(id)
    return url ? "[" + raw + "](" + url + ")" : raw
  })
}
