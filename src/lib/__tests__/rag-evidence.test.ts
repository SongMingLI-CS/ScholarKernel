import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

const state = vi.hoisted(() => ({ findMany: vi.fn(), rerank: vi.fn() }))
vi.mock("@/lib/prisma", () => ({ prisma: { document: { findMany: async () => [] }, documentChunk: { findMany: state.findMany } } }))
vi.mock("@/lib/document/embedding-gateway", () => ({ configuredLocalEmbeddingProvider: () => null, readStoredEmbedding: () => null, cosineSimilarity: () => 0 }))
vi.mock("@/lib/document/rerank-gateway", async original => ({ ...await original<object>(), rerankWithLocalService: state.rerank }))
import { searchConversationDocumentChunks } from "@/lib/document/search-conversation-chunks"
import { formatResearchResultsForContext, reconcileAcademicSearchSources, serializeResearchOutputForReasoning } from "@/lib/tools/academic-search-strategy"
import { serializeSubtaskForReasoning } from "@/lib/agent/llm-utils"

const sha = (text: string) => createHash("sha256").update(text).digest("hex")
const text = "battery 电池 bilingual evidence. ".repeat(70) + "TAIL_FINDING_SUPPORTED_BY_FULL_CHUNK"
function row(id = "chunk-a", pageNumber: number | null = 2, content = text) {
  return { id, documentId: "doc-a", section: "Results", pageNumber, content, contentHash: sha(content),
    embedding: null, embeddingModel: null, embeddingRevision: null, document: { id: "doc-a", title: "Battery study", version: 3 } }
}
function hit(content: string, sourceId = "8", chunkId = "chunk-a"): AcademicSearchHit {
  return { source_id: sourceId, title: "Battery study · Results", url: `scholarkernel://documents/doc-a/chunks/${chunkId}`,
    snippet: content.slice(0, 1400), documentId: "doc-a", chunkId, sourceKind: "local_document", pageNumber: null,
    evidence: { text: content, textHash: sha(content), documentRevision: 3, section: "Results", offsetUnit: "utf16", offsetBasis: "chunk", start: 0, end: content.length },
    retrievalScore: 2.5, rerankScore: 4 }
}
const serialize = (hits: AcademicSearchHit[], maxEvidenceTokens?: number) => serializeResearchOutputForReasoning(
  { provider: "tavily", query: "battery", total: hits.length, results: hits }, { includeCitationDetails: false, maxEvidenceTokens })

beforeEach(() => {
  state.findMany.mockImplementation(async (args: { where: { id?: unknown } }) => args.where.id ? [] : [row()])
  state.rerank.mockResolvedValue(null)
})

describe("R4 traceable model evidence", () => {
  it("preserves the full indexed span beyond the 1400 retrieval and 360 reasoning previews", async () => {
    const hits = await searchConversationDocumentChunks("user", "conversation", "battery 电池")
    expect(hits[0].snippet).toHaveLength(1400)
    expect(hits[0].evidence?.text).toBe(text)
    const result = serialize(hits)
    expect(result.references[0].snippet_preview!.length).toBeLessThanOrEqual(361)
    expect(result.evidence_context.items[0]).toMatchObject({ sourceId: "1", documentId: "doc-a", chunkId: "chunk-a", pageNumber: 2,
      section: "Results", documentRevision: 3, textHash: sha(text), textHashScope: "source_span", text,
      start: 0, end: text.length, offsetUnit: "utf16", offsetBasis: "chunk", retrievalScore: expect.any(Number), truncationReasons: [], discardedRanges: [] })
  })

  it("keeps short text exact, with unknown page null and no invented document offsets", () => {
    const result = serialize([hit("  bilingual 电池 🧪 result.  ")])
    expect(result.evidence_context.items[0]).toMatchObject({ sourceId: "8", pageNumber: null, text: "  bilingual 电池 🧪 result.  ", start: 0, end: 27, offsetBasis: "chunk" })
    expect(result.evidence_context.discarded).toEqual([])
  })

  it("records long-span omissions and obeys a finite multilingual text token budget", () => {
    const original = "电池🧪中文 English ".repeat(2000)
    const result = serialize([hit(original), hit("second evidence", "9", "chunk-b")], 1200)
    const context = result.evidence_context
    expect(context.budget.usedTextTokens).toBeLessThanOrEqual(1200)
    expect(context.items[0].text.length).toBeGreaterThan(0)
    expect(context.items[0].text).not.toMatch(/[\uD800-\uDBFF]$/)
    expect(context.items[0].text).toBe(original.slice(0, context.items[0].end))
    expect(context.items[0].truncationReasons).toContain("context_token_budget")
    expect(context.items[0].discardedRanges).toEqual([{ start: context.items[0].end, end: original.length }])
    expect(context.discarded).toContainEqual(expect.objectContaining({ sourceId: "9", reason: "context_token_budget", start: 0, end: 15 }))
  })

  it("deduplicates the same chunk without collapsing different pages from one document", () => {
    const a = hit("first page", "2"), b = { ...hit("second page", "3", "chunk-b"), pageNumber: 5 }
    const result = serialize([a, a, b])
    expect(result.evidence_context.items.map(item => [item.sourceId, item.chunkId, item.pageNumber])).toEqual([["2", "chunk-a", null], ["3", "chunk-b", 5]])
    expect(result.evidence_context.discarded).toContainEqual(expect.objectContaining({ reason: "duplicate_span", sourceId: "2" }))
  })

  it("preserves citation identity after global reconciliation and forwarding between nodes", () => {
    const existing: AcademicSearchHit[] = [{ source_id: "1", title: "Web", url: "https://example.test/a" }]
    const reconciled = reconcileAcademicSearchSources(existing, [hit(text, "1")])
    const nodeOutput = { provider: "tavily", query: "battery", total: 1, results: reconciled.results }
    const first = serializeSubtaskForReasoning({ id: "collect", ok: true, summary: "collected", output: nodeOutput })
    const resumedOutput = JSON.parse(JSON.stringify(nodeOutput))
    const second = serializeSubtaskForReasoning({ id: "collect", ok: true, summary: "collected", output: resumedOutput })
    expect(first).toEqual(second)
    expect(JSON.stringify(first)).toContain("TAIL_FINDING_SUPPORTED_BY_FULL_CHUNK")
    expect(serialize(reconciled.results).evidence_context.items[0].sourceId).toBe("2")
  })

  it("retains full span/page mapping when the reranker throws", async () => {
    state.rerank.mockRejectedValue(new Error("offline fixture"))
    state.findMany.mockImplementation(async (args: { where: { id?: unknown } }) => args.where.id ? [] : [row("a", null), row("b", 4, "battery second page")])
    const hits = await searchConversationDocumentChunks("user", "conversation", "battery")
    expect(hits[0].pageNumber).toBeNull()
    const context = serialize(hits).evidence_context
    expect(context.items).toHaveLength(2)
    expect(context.items[0]).toMatchObject({ chunkId: "a", pageNumber: null, text })
    expect(context.items[1]).toMatchObject({ chunkId: "b", pageNumber: 4 })
  })

  it("marks legacy/web snippets as limited evidence and does not invent provenance", () => {
    const context = serialize([{ source_id: "1", title: "Web", url: "https://example.test/paper", snippet: "Provided abstract" }]).evidence_context
    expect(context.items[0]).toMatchObject({ sourceId: "1", text: "Provided abstract", pageNumber: null, documentId: null, chunkId: null,
      documentRevision: null, section: null, textHash: null, offsetBasis: "retrieval_snippet", truncationReasons: ["only_retrieval_snippet_available"] })
  })

  it("keeps source spans intact in session context without substituting UI previews", () => {
    const formatted = formatResearchResultsForContext({ query: "battery", total: 1, status: "ok", results: [hit(text)] }, "- [8] Battery study")
    expect(formatted).toContain("TAIL_FINDING_SUPPORTED_BY_FULL_CHUNK")
    expect(formatted).toContain('"sourceId":"8"')
    expect(formatted).toContain('"textHash":"' + sha(text) + '"')
  })

  it("exposes the per-span cap even when total context has room", () => {
    const original = "A".repeat(15000)
    const context = serialize([hit(original), hit("other chunk", "9", "chunk-b")]).evidence_context
    expect(context.items[0].text.length).toBeLessThan(original.length)
    expect(context.items[0].truncationReasons).toContain("span_token_budget")
    expect(context.items[1].text).toBe("other chunk")
    expect(context.budget.usedTextTokens).toBeLessThanOrEqual(context.budget.maxTextTokens)
  })

  it("rejects a citation ID that would silently map to different chunks", () => {
    expect(() => serialize([hit("one", "1"), hit("two", "1", "chunk-b")])).toThrow(/source ID conflict/)
  })

  it("rejects offset/text mismatches instead of emitting an unverifiable source range", () => {
    const invalid = hit("one")
    invalid.evidence!.end = 100
    expect(() => serialize([invalid])).toThrow(/offsets do not match/)
  })

  it("keeps reordered reranker scores associated with the original full chunk", async () => {
    state.findMany.mockImplementation(async (args: { where: { id?: unknown } }) => args.where.id ? [] : [row("a", 1), row("b", 2, "battery second page")])
    state.rerank.mockResolvedValue({ model: "offline-model", revision: "1", scores: [{ index: 1, score: 9 }, { index: 0, score: 1 }] })
    const hits = await searchConversationDocumentChunks("user", "conversation", "battery")
    const selected = serialize(hits).evidence_context.items
    expect(selected[0]).toMatchObject({ sourceId: "1", chunkId: "b", pageNumber: 2, text: "battery second page", rerankScore: 9 })
    expect(selected[1]).toMatchObject({ sourceId: "2", chunkId: "a", pageNumber: 1, text, rerankScore: 1 })
  })

  it("rejects invalid budgets instead of treating zero/NaN as unlimited", () => {
    for (const budget of [0, -1, NaN, Infinity, 2.5, 10000000]) expect(() => serialize([hit(text)], budget)).toThrow(/Evidence.*budget/i)
  })
})
