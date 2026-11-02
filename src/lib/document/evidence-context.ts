import type { AcademicSearchHit } from "@/lib/tools/search-tool"

/** Offsets address the indexed, normalized chunk, never invented PDF byte positions. */
export type SourceEvidenceSpan = {
  text: string
  textHash: string | null
  documentRevision: number | null
  section: string | null
  offsetUnit: "utf16"
  offsetBasis: "chunk" | "retrieval_snippet"
  start: number
  end: number
}

export type EvidenceContextOptions = {
  /** Text budget only. The model request guard must also account for the JSON envelope and prompts. */
  maxEvidenceTokens?: number
  maxSpanTokens?: number
}

type DiscardReason = "duplicate_span" | "context_token_budget" | "span_token_budget" | "source_limit" | "empty_evidence"
type DiscardedSpan = { sourceId: string; documentId: string | null; chunkId: string | null; start: number; end: number; reason: DiscardReason }
export type ModelEvidence = SourceEvidenceSpan & {
  sourceId: string
  documentId: string | null
  chunkId: string | null
  pageNumber: number | null
  /** Hash covers the original source span; selected text is identified by start/end. */
  textHashScope: "source_span"
  sourceSpanStart: number
  sourceSpanEnd: number
  retrievalScore: number | null
  denseScore: number | null
  fusionScore: number | null
  rerankScore: number | null
  truncationReasons: string[]
  discardedRanges: Array<{ start: number; end: number }>
}

export type ModelEvidenceContext = {
  items: ModelEvidence[]
  discarded: DiscardedSpan[]
  budget: {
    maxTextTokens: number
    maxSpanTokens: number
    usedTextTokens: number
    estimator: "utf8_bytes_upper_bound"
    scope: "evidence_text_only"
  }
}

const DEFAULT_TEXT_TOKENS = 12_000
const DEFAULT_SPAN_TOKENS = 6_000
const MAX_TEXT_TOKENS = 64_000
const MAX_SPAN_TOKENS = 16_000
const MAX_SOURCES = 24

function checkedBudget(value: number | undefined, fallback: number, ceiling: number): number {
  const budget = value ?? fallback
  if (!Number.isInteger(budget) || budget <= 0 || budget > ceiling) throw new Error(`Evidence token budget must be an integer in [1, ${ceiling}]`)
  return budget
}

/** A byte upper bound avoids the English-only chars/4 heuristic for Chinese and mixed text. */
function boundedPrefix(text: string, maxTokens: number): { text: string; tokens: number } {
  let end = 0, tokens = 0
  for (const point of text) {
    const code = point.codePointAt(0)!
    const bytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (tokens + bytes > maxTokens) break
    tokens += bytes
    end += point.length
  }
  return { text: text.slice(0, end), tokens }
}

/**
 * Retain ranked chunk boundaries where possible, then a visible prefix if the remaining budget is smaller.
 * This is a deterministic allocation, not a claim of semantic summarization or model-specific tokenization.
 * Global citation IDs are resolved from the hit at selection time, after fusion/reconciliation.
 */
export function selectModelEvidenceContext(hits: AcademicSearchHit[], options: EvidenceContextOptions = {}): ModelEvidenceContext {
  const maxTextTokens = checkedBudget(options.maxEvidenceTokens, DEFAULT_TEXT_TOKENS, MAX_TEXT_TOKENS)
  const maxSpanTokens = checkedBudget(options.maxSpanTokens, DEFAULT_SPAN_TOKENS, MAX_SPAN_TOKENS)
  const context: ModelEvidenceContext = { items: [], discarded: [], budget: {
    maxTextTokens, maxSpanTokens, usedTextTokens: 0, estimator: "utf8_bytes_upper_bound", scope: "evidence_text_only",
  } }
  const seen = new Set<string>()
  const citationSpans = new Map<string, string>()
  for (const [index, hit] of hits.entries()) {
    const sourceId = hit.source_id?.trim() || String(index + 1)
    const span: SourceEvidenceSpan = hit.evidence ?? { text: hit.snippet ?? "", textHash: null, documentRevision: null,
      section: null, offsetUnit: "utf16", offsetBasis: "retrieval_snippet", start: 0, end: (hit.snippet ?? "").length }
    if (!Number.isInteger(span.start) || span.start < 0 || span.end !== span.start + span.text.length) {
      throw new Error("Evidence source span offsets do not match its text")
    }
    const documentId = hit.documentId ?? null, chunkId = hit.chunkId ?? null
    const identity = JSON.stringify([documentId, chunkId, hit.url, span.documentRevision, span.textHash, span.start, span.end])
    const existingCitation = citationSpans.get(sourceId)
    if (existingCitation && existingCitation !== identity) throw new Error(`Evidence citation source ID conflict: ${sourceId}`)
    citationSpans.set(sourceId, identity)
    const discard = (reason: DiscardReason) => context.discarded.push({ sourceId, documentId, chunkId, start: span.start, end: span.end, reason })
    if (seen.has(identity)) { discard("duplicate_span"); continue }
    seen.add(identity)
    if (!span.text) { discard("empty_evidence"); continue }
    if (context.items.length >= MAX_SOURCES) { discard("source_limit"); continue }
    const remaining = maxTextTokens - context.budget.usedTextTokens
    const available = Math.min(remaining, maxSpanTokens)
    const selected = boundedPrefix(span.text, available)
    if (!selected.text) { discard("context_token_budget"); continue }
    const end = span.start + selected.text.length
    const truncated = end < span.end
    const truncationReasons = hit.evidence ? [] : ["only_retrieval_snippet_available"]
    if (truncated) truncationReasons.push(remaining <= maxSpanTokens ? "context_token_budget" : "span_token_budget")
    context.items.push({ ...span, sourceId, documentId, chunkId,
      pageNumber: Number.isInteger(hit.pageNumber) && (hit.pageNumber ?? 0) > 0 ? hit.pageNumber! : null,
      text: selected.text, end, sourceSpanStart: span.start, sourceSpanEnd: span.end, textHashScope: "source_span",
      retrievalScore: hit.retrievalScore ?? null, denseScore: hit.denseScore ?? null, fusionScore: hit.fusionScore ?? null, rerankScore: hit.rerankScore ?? null,
      truncationReasons, discardedRanges: truncated ? [{ start: end, end: span.end }] : [],
    })
    context.budget.usedTextTokens += selected.tokens
  }
  return context
}
