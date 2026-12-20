import { createHash } from "node:crypto"
import { checkExternalRequest, ProjectPolicyChanged, type ExternalRequestGuard } from "@/lib/document/external-request"
import Redis from "ioredis"
import { XMLParser } from "fast-xml-parser"
import { escapeBibTeXField } from "@/lib/bibtex-format"
import { traced } from "@/lib/trace"
import type { AcademicSearchHit } from "./search-tool"

const providers = ["openalex", "semantic", "arxiv", "crossref"] as const
type Source = typeof providers[number]
type Row = Record<string, unknown>
const row = (x: unknown): Row => x && typeof x === "object" ? x as Row : {}
const list = (x: unknown): unknown[] => Array.isArray(x) ? x : x == null ? [] : [x]
const str = (x: unknown) => typeof x === "string" ? x.trim().replace(/\s+/g, " ") : ""

export function normalizeScholarlyHits(source: Source, input: unknown): AcademicSearchHit[] {
  const data = row(input)
  const entries = data.results ?? data.data ?? row(data.message).items ?? row(data.feed).entry
  return list(entries).flatMap((item, i) => {
    const entry = row(item)
    const title = str(list(entry.title)[0])
    const ids = row(entry.externalIds)
    const doi = str(entry.doi || entry.DOI || ids.DOI).replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").toLowerCase()
    const arxivId = str(ids.ArXiv) || str(entry.id).split("/abs/")[1]
    const url = doi ? "https://doi.org/" + doi : str(entry.url ?? entry.id)
    if (!title || !/^https?:\/\/[^ ]+$/i.test(url)) return []
    const authors = list(entry.authors ?? entry.authorships ?? entry.author).map(person => {
      const p = row(person)
      return str(p.name ?? row(p.author).display_name) || [str(p.given), str(p.family)].filter(Boolean).join(" ")
    }).filter(Boolean)
    const published = list(list(row(entry.issued)["date-parts"])[0])[0]
    const year = Number(entry.year ?? entry.publication_year ?? published ?? str(entry.published).slice(0, 4)) || undefined
    const venue = str(entry.venue ?? list(entry["container-title"])[0] ?? row(row(entry.primary_location).source).display_name)
    const citationCount = Number(entry.citationCount ?? entry.cited_by_count ?? entry["is-referenced-by-count"])
    const fields = { title, author: authors.join(" and "), year, journal: venue, doi, url }
    const bibtex = "@article{ref" + (i + 1) + ",\n" + Object.entries(fields)
      .filter(([, value]) => value).map(([key, value]) => "  " + key + " = {" + escapeBibTeXField(String(value)) + "}").join(",\n") + "\n}"
    return [{ source_id: String(i + 1), source, title, url, authors, year, venue, doi: doi || undefined,
      arxivId, citationCount: Number.isFinite(citationCount) ? citationCount : undefined, bibtex,
      snippet: str(entry.summary ?? entry.abstract).replace(/<[^>]+>/g, "").slice(0, 3000) }]
  })
}

function requestFor(source: Source, query: string, limit: number) {
  const n = String(Math.min(30, Math.max(limit, 1)))
  const headers = new Headers({ Accept: "application/json" })
  const urls = {
    openalex: "https://api.openalex.org/works",
    semantic: "https://api.semanticscholar.org/graph/v1/paper/search",
    arxiv: "https://export.arxiv.org/api/query",
    crossref: "https://api.crossref.org/works",
  }
  const url = new URL(urls[source])
  switch (source) {
    case "openalex":
      url.search = new URLSearchParams({ search: query, per_page: n }).toString()
      if (process.env.OPENALEX_API_KEY) url.searchParams.set("api_key", process.env.OPENALEX_API_KEY)
      break
    case "semantic":
      url.search = new URLSearchParams({ query, limit: n, fields: "title,url,abstract,authors,year,venue,citationCount,externalIds" }).toString()
      if (process.env.SEMANTIC_SCHOLAR_API_KEY) headers.set("x-api-key", process.env.SEMANTIC_SCHOLAR_API_KEY)
      break
    case "arxiv":
      headers.set("Accept", "application/atom+xml")
      url.search = new URLSearchParams({ search_query: "all:" + query, max_results: n }).toString()
      break
    case "crossref":
      url.search = new URLSearchParams({ query, rows: n }).toString()
  }
  return { url, headers }
}

let redis: Redis | undefined
export function closeScholarlyCache() {
  redis?.disconnect()
  redis = undefined
}

function cache() {
  if (!process.env.REDIS_URL) return
  if (!redis || redis.status === "end") {
    redis = new Redis(process.env.REDIS_URL, { connectTimeout: 300, commandTimeout: 500, maxRetriesPerRequest: 0, retryStrategy: () => null })
    redis.on("error", () => console.warn("[search] result cache unavailable"))
  }
  return redis
}

const inflight = new Map<Source, number>()
async function fetchSource(source: Source, query: string, limit: number, guard: ExternalRequestGuard) {
  return traced("retrieval.search", { provider: source }, async span => {
    const key = "sk:academic:v1:" + source + ":" + createHash("sha256").update(JSON.stringify([query, limit])).digest("hex")
    const client = cache()
    try {
      const cached = await client?.get(key)
      if (cached) {
        span.setAttribute("cacheHit", true)
        return JSON.parse(cached) as AcademicSearchHit[]
      }
    } catch { console.warn("[search] cache read failed") }
    span.setAttribute("cacheHit", false)
    if ((inflight.get(source) ?? 0) >= 3) throw new Error("SourceBusy")
    inflight.set(source, (inflight.get(source) ?? 0) + 1)
    try {
      const { url, headers } = requestFor(source, query, limit)
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)))
        await checkExternalRequest(guard)
        const timeout = AbortSignal.timeout(4500)
        const signal = guard.signal ? AbortSignal.any([timeout, guard.signal]) : timeout
        const response = await fetch(url, { headers, signal, redirect: "error" }).catch(() => null)
        if (!response?.ok) {
          await response?.body?.cancel().catch(() => undefined)
          if (!response || response.status === 429 || response.status >= 500) continue
          break
        }
        const raw = source === "arxiv"
          ? new XMLParser({ removeNSPrefix: true, processEntities: false }).parse(await response.text())
          : await response.json()
        const hits = normalizeScholarlyHits(source, raw)
        if (hits.length) {
          try { await client?.set(key, JSON.stringify(hits), "EX", 21600) }
          catch { console.warn("[search] cache write failed") }
        }
        return hits
      }
      throw new Error("SourceUnavailable")
    } finally {
      inflight.set(source, (inflight.get(source) ?? 1) - 1)
    }
  })
}

export async function searchScholarlySources(query: string, limit: number, guard: ExternalRequestGuard = {}): Promise<AcademicSearchHit[]> {
  const settled = await Promise.allSettled(providers.map(source => fetchSource(source, query.slice(0, 512), limit, guard)))
  guard.signal?.throwIfAborted()
  if (settled.some(r => r.status === "rejected" && r.reason instanceof ProjectPolicyChanged)) throw new ProjectPolicyChanged()
  const batches = settled.flatMap((entry, i) => {
    if (entry.status === "fulfilled") return [entry.value]
    console.warn("[search] unavailable", providers[i])
    return []
  })
  if (!batches.length) throw new Error("ScholarlySearchUnavailable")
  const seen = new Set<string>()
  const results: AcademicSearchHit[] = []
  for (let i = 0; i < limit && results.length < limit; i++) {
    for (const batch of batches) {
      const hit = batch[i]
      if (!hit || results.length >= limit) continue
      const key = hit.doi || hit.url
      if (seen.has(key)) continue
      seen.add(key)
      results.push({ ...hit, source_id: String(results.length + 1) })
    }
  }
  return results
}
