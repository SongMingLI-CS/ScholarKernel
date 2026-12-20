import { mergeAcademicSearchHits } from "@/lib/tools/academic-search-strategy"
import type { AcademicSearchHit, AcademicSearchResponse } from "@/lib/tools/search-tool"

export function mergeResearchEvidence(existing: AcademicSearchHit[], result: AcademicSearchResponse) {
  const incoming = Array.isArray(result.results) ? result.results : []
  const sources = mergeAcademicSearchHits(existing, incoming)
  if (existing.some((hit, i) => sources[i]?.url !== hit.url || sources[i].source_id !== hit.source_id)) {
    throw new Error("EvidenceChanged")
  }
  const index = new Map(sources.map(hit => [hit.url.trim(), hit]))
  const results: AcademicSearchHit[] = []
  for (const hit of incoming) {
    const key = hit.url?.trim()
    const canonical = index.get(key)
    if (!canonical || !index.delete(key)) continue
    results.push(canonical)
  }
  return { sources, response: { ...result, results, total: results.length } }
}

// Only durable executions call this function. The browser also imports the executor.
export async function sourceDigest(sources: AcademicSearchHit[]) {
  const fields = sources.map(s => [s.source_id, s.url, s.title, s.doi, s.arxivId, s.snippet])
  return checkpointDigest(fields)
}

/** Fixed-order fields only. Never persist a second copy of the prompt or the submission. */
export async function checkpointDigest(fields: readonly unknown[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(fields))
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}
