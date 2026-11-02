/** Real lexical component benchmark. Never imports/calls a model or HTTP provider. */
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  lexicalRerankScores,
  type BM25Parameters,
} from "../../src/lib/document/rerank-gateway"
import { fuseAcademicSearchHits } from "../../src/lib/tools/academic-search-strategy"

export type CorpusDocument = { _id: string; title: string; text: string }

export function validateCorpus(corpus: CorpusDocument[]): void {
  const seen = new Set<string>()
  for (const doc of corpus) {
    if (!doc._id || typeof doc.title !== "string" || typeof doc.text !== "string") throw new Error("invalid corpus document")
    if (seen.has(doc._id)) throw new Error("duplicate corpus ID")
    seen.add(doc._id)
  }
}

export function retrieveLexical(corpus: CorpusDocument[], query: string, candidateK: number, bm25: BM25Parameters) {
  if (![8, 20, 50, 100].includes(candidateK)) throw new Error("invalid candidate depth")
  const start = performance.now()
  validateCorpus(corpus)
  // Title + full abstract is the declared BEIR document unit; no synthetic text or saved ranking reuse.
  const scores = lexicalRerankScores(query, corpus.map(doc => `${doc.title}\n${doc.text}`), bm25)
    .filter(row => row.score > 0)
    .sort((left, right) => right.score - left.score || corpus[left.index]!._id.localeCompare(corpus[right.index]!._id, "en"))
    .slice(0, candidateK)
  const hits = scores.map(row => {
    const doc = corpus[row.index]!
    return { source_id: "", title: doc.title, snippet: doc.text, source: "BEIR SciFact", chunkId: doc._id,
      url: `https://r4.invalid/scifact/${encodeURIComponent(doc._id)}`, retrievalScore: row.score }
  })
  // Exactly the production one-channel RRF fallback ordering; no cross-encoder quality claim.
  const fused = fuseAcademicSearchHits([hits, []], candidateK)
  return {
    candidateIds: hits.map(hit => hit.chunkId), scores: scores.map(row => row.score),
    fusedIds: fused.map(hit => hit.chunkId!), finalIds: fused.slice(0, 8).map(hit => hit.chunkId!),
    latency_ms: performance.now() - start, rerankerInputCount: 0,
    availableRerankerPoolCount: fused.length, fallbackReason: "reranker-disabled-lexical-only",
  }
}

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as T)
}

function main() {
  const [dataDir, freezeFile, outputFile] = process.argv.slice(2)
  if (!dataDir || !freezeFile || !outputFile) throw new Error("usage: tsx r4_retrieval.ts DATA_DIR FREEZE_JSON OUTPUT_JSONL")
  const freeze = JSON.parse(readFileSync(freezeFile, "utf8"))
  for (const [name, relative] of Object.entries({ corpus: "corpus.jsonl", queries: "queries.jsonl", qrels: "qrels/test.tsv" })) {
    const hash = createHash("sha256").update(readFileSync(path.join(dataDir, relative))).digest("hex")
    if (freeze.data_sha256[name] !== hash) throw new Error(`frozen data hash mismatch: ${name}`)
  }
  const corpus = readJsonl<CorpusDocument>(path.join(dataDir, "corpus.jsonl"))
  const queries = new Map(readJsonl<{ _id: string; text: string }>(path.join(dataDir, "queries.jsonl")).map(row => [row._id, row.text]))
  const rows = []
  if (freeze.config.warmup_queries === 1) retrieveLexical(corpus, queries.get(freeze.query_ids[0])!, 8, freeze.config.bm25)
  for (const [index, queryId] of (freeze.query_ids as string[]).entries()) {
    const query = queries.get(queryId)
    if (query === undefined) throw new Error("frozen query missing")
    const depths: number[] = freeze.config.candidate_depths
    // Rotate depth order to reduce systematic first/last-depth timing bias; no shuffling or seed selection.
    for (let offset = 0; offset < depths.length; offset++) {
      const depth = depths[(index + offset) % depths.length]!
      rows.push({ query_id: queryId, candidateK: depth, ...retrieveLexical(corpus, query, depth, freeze.config.bm25) })
    }
    if ((index + 1) % 50 === 0) process.stderr.write(`retrieved ${index + 1}/${freeze.query_ids.length} queries at four depths\n`)
  }
  writeFileSync(outputFile, rows.map(row => JSON.stringify(row)).join("\n") + "\n", { encoding: "utf8", flag: "wx" })
  process.stdout.write(JSON.stringify({ observations: rows.length, node: process.version, platform: process.platform, arch: process.arch }) + "\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
