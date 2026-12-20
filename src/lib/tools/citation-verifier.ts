import { citationSections } from "@/lib/reference-sections"
import { appPath } from "@/lib/app-path"
import type { AcademicSearchHit } from "./search-tool"

function identifiers(text: string) {
  return Array.from(text.matchAll(/10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+/gi), ([raw]) => {
    // A trailing Markdown delimiter is not part of the DOI. Balanced
    // parentheses in a publisher-assigned suffix are significant.
    const value = raw.toLowerCase().replace(/[.,;:]+$/, "")
    const extra = value.split(")").length - value.split("(").length
    const suffix = value.match(/\)+$/)?.[0].length ?? 0
    return extra > 0 && suffix ? value.slice(0, -Math.min(extra, suffix)) : value
  })
}

function sourceDoi(source: AcademicSearchHit) {
  return identifiers(source.doi || source.url)[0]
}

function sameLink(source: AcademicSearchHit, link: string) {
  if (link === source.url) return true
  if (isProjectPreview(source.url)) return false
  const resolver = link.match(/^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+)$/i)
  return !!resolver && resolver[1].toLowerCase() === sourceDoi(source)
}

function mergeCheck(checked: Map<string, boolean>, key: string, agrees: boolean) {
  // A later bare [n] cannot erase an earlier inconsistent link to [n].
  checked.set(key, agrees && checked.get(key) !== false)
}

export function citationChecks(text: string, sources: AcademicSearchHit[], appendix = false) {
  const checked = new Map<string, boolean>()
  const byId = new Map<string, AcademicSearchHit | null>()
  const dois = new Set<string>()
  for (const [i, source] of sources.entries()) {
    const id = source.source_id || String(i + 1)
    byId.set(id, byId.has(id) ? null : source)
    const doi = sourceDoi(source)
    if (doi) dois.add(doi)
  }
  const prose = text.replace(/```[\s\S]*?```|`[^`]*`/g, "")
  for (const match of prose.matchAll(/\[(\d+(?:\s*[,，–-]\s*\d+)*)\]/g)) {
    for (const part of match[1].split(/[,，]/)) {
      const [start, end = start] = part.split(/[–-]/).map(Number)
      if (end < start || end - start > 200 || !Number.isSafeInteger(end)) {
        mergeCheck(checked, match[0], false)
        continue
      }
      for (let id = start; id <= end; id++) mergeCheck(checked, `[${id}]`, !!byId.get(String(id)))
    }
  }
  for (const doi of identifiers(prose)) mergeCheck(checked, doi, dois.has(doi))

  // Limit each check to its own citation. Do not bind a second citation's
  // DOI to the first one, or treat prose following a bare number as a title.
  const entries = appendix ? prose.replace(/\n[ \t]+(?![-*+]?\s*\[\d+\])/g, " ") : prose
  for (const line of entries.split("\n")) {
    const keys = [...line.matchAll(/\[([0-9]+)\]/g)]
    for (const [i, key] of keys.entries()) {
      const source = byId.get(key[1])
      if (!source) continue
      const rest = line.slice(key.index! + key[0].length, keys[i + 1]?.index).trim()
      const link = rest.match(/^(?:\]|\[([^\]\n]+)\])?\(((?:[^\s()]|\([^\s()]*\))+)\)/)
      const expected = sourceDoi(source)
      const title = link?.[1]
      const label = title ? `${key[0]} ${title}` : key[0]
      if (link) {
        const agrees = (!title || normalizeTitle(source.title) === normalizeTitle(title)) && sameLink(source, link[2])
        mergeCheck(checked, label, agrees)
      }
      const entry = appendix || !!title || /^(?:doi\s*[:：]|https?:\/\/(?:dx\.)?doi\.org\/|10\.\d{4,9}\/)/i.test(rest)
      if (!entry) continue
      if (!identifiers(rest).every(doi => expected === doi)) mergeCheck(checked, label, false)
      if (appendix && !link) {
        const plain = rest.split(/(?:\bdoi\s*[:：]|\bhttps?:\/\/|\b10\.\d{4,9}\/)/i, 1)[0]
        const normalized = normalizeTitle(plain)
        if (normalized && normalized !== normalizeTitle(source.title)) mergeCheck(checked, key[0], false)
        const url = rest.match(/https?:\/\/[^\s]+|\/api\/documents\/[^\s]+/i)?.[0]?.replace(/[.,;]+$/, "")
        if (url && !sameLink(source, url)) mergeCheck(checked, key[0], false)
      }
    }
  }
  return checked
}

export function verifyCitations(text: string, sources: AcademicSearchHit[]) {
  const sections = citationSections(text)
  const body = citationChecks(sections.body, sources)
  const appendix = citationChecks(sections.appendix, sources, true)
  const checked = new Map(body)
  for (const [key, valid] of appendix) mergeCheck(checked, key, valid)
  const appendixUnmatched = [...appendix.values()].filter(value => !value).length
  const unsupported = Array.from(checked).filter(([, valid]) => !valid).map(([key]) => key)
  const unmatched = [...body].filter(([, ok]) => !ok).map(([key]) => key)
  const verificationKind: CitationSummary["verificationKind"] = !body.size ? "no_body_keys" : unmatched.length ? "unmatched" : "identifiers_only"
  return { bodyChecked: body.size, unmatched, appendixChecked: appendix.size, appendixUnmatched, verificationKind, checked: checked.size, unsupported, score: checked.size ? 1 - unsupported.length / checked.size : 1 }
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

/** Counts belong to the original response before any generated bibliography or Canvas card. */
export type CitationSummary = {
  verificationKind: "no_body_keys" | "unmatched" | "identifiers_only"
  bodyChecked: number
  unmatched: number
  appendixChecked: number
  appendixUnmatched: number
}

export function citationSummary(report: ReturnType<typeof verifyCitations>): CitationSummary {
  const { verificationKind, bodyChecked, unmatched, appendixChecked, appendixUnmatched } = report
  return { verificationKind, bodyChecked, unmatched: unmatched.length, appendixChecked, appendixUnmatched }
}

export function parseCitationSummary(input: unknown): CitationSummary | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return
  const { bodyChecked, unmatched, appendixChecked, appendixUnmatched, verificationKind } = input as CitationSummary
  if (![bodyChecked, unmatched, appendixChecked, appendixUnmatched].every(n => Number.isSafeInteger(n) && n >= 0) ||
      unmatched > bodyChecked || appendixUnmatched > appendixChecked ||
      verificationKind !== (!bodyChecked ? "no_body_keys" : unmatched ? "unmatched" : "identifiers_only")) return
  return { bodyChecked, unmatched, appendixChecked, appendixUnmatched, verificationKind }
}

export function citationLabel(value: CitationSummary, lang: "zh" | "en") {
  const { bodyChecked: n, unmatched, appendixChecked: refs, appendixUnmatched: missing } = value
  const zh = lang === "zh"
  const body = !n ? (zh ? "未发现正文引文" : "No in-text citations found")
    : unmatched ? (zh ? `正文引文有 ${unmatched}/${n} 个标识待核对` : `${unmatched}/${n} in-text identifiers need review`)
    : (zh ? `正文 ${n} 个编号或标识可对应，语义未核实` : `${n} in-text identifiers matched. Claim support unverified`)
  if (!refs) return body
  return body + (zh ? ` · 原回答附录 ${refs} 个标识，${missing} 个待核对` : ` · Original references: ${refs} identifiers, ${missing} need review`)
}
