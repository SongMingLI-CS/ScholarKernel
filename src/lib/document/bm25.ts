import type { AcademicChunk } from "@/lib/document/academic-semantic-chunker"

const K1 = 1.2
const B = 0.75

export type Bm25Result = {
  chunk: AcademicChunk
  score: number
}

type IndexedChunk = {
  chunk: AcademicChunk
  termFrequencies: Map<string, number>
  length: number
  index: number
}

function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLocaleLowerCase("en-US")
  const matches = normalized.match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []
  const tokens: string[] = []

  for (const match of matches) {
    if (!/^\p{Script=Han}+$/u.test(match)) {
      tokens.push(match)
      continue
    }
    if (match.length === 1) {
      tokens.push(match)
      continue
    }
    for (let i = 0; i < match.length - 1; i += 1) {
      tokens.push(match.slice(i, i + 2))
    }
  }

  return tokens
}

/** Return a bounded excerpt near the first matched query term for CLI demos and logs. */
export function formatBm25Excerpt(text: string, query: string, maxChars = 600): string {
  const normalized = text.replace(/\s+/g, " ").trim()
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.trunc(maxChars)) : 600
  if (normalized.length <= limit) return normalized
  if (limit <= 2) return normalized.slice(0, limit)

  const lower = normalized.toLocaleLowerCase("en-US")
  const firstMatch = tokenize(query)
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0]
  const start = firstMatch === undefined ? 0 : Math.max(0, firstMatch - Math.floor(limit * 0.35))
  const hasPrefix = start > 0
  let contentLength = limit - (hasPrefix ? 1 : 0)
  let end = Math.min(normalized.length, start + contentLength)
  const hasSuffix = end < normalized.length
  if (hasSuffix) {
    contentLength -= 1
    end = start + contentLength
  }
  return `${hasPrefix ? "…" : ""}${normalized.slice(start, end)}${hasSuffix ? "…" : ""}`
}

function toTermFrequencies(tokens: string[]): Map<string, number> {
  const frequencies = new Map<string, number>()
  for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
  return frequencies
}

/** A deterministic, in-memory BM25 index over parsed academic chunks. */
export class Bm25Index {
  private readonly documents: IndexedChunk[]
  private readonly documentFrequencies = new Map<string, number>()
  private readonly averageLength: number

  constructor(chunks: readonly AcademicChunk[]) {
    this.documents = chunks.map((chunk, index) => {
      const termFrequencies = toTermFrequencies(tokenize(chunk.text))
      for (const term of termFrequencies.keys()) {
        this.documentFrequencies.set(term, (this.documentFrequencies.get(term) ?? 0) + 1)
      }
      return {
        chunk,
        termFrequencies,
        length: [...termFrequencies.values()].reduce((total, count) => total + count, 0),
        index,
      }
    })

    this.averageLength = this.documents.length
      ? this.documents.reduce((total, document) => total + document.length, 0) / this.documents.length
      : 0
  }

  search(query: string, topK = 5): Bm25Result[] {
    const limit = Number.isFinite(topK) ? Math.max(0, Math.trunc(topK)) : 0
    const terms = [...new Set(tokenize(query))]
    const documentCount = this.documents.length
    if (limit === 0 || terms.length === 0 || documentCount === 0 || this.averageLength === 0) return []

    const scored = this.documents.map((document) => {
      let score = 0
      for (const term of terms) {
        const termFrequency = document.termFrequencies.get(term) ?? 0
        if (termFrequency === 0) continue

        const documentFrequency = this.documentFrequencies.get(term) ?? 0
        const inverseDocumentFrequency = Math.log(
          1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5)
        )
        const lengthNormalization = K1 * (1 - B + B * (document.length / this.averageLength))
        score += inverseDocumentFrequency * ((termFrequency * (K1 + 1)) / (termFrequency + lengthNormalization))
      }
      return { chunk: document.chunk, score, index: document.index }
    })

    return scored
      .filter((result) => result.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, limit)
      .map(({ chunk, score }) => ({ chunk, score }))
  }
}
