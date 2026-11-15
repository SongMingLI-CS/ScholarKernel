import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

import { Bm25Index } from "@/lib/document/bm25"
import { configuredLocalEmbeddingProvider, cosineSimilarity } from "@/lib/document/embedding-gateway"
import { rerankPrefixPreservingTail } from "@/lib/document/rerank-evaluation"
import { rerankWithLocalService } from "@/lib/document/rerank-gateway"
import { fuseAcademicSearchHits } from "@/lib/tools/academic-search-strategy"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

type CorpusRow = { _id: string; title?: string; text: string }
type QueryRow = { _id: string; text: string }
type RankedId = { id: string; score: number }

const EMBEDDING_BATCH_SIZE = 32
const RECALL_TOP_K = 100
const RERANK_TOP_K = 28
const RRF_K = 60

function readJsonl<T>(path: string): Promise<T[]> {
  return readFile(path, "utf8").then((text) => text.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as T))
}

async function sha256File(path: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex")
  } catch {
    return null
  }
}

function readQrels(text: string): Map<string, Map<string, number>> {
  const qrels = new Map<string, Map<string, number>>()
  const [, ...lines] = text.trim().split(/\r?\n/u)
  for (const line of lines) {
    const [queryId, corpusId, score] = line.split("\t")
    if (!queryId || !corpusId) continue
    const docs = qrels.get(queryId) ?? new Map<string, number>()
    docs.set(corpusId, Number(score ?? 0))
    qrels.set(queryId, docs)
  }
  return qrels
}

function toHits(ranked: RankedId[], corpusById: Map<string, CorpusRow>): AcademicSearchHit[] {
  return ranked.map(({ id, score }, index) => {
    const row = corpusById.get(id)!
    return {
      source_id: String(index + 1),
      title: row.title || id,
      url: `scifact://corpus/${encodeURIComponent(id)}`,
      snippet: row.text,
      ...(score >= 0 ? { retrievalScore: score } : {}),
    }
  })
}

function calculateMetrics(rankings: Map<string, RankedId[]>, qrels: Map<string, Map<string, number>>) {
  const queryIds = [...qrels.keys()]
  const sums = { ndcg10: 0, recall10: 0, recall100: 0, mrr10: 0 }
  for (const queryId of queryIds) {
    const relevant = qrels.get(queryId)!
    const ranked = rankings.get(queryId) ?? []
    const relevanceAt = (docId: string) => relevant.get(docId) ?? 0
    const relevantCount = [...relevant.values()].filter((score) => score > 0).length
    const top10 = ranked.slice(0, 10)
    const dcg = top10.reduce((sum, row, index) => {
      const rel = relevanceAt(row.id)
      return sum + (Math.pow(2, rel) - 1) / Math.log2(index + 2)
    }, 0)
    const ideal = [...relevant.values()].filter((score) => score > 0).sort((a, b) => b - a).slice(0, 10)
      .reduce((sum, rel, index) => sum + (Math.pow(2, rel) - 1) / Math.log2(index + 2), 0)
    const hit10 = top10.filter((row) => relevanceAt(row.id) > 0).length
    const hit100 = ranked.slice(0, 100).filter((row) => relevanceAt(row.id) > 0).length
    const firstRelevant = top10.findIndex((row) => relevanceAt(row.id) > 0)
    sums.ndcg10 += ideal > 0 ? dcg / ideal : 0
    sums.recall10 += relevantCount ? hit10 / relevantCount : 0
    sums.recall100 += relevantCount ? hit100 / relevantCount : 0
    sums.mrr10 += firstRelevant >= 0 ? 1 / (firstRelevant + 1) : 0
  }
  const denominator = Math.max(queryIds.length, 1)
  return Object.fromEntries(Object.entries(sums).map(([key, value]) => [key, Number((value / denominator).toFixed(6))]))
}

async function main() {
  const [datasetInput, outputInput] = process.argv.slice(2)
  if (!datasetInput || !outputInput) {
    console.error("Usage: npm run eval:scifact -- <BEIR scifact directory> <output.json>")
    process.exitCode = 2
    return
  }
  const datasetDir = resolve(datasetInput)
  const [corpus, queries, qrelsText] = await Promise.all([
    readJsonl<CorpusRow>(join(datasetDir, "corpus.jsonl")),
    readJsonl<QueryRow>(join(datasetDir, "queries.jsonl")),
    readFile(join(datasetDir, "qrels", "test.tsv"), "utf8"),
  ])
  const qrels = readQrels(qrelsText)
  const evaluationQueries = queries.filter((query) => qrels.has(query._id))
  const corpusById = new Map(corpus.map((row) => [row._id, row]))
  const chunks = corpus.map((row, index) => ({
    text: `${row.title ?? ""}\n${row.text}`,
    metadata: { section: "Corpus", index },
  }))
  const bm25Index = new Bm25Index(chunks)

  const bm25Rankings = new Map<string, RankedId[]>()
  for (const query of evaluationQueries) {
    bm25Rankings.set(query._id, bm25Index.search(query.text, RECALL_TOP_K).map(({ chunk, score }) => ({
      id: corpus[chunk.metadata.index]!._id,
      score,
    })))
  }

  const provider = configuredLocalEmbeddingProvider()
  if (!provider) throw new Error("LOCAL_EMBEDDING_API_URL and LOCAL_EMBEDDING_REVISION are required for SciFact evaluation")
  const corpusVectors: number[][] = []
  for (let offset = 0; offset < chunks.length; offset += EMBEDDING_BATCH_SIZE) {
    const result = await provider.embedBatch(chunks.slice(offset, offset + EMBEDDING_BATCH_SIZE).map((chunk) => chunk.text), "passage")
    corpusVectors.push(...result.vectors)
    if ((offset / EMBEDDING_BATCH_SIZE) % 20 === 0) console.log(`Embedded ${Math.min(offset + EMBEDDING_BATCH_SIZE, chunks.length)}/${chunks.length} corpus passages`)
  }
  const queryOutput = await provider.embedBatch(evaluationQueries.map((query) => query.text), "query")
  const denseRankings = new Map<string, RankedId[]>()
  const rrfRankings = new Map<string, RankedId[]>()
  const crossEncoderRankings = new Map<string, RankedId[]>()

  for (let queryIndex = 0; queryIndex < evaluationQueries.length; queryIndex += 1) {
    const query = evaluationQueries[queryIndex]!
    const queryVector = queryOutput.vectors[queryIndex]!
    const dense = corpus.map((row, corpusIndex) => ({
      id: row._id,
      score: cosineSimilarity(queryVector, corpusVectors[corpusIndex]!),
    })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, RECALL_TOP_K)
    denseRankings.set(query._id, dense)

    const lexicalHits = toHits(bm25Rankings.get(query._id) ?? [], corpusById)
    const denseHits = toHits(dense, corpusById)
    const fusedHits = fuseAcademicSearchHits([lexicalHits, denseHits], RECALL_TOP_K, RRF_K)
    const fused = fusedHits.map((hit) => ({ id: hit.url.slice("scifact://corpus/".length), score: hit.rrfScore ?? 0 }))
    rrfRankings.set(query._id, fused)

    const reranked = await rerankWithLocalService(
      query.text,
      fusedHits.slice(0, RERANK_TOP_K).map((hit) => `${hit.title}\n${hit.snippet ?? ""}`)
    )
    if (!reranked) throw new Error("LOCAL_RERANK_API_URL and LOCAL_RERANK_REVISION are required for SciFact CrossEncoder evaluation")
    const rerankedPrefix = [...reranked.scores]
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((score) => fused[score.index]?.id)
      .filter((id): id is string => Boolean(id))
    const crossEncoder = rerankPrefixPreservingTail(fused, rerankedPrefix)
    crossEncoderRankings.set(query._id, crossEncoder)
    if ((queryIndex + 1) % 25 === 0) console.log(`Reranked ${queryIndex + 1}/${evaluationQueries.length} queries`)
  }

  const archiveHash = await sha256File(join(datasetDir, "..", "scifact.zip"))
  const report = {
    benchmark: "BEIR SciFact test",
    createdAt: new Date().toISOString(),
    corpusDocuments: corpus.length,
    sourceQueries: queries.length,
    evaluatedQueries: evaluationQueries.length,
    qrelsQueries: qrels.size,
    datasetArchiveSha256: archiveHash,
    retrieval: {
      bm25: { model: "ScholarKernel Bm25Index char-bigram v1", ...calculateMetrics(bm25Rankings, qrels) },
      dense: { model: `${provider.model}@${provider.revision}`, ...calculateMetrics(denseRankings, qrels) },
      rrf: { k: RRF_K, candidatePool: RECALL_TOP_K, ...calculateMetrics(rrfRankings, qrels) },
      rrfCrossEncoder: {
        candidatePool: RERANK_TOP_K,
        model: `${process.env.LOCAL_RERANK_MODEL || "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"}@${process.env.LOCAL_RERANK_REVISION}`,
        ...calculateMetrics(crossEncoderRankings, qrels),
      },
    },
    limitations: [
      "One English scientific fact-checking test set; results do not establish performance for other disciplines, languages, or a production corpus.",
      "RRF k=60 and retrieval depth were fixed before evaluation; no parameter search was performed on this test set.",
      "CrossEncoder reranked only the top 28 RRF candidates; it cannot recover documents absent from that candidate pool.",
    ],
  }
  const outputPath = resolve(outputInput)
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  console.log(JSON.stringify(report, null, 2))
  console.log(`Saved ${outputPath}`)
}

main().catch((error: unknown) => {
  console.error(`SCIFACT_EVALUATION_FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
