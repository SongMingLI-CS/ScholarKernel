import { createHash, randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { MockLanguageModelV3, simulateReadableStream } from "ai/test"
import { describe, expect, it, vi } from "vitest"
import type { AcademicChunk } from "@/lib/document/academic-semantic-chunker"
import type { ModelEvidenceContext } from "@/lib/document/evidence-context"
import type { RetrievalCandidateTrace } from "@/lib/document/retrieval-depth"

const state = vi.hoisted(() => ({ userId: "", model: null as unknown as import("ai/test").MockLanguageModelV3 }))
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: async () => state.userId, conversationOwnerWhere: (userId: string) => ({ userId }) }))
vi.mock("@/lib/agent/llm-utils", async original => ({ ...await original<typeof import("@/lib/agent/llm-utils")>(), buildGenModelForCloudInference: () => state.model }))
const enabled = process.env.SCHOLAR_UPGRADE_TEST_DATABASE === "1"
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex")
const TAIL = "TAIL_FINDING_SUPPORTED_AFTER_PREVIEW_LIMIT"

/** CC0 authored engineering fixture; PDF structure follows the parser's existing test helper. */
function longTwoPagePdf(): Buffer {
  const stream = (page: number) => {
    const lines = [page === 1 ? "Introduction" : "Results", ...Array.from({ length: 28 }, (_, i) =>
      `${page === 1 ? "battery baseline protocol" : "battery catalyst durability"} sample ${i}: repeatable offline measured observations.`), page === 2 ? TAIL : "PAGE_ONE_END"]
    return lines.map((line, i) => `BT /F1 9 Tf 50 ${750 - i * 20} Td (${line}) Tj ET`).join("\n")
  }
  const a = stream(1), b = stream(2)
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(a)} >>\nstream\n${a}\nendstream`,
    `<< /Length ${Buffer.byteLength(b)} >>\nstream\n${b}\nendstream`,
  ]
  let pdf = "%PDF-1.7\n"
  const offsets = [0]
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n` })
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf)
}

describe.skipIf(!enabled)("R4 bounded evidence through PDF, PostgreSQL and real AgentExecutor", () => {
  it("forwards full source spans through two Mock model nodes and maps final citations back to indexed pages", async () => {
    const db = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid")
    expect(`${db.hostname}:${db.port}${db.pathname}`).toBe("127.0.0.1:55447/scholar_upgrade")
    const { prisma } = await import("@/lib/prisma")
    const { POST: parse } = await import("@/app/api/documents/parse/route")
    const { POST: save } = await import("@/app/api/conversations/[id]/documents/route")
    const { searchConversationDocumentChunks: search } = await import("@/lib/document/search-conversation-chunks")
    const { selectModelEvidenceContext } = await import("@/lib/document/evidence-context")
    const { runAgentOnServer } = await import("@/lib/agent-server-run")
    const id = `r4-evidence-${randomUUID()}`; state.userId = id
    await prisma.user.create({ data: { id } })
    const conversation = await prisma.conversation.create({ data: { userId: id, title: "R4 synthetic evidence test" } })
    const prompts: string[] = [], trace: RetrievalCandidateTrace[] = []
    let calls = 0, rerankFails = false
    try {
      for (const [name, value] of Object.entries({ LAYOUT_PARSER_URL: "", LAYOUT_PARSER_API_KEY: "",
        LOCAL_EMBEDDING_API_URL: "http://r4.invalid/embed", LOCAL_EMBEDDING_MODEL: "offline-r4-embed", LOCAL_EMBEDDING_REVISION: "1", LOCAL_EMBEDDING_DIMENSIONS: "2",
        LOCAL_RERANKER_API_URL: "http://r4.invalid/rerank", LOCAL_RERANKER_MODEL: "offline-r4-rerank", LOCAL_RERANKER_REVISION: "1",
        AGENT_TASK_BUDGET_POLICY: JSON.stringify({ currency: "CNY", maxCalls: 12, maxToolRounds: 4, maxInputTokens: 64000, maxOutputTokens: 2048,
          maxCostMicroCny: 0, externalToolsAllowed: false, models: [{ provider: "openai", model: "offline-r4-model", inputMicroCnyPerToken: 0, outputMicroCnyPerToken: 0 }] }),
      })) vi.stubEnv(name, value)
      vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input?: string[]; documents?: string[] }
        if (String(url) === "http://r4.invalid/embed") return Response.json({ model: "offline-r4-embed", revision: "1", dimensions: 2, embeddings: body.input!.map(() => [1, 0]) })
        if (String(url) === "http://r4.invalid/rerank") return rerankFails ? new Response("offline", { status: 503 }) : Response.json({ model: "offline-r4-rerank", revision: "1", results: body.documents!.map((text, index) => ({ index, score: text.includes("catalyst") ? 100 : 1 })) })
        throw new Error("R4 forbids paid models and all other network endpoints")
      }))
      const pdf = longTwoPagePdf()
      const form = new FormData(); form.append("file", new File([new Uint8Array(pdf)], "r4-authored-trace.pdf", { type: "application/pdf" }))
      const parsedResponse = await parse(new Request("http://localhost/api/documents/parse", { method: "POST", body: form }))
      expect(parsedResponse.status).toBe(200)
      const parsed = await parsedResponse.json() as { text: string; chunks: AcademicChunk[]; parser: string }
      expect(parsed.parser).toBe("local")
      expect(new Set(parsed.chunks.map(chunk => chunk.metadata.page))).toEqual(new Set([1, 2]))
      const response = await save(new Request("http://localhost", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "R4 authored battery PDF", content: parsed.text, chunks: parsed.chunks }) }), { params: Promise.resolve({ id: conversation.id }) })
      expect(response.status).toBe(201)
      const document = await response.json() as { id: string }
      const stored = await prisma.documentChunk.findMany({ where: { documentId: document.id } })
      const tailChunk = stored.find(chunk => chunk.content.includes(TAIL))!
      expect(tailChunk).toBeDefined(); expect(tailChunk.pageNumber).toBe(2)
      expect(tailChunk.content.indexOf(TAIL)).toBeGreaterThan(1400)
      expect(tailChunk.contentHash).toBe(hash(tailChunk.content))
      const retrieve = (query: string) => search(id, conversation.id, query, { retrievalCandidateK: 20, rerankCandidateK: 8, finalTopK: 4 }, undefined, value => trace.push(value))
      const hits = await retrieve("battery catalyst durability")
      expect(hits[0].chunkId).toBe(tailChunk.id)
      expect(hits[0].snippet).not.toContain(TAIL)
      expect(hits[0].evidence?.text).toContain(TAIL)
      // Bilingual/unknown-page secondary source traverses the same persisted index path.
      const bilingualText = "battery 电池 跨语言证据。 English protocol evidence."
      const secondary = await save(new Request("http://localhost", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "R4 bilingual unknown page", content: bilingualText }) }), { params: Promise.resolve({ id: conversation.id }) })
      expect(secondary.status).toBe(201)
      state.model = new MockLanguageModelV3({ modelId: "offline-r4-model", doStream: async options => {
        calls++; prompts.push(JSON.stringify(options.prompt))
        const text = calls === 1 ? "SIMULATED R4 ANALYSIS [1]." : "SIMULATED R4 FINAL ANSWER [1]."
        return { stream: simulateReadableStream({ chunks: [ { type: "stream-start", warnings: [] }, { type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: text }, { type: "text-end", id: "text" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 15, text: 15, reasoning: 0 } } }, ] }) }
      } })
      const result = await runAgentOnServer({ userId: id, conversationId: conversation.id, userInput: "Inspect the battery catalyst durability evidence and cite the supplied source pages.", localOnly: true,
        activeProvider: { providerId: "openai", model: "offline-r4-model" }, runtimeKeys: { openai: "offline-mock-key" }, retrieveLocalEvidence: retrieve,
        inference: { contextLimit: 60000, maxTokens: 1024, temperature: 0 }, resumeCheckpoint: { nodes: [
          { id: "collect", type: "research", provider: "cloud", status: "pending", input: { search_query: "battery catalyst durability" } },
          { id: "analysis", type: "reasoning", provider: "cloud", status: "pending" }, { id: "answer", type: "reasoning", provider: "cloud", status: "pending" },
        ] } })
      expect(result.status).toBe("done"); expect(calls).toBe(2)
      const contexts: ModelEvidenceContext[] = prompts.map(prompt => {
        const message = JSON.parse(prompt).find((entry: { role: string }) => entry.role === "user").content[0].text as string
        const subtasks = JSON.parse(message.split("已完成子任务结果（JSON）：\n")[1].split("\n\n你可以：")[0])
        return subtasks.find((task: { id: string }) => task.id === "collect").evidence_context
      })
      for (const context of contexts) {
        expect(context.items[0]).toMatchObject({ sourceId: "1", documentId: document.id, chunkId: tailChunk.id, pageNumber: 2, text: tailChunk.content,
          textHash: tailChunk.contentHash, documentRevision: 1, section: tailChunk.section, start: 0, end: tailChunk.content.length })
        expect(context.items.find(item => item.text.includes("跨语言证据"))?.pageNumber).toBeNull()
        expect(context.budget.usedTextTokens).toBeLessThanOrEqual(context.budget.maxTextTokens)
      }
      expect(contexts[0]).toEqual(contexts[1])
      expect(prompts[1]).toContain("SIMULATED R4 ANALYSIS")
      expect(result.final).toContain("SIMULATED R4 FINAL ANSWER"); expect(result.final).toContain("p.2")
      expect(result.sources[0]).toMatchObject({ source_id: "1", documentId: document.id, chunkId: tailChunk.id, pageNumber: 2 })
      const job = await prisma.agentJob.findFirstOrThrow({ where: { userId: id }, orderBy: { createdAt: "desc" } })
      const runConfig = job.runConfig as { taskBudget: { calls: Array<Record<string, unknown>>; toolRounds: string[]; heldMicroCny: number; spentMicroCny: number } }
      expect(job.status).toBe("done")
      expect(runConfig.taskBudget).toMatchObject({ heldMicroCny: 0, spentMicroCny: 0, toolRounds: [expect.any(String)] })
      expect(runConfig.taskBudget.calls).toHaveLength(2)
      expect(runConfig.taskBudget.calls).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "completed", inputTokens: 40, outputTokens: 15, provider: "openai", model: "offline-r4-model" }),
      ]))
      const usageRows = await prisma.tokenAuditLog.findMany({ where: { userId: id, jobId: job.id } })
      expect(usageRows.length).toBeGreaterThanOrEqual(2)
      const citationIds = [...result.final.matchAll(/\[(\d+)\]/g)].map(match => match[1])
      expect(citationIds.every(sourceId => result.sources.some(source => source.source_id === sourceId))).toBe(true)
      rerankFails = true
      const fallback = await retrieve("battery catalyst durability")
      const selectedFallback = selectModelEvidenceContext(fallback)
      const fallbackTail = selectedFallback.items.find(item => item.chunkId === tailChunk.id)!
      expect(fallbackTail.text).toBe(tailChunk.content); expect(fallbackTail.pageNumber).toBe(2)
      expect(trace.at(-1)?.rerankerUsed).toBe(false)
      const limited = selectModelEvidenceContext(result.sources, { maxEvidenceTokens: 1200 })
      expect(limited.items[0].discardedRanges.length).toBeGreaterThan(0)
      expect(limited.items[0].truncationReasons).toContain("context_token_budget")
      if (process.env.R4_EVIDENCE_E2E_RESULT) writeFileSync(process.env.R4_EVIDENCE_E2E_RESULT, JSON.stringify({ simulated: true, newPaidCalls: 0, quality: "Not Evaluated", pdfHash: hash(pdf), modelCalls: calls, trace, contexts, prompts, result, fallback, limited }, null, 2) + "\n", { flag: "wx" })
    } finally {
      vi.unstubAllGlobals(); vi.unstubAllEnvs(); await prisma.user.delete({ where: { id } }); await prisma.$disconnect()
    }
  }, 90000)
})
