import { createHash, randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { MockLanguageModelV3, simulateReadableStream } from "ai/test"
import { describe, expect, it, vi } from "vitest"
import type { AcademicChunk } from "@/lib/document/academic-semantic-chunker"
import type { RetrievalCandidateTrace } from "@/lib/document/retrieval-depth"

const state = vi.hoisted(() => ({ userId: "", model: null as unknown as import("ai/test").MockLanguageModelV3 }))
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: async () => state.userId, conversationOwnerWhere: (userId: string) => ({ userId }) }))
// Replace the model boundary, retaining the real SDK stream and production executor.
vi.mock("@/lib/agent/llm-utils", async (original) => ({
  ...await original<typeof import("@/lib/agent/llm-utils")>(),
  buildGenModelForCloudInference: () => state.model,
}))
const enabled = process.env.SCHOLAR_UPGRADE_TEST_DATABASE === "1"
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex")

describe.skipIf(!enabled)("R3 PDF to citation trace (real DB, simulated models)", () => {
  it("preserves source/page identity through parsing, retrieval, fallback and Agent messages", async () => {
    const dbUrl = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid")
    expect(`${dbUrl.hostname}:${dbUrl.port}${dbUrl.pathname}`).toBe("127.0.0.1:55446/scholar_upgrade")
    const { prisma } = await import("@/lib/prisma")
    const { POST: parse } = await import("@/app/api/documents/parse/route")
    const { POST: save } = await import("@/app/api/conversations/[id]/documents/route")
    const { searchConversationDocumentChunks: search } = await import("@/lib/document/search-conversation-chunks")
    const { buildDocumentChunkRows } = await import("@/lib/document/document-chunk-index")
    const { AgentExecutor } = await import("@/lib/agent-executor")
    const pdf = readFileSync("research/fixtures/r3-traceability.pdf")
    const metadata = JSON.parse(readFileSync("research/fixtures/r3-traceability.json", "utf8"))
    expect(hash(pdf)).toBe(metadata.sha256)
    const id = `r3-${randomUUID()}`; state.userId = id
    await prisma.user.create({ data: { id } })
    const conversation = await prisma.conversation.create({ data: { userId: id, title: "R3 plumbing fixture" } })
    let rerankUnavailable = false, modelCalls = 0
    const retrievalTraces: RetrievalCandidateTrace[] = [], prompts: string[] = [], patches: unknown[] = []
    try {
      for (const [name, value] of Object.entries({ LAYOUT_PARSER_URL: "", LAYOUT_PARSER_API_KEY: "", RAG_BM25_K1: "1.2", RAG_BM25_B: "0.75",
        LOCAL_EMBEDDING_API_URL: "http://r3.invalid/embed", LOCAL_EMBEDDING_MODEL: "r3-mock-embedding", LOCAL_EMBEDDING_REVISION: "1", LOCAL_EMBEDDING_DIMENSIONS: "2",
        LOCAL_RERANKER_API_URL: "http://r3.invalid/rerank", LOCAL_RERANKER_MODEL: "r3-mock-cross", LOCAL_RERANKER_REVISION: "1" })) vi.stubEnv(name, value)
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input?: string[]; documents?: string[] }
        if (String(input) === "http://r3.invalid/embed") return Response.json({ model: "r3-mock-embedding", revision: "1", dimensions: 2,
          embeddings: body.input!.map(text => /battery/i.test(text) ? [1, 0] : [0, 1]) })
        if (String(input) === "http://r3.invalid/rerank") return rerankUnavailable ? new Response("offline", { status: 503 }) : Response.json({ model: "r3-mock-cross", revision: "1",
          results: body.documents!.map((text, index) => ({ index, score: /battery catalyst/i.test(text) ? 100 : 0 })) })
        throw new Error("R3 forbids all other model and external network endpoints")
      }))
      async function parseUpload() {
        const form = new FormData(); form.append("file", new File([new Uint8Array(pdf)], metadata.file, { type: "application/pdf" }))
        const response = await parse(new Request("http://localhost/api/documents/parse", { method: "POST", body: form }))
        expect(response.status).toBe(200)
        return response.json() as Promise<{ text: string; chunks: AcademicChunk[]; parser: string; format: string }>
      }
      const parsed = await parseUpload(), repeated = await parseUpload()
      expect(parsed).toEqual(repeated); expect(parsed.parser).toBe("local"); expect(parsed.format).toBe("pdf")
      expect(new Set(parsed.chunks.map(c => c.metadata.page))).toEqual(new Set([1, 2]))
      const response = await save(new Request("http://localhost", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: metadata.file, content: parsed.text, chunks: parsed.chunks }) }), { params: Promise.resolve({ id: conversation.id }) })
      expect(response.status).toBe(201)
      const document = await response.json() as { id: string }
      const first = buildDocumentChunkRows(document.id, parsed.text, parsed.chunks)
      expect(first).toEqual(buildDocumentChunkRows(document.id, repeated.text, repeated.chunks))
      const stored = await prisma.documentChunk.findMany({ where: { documentId: document.id }, orderBy: { chunkIndex: "asc" } })
      expect(stored.map(c => c.id)).toEqual(first.map(c => c.id))
      const depth = { retrievalCandidateK: 20, rerankCandidateK: 2, finalTopK: 1 }
      const retrieve = (query: string) => search(id, conversation.id, query, depth, undefined, trace => retrievalTraces.push(trace))
      const hits = await retrieve("battery catalyst durability")
      expect(hits).toHaveLength(1); expect(hits[0]).toMatchObject({ documentId: document.id, pageNumber: 2 })
      expect(retrievalTraces[0]).toMatchObject({ rerankerUsed: true, ...depth })
      expect(retrievalTraces[0].fusedIds).toHaveLength(2)
      expect(await retrieve("battery catalyst durability")).toEqual(hits)
      const evidenceHash = hash(JSON.stringify(hits))
      state.model = new MockLanguageModelV3({ modelId: "r3-offline-mock", doStream: async options => {
        prompts.push(JSON.stringify(options.prompt)); modelCalls++
        const text = modelCalls === 1 ? "SIMULATED ANALYSIS: battery catalyst durability is on page two [1]." : "SIMULATED ANSWER: battery catalyst durability marker is on page two [1]."
        return { stream: simulateReadableStream({ chunks: [
          { type: "stream-start", warnings: [] }, { type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: text }, { type: "text-end", id: "text" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 15, text: 15, reasoning: 0 } } },
        ] }) }
      } })
      // Frozen workflow bypasses model planning. Production collection/reasoning execute normally.
      const executor = new AgentExecutor({ userId: id, conversationId: conversation.id, localOnly: true,
        activeProvider: { providerId: "openai", model: "r3-offline-mock" }, runtimeKeys: {},
        retrieveLocalEvidence: retrieve, inference: { temperature: 0, maxTokens: 1024, contextLimit: 16000 },
        resumeCheckpoint: { nodes: [
          { id: "collect", type: "research", provider: "cloud", status: "pending", input: { search_query: "battery catalyst durability", academicOnly: true } },
          { id: "analysis", type: "reasoning", provider: "cloud", status: "pending" },
          { id: "answer", type: "reasoning", provider: "cloud", status: "pending" },
        ] },
      }, { onNodePatch: (nodeId, patch) => patches.push({ nodeId, ...patch }) })
      const result = await executor.run("Inspect the supplied battery catalyst durability document and cite page evidence.")
      expect(result.status).toBe("done"); expect(modelCalls).toBe(2)
      const firstPrompt = JSON.parse(prompts[0])[1].content[0].text as string
      const collected = JSON.parse(firstPrompt.split("已完成子任务结果（JSON）：\n")[1].split("\n\n你可以：")[0])
      expect(collected[0].references[0].snippet_preview).toBe(hits[0].snippet!)
      expect(prompts[1]).toContain("SIMULATED ANALYSIS")
      expect(result.final).toContain("SIMULATED ANSWER"); expect(result.final).toContain("[1]"); expect(result.final).toContain("p.2")
      expect(result.sources[0]).toMatchObject({ documentId: document.id, chunkId: hits[0].chunkId, pageNumber: 2, source_id: "1" })
      const tokens = [...result.final.matchAll(/\[(\d+)\]/g)].map(m => m[1])
      expect(tokens.every(token => result.sources.some(source => source.source_id === token))).toBe(true)
      rerankUnavailable = true
      const fallback = await retrieve("battery catalyst durability")
      expect(retrievalTraces.at(-1)?.rerankerUsed).toBe(false)
      expect(fallback[0]).toMatchObject({ chunkId: hits[0].chunkId, pageNumber: 2 })
      const output = process.env.R3_E2E_RESULT
      if (output) writeFileSync(output, JSON.stringify({ simulated: true, quality: "Not Evaluated", newPaidCalls: 0, modelCalls, metadata, documentId: document.id,
        chunkIds: first.map(c => c.id), evidenceHash, hits, retrievalTraces, prompts, patches, result, fallback,
        planner: "frozen workflow; not a model-planning evaluation", nodes: ["collect", "analysis", "answer"] }, null, 2) + "\n", { flag: "wx" })
    } finally {
      vi.unstubAllGlobals(); vi.unstubAllEnvs()
      await prisma.user.delete({ where: { id } }); await prisma.$disconnect()
    }
  }, 90_000)
})
