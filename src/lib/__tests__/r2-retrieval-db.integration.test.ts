import { randomUUID, createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { RetrievalCandidateTrace } from "@/lib/document/retrieval-depth"

const enabled = process.env.SCHOLAR_UPGRADE_TEST_DATABASE === "1"
function percentile(values: number[], p: number) { return [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] }

describe.skipIf(!enabled)("R2 real database / simulated model candidate experiment", () => {
  it("measures 8/20/50/100 before final eight and preserves evidence identities", async () => {
    const url = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/invalid")
    expect(`${url.hostname}:${url.port}${url.pathname}`).toBe("127.0.0.1:55446/scholar_upgrade")
    const { prisma } = await import("@/lib/prisma")
    const { searchConversationDocumentChunks } = await import("@/lib/document/search-conversation-chunks")
    const userId = `r2-${randomUUID()}`
    await prisma.user.create({ data: { id: userId } })
    const conversation = await prisma.conversation.create({ data: { userId, title: "R2 synthetic development fixture" } })
    const reports = []
    const records: Array<Record<string, unknown>> = []
    let providerCalls = 0
    try {
      const document = await prisma.document.create({ data: { conversationId: conversation.id, title: "R2 synthetic Study", content: "" } })
      const rows = Array.from({ length: 100 }, (_, index) => ({ id: `${userId}-${String(index).padStart(3, "0")}`, documentId: document.id, chunkIndex: index, section: "Results", pageNumber: index === 49 ? 7 : null,
        content: `battery 电池 evidence protocol marker-${index}`, contentHash: createHash("sha256").update(String(index)).digest("hex"), parserVersion: "r2-synthetic", embedding: [1, 0], embeddingModel: "r2-synthetic-bi", embeddingRevision: "r2" }))
      await prisma.documentChunk.createMany({ data: rows })
      for (const [name, value] of Object.entries({ LOCAL_EMBEDDING_API_URL: "http://r2.invalid/embed", LOCAL_EMBEDDING_MODEL: "r2-synthetic-bi", LOCAL_EMBEDDING_REVISION: "r2", LOCAL_EMBEDDING_DIMENSIONS: "2", LOCAL_RERANKER_API_URL: "http://r2.invalid/rerank", LOCAL_RERANKER_MODEL: "r2-synthetic-cross", LOCAL_RERANKER_REVISION: "r2" })) vi.stubEnv(name, value)
      vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
        providerCalls++
        const body = JSON.parse(String(init?.body)) as { input?: string[]; documents?: string[] }
        if (String(input) === "http://r2.invalid/embed") return Response.json({ model: "r2-synthetic-bi", revision: "r2", dimensions: 2, embeddings: body.input!.map(() => [1, 0]) })
        if (String(input) === "http://r2.invalid/rerank") return Response.json({ model: "r2-synthetic-cross", revision: "r2", results: body.documents!.map((text, index) => ({ index, score: text.includes("marker-49") ? 100 : -index })) })
        throw new Error("External network is forbidden in this experiment")
      }))
      for (const k of [8, 20, 50, 100]) {
        const elapsed: number[] = [], candidateRecalls: number[] = [], finalRecalls: number[] = [], reciprocalRanks: number[] = [], ndcgs: number[] = [], memory: number[] = []
        const stageTimes: Record<string, number[]> = {}
        const zeroPositiveQueries = new Set<number>()
        let example: RetrievalCandidateTrace | undefined
        // One warm-up is excluded. Five measured repetitions of ten bilingual queries.
        for (let repeat = -1; repeat < 5; repeat++) {
          for (let q = 0; q < 10; q++) {
            let trace: RetrievalCandidateTrace | undefined
            const stages: Record<string, number> = {}
            const started = performance.now(), rss = process.memoryUsage().rss
            const hits = await searchConversationDocumentChunks(userId, conversation.id, `battery 电池 protocol query-${q}`, { retrievalCandidateK: k, rerankCandidateK: k, finalTopK: 8 }, (stage, ms) => { stages[stage] = ms }, value => { trace = value })
            expect(hits).toHaveLength(8)
            expect(trace?.bm25Ids).toHaveLength(k)
            expect(trace?.denseIds).toHaveLength(k)
            expect(trace?.fusedIds).toHaveLength(k)
            const rank = hits.findIndex(hit => hit.chunkId === rows[49].id) + 1
            if (rank) expect(hits[rank - 1]).toMatchObject({ documentId: document.id, pageNumber: 7, source_id: String(rank) })
            if (repeat >= 0) {
              elapsed.push(performance.now() - started); memory.push(Math.max(0, process.memoryUsage().rss - rss))
              candidateRecalls.push(Number(trace!.fusedIds.includes(rows[49].id))); finalRecalls.push(Number(rank > 0)); reciprocalRanks.push(rank ? 1 / rank : 0); ndcgs.push(rank ? 1 / Math.log2(rank + 1) : 0)
              if (!trace!.fusedIds.includes(rows[49].id)) zeroPositiveQueries.add(q)
              for (const [stage, ms] of Object.entries(stages)) (stageTimes[stage] ??= []).push(ms)
              records.push({ query_id: `synthetic-${q}`, repeat, candidateK: k, qrels: { [rows[49].id]: 1 }, trace, latency_ms: performance.now() - started, stage_latencies_ms: stages })
              example = trace
            }
          }
        }
        const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length
        reports.push({ candidateK: k, finalTopK: 8, uniqueQueries: 10, measuredQueries: 10, measuredObservations: elapsed.length, candidateRecall: mean(candidateRecalls), finalRecallAt8: mean(finalRecalls), mrrAt8: mean(reciprocalRanks), ndcgAt8: mean(ndcgs), zeroPositiveQueries: zeroPositiveQueries.size, zeroPositiveObservations: candidateRecalls.filter(x => !x).length, p50Ms: percentile(elapsed, .5), p95Ms: percentile(elapsed, .95), maximumObservedRssDeltaBytes: Math.max(...memory), rerankerInputsPerQuery: k, measuredPairScores: k * elapsed.length, stages: Object.fromEntries(Object.entries(stageTimes).map(([stage, values]) => [stage, { p50Ms: percentile(values, .5), p95Ms: percentile(values, .95) }])), exampleTrace: example })
      }
      expect(reports.map(x => x.candidateRecall)).toEqual([0, 0, 1, 1])
      const output = process.env.R2_RETRIEVAL_RESULT
      if (output) {
        mkdirSync(dirname(output), { recursive: true })
        writeFileSync(output, JSON.stringify({ split: "dev", data_kind: "synthetic", records, fixture: "R2-synthetic-not-a-real-retrieval-benchmark", database: "isolated PostgreSQL", simulatedModels: true, realExternalRequests: 0, mockProviderCalls: providerCalls, goldChunkIndex: 49, queryCount: 10, repeatCount: 5, warmupExcluded: true, node: process.version, reports }, null, 2) + "\n")
      }
    } finally {
      vi.unstubAllGlobals(); vi.unstubAllEnvs()
      await prisma.user.delete({ where: { id: userId } })
      await prisma.$disconnect()
    }
  }, 120_000)
})
