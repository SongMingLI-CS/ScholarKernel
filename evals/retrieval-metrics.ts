import { lexicalRerankScores, rerankAcademicHits } from "@/lib/document/rerank-gateway"
import { localEmbedding, reciprocalRankFusion } from "@/lib/retrieval/hybrid-search"
import { projectEvidence } from "@/lib/retrieval/project-context"
import { topics, negatives } from "./retrieval-fixtures"

type Language = keyof typeof topics
const thresholds = { recallAt5: 0.9, ndcgAt5: 0.8, mrr: 0.8 }
type Metrics = typeof thresholds

export function rankMetrics(result: string[], gold: [string, string]): Metrics {
  if (new Set(result).size !== result.length || gold[0] === gold[1]) throw new Error("Duplicate evaluation ID")
  const grades = result.slice(0, 5).map(id => id === gold[0] ? 2 : id === gold[1] ? 1 : 0)
  const dcg = grades.reduce<number>((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0)
  const first = grades.findIndex(g => g > 0)
  return { recallAt5: grades.filter(Boolean).length / 2, ndcgAt5: dcg / (3 + 1 / Math.log2(3)), mrr: first < 0 ? 0 : 1 / (first + 1) }
}

export function summarizeGroup(language: Language, scores: Metrics[]) {
  if (!scores.length) throw new Error("Empty retrieval group")
  const mean = (key: keyof Metrics) => scores.reduce((sum, score) => sum + score[key], 0) / scores.length
  const metrics = { recallAt5: mean("recallAt5"), ndcgAt5: mean("ndcgAt5"), mrr: mean("mrr") }
  const missed = scores.filter(s => !s.recallAt5).length
  const passed = scores.length >= 8 && !missed && metrics.recallAt5 >= thresholds.recallAt5 &&
    metrics.ndcgAt5 >= thresholds.ndcgAt5 && metrics.mrr >= thresholds.mrr
  return { language, queries: scores.length, ...metrics, missed, passed }
}

export async function evaluateRetrieval() {
  const languages = ["zh", "en"] as const
  const passages = languages.flatMap(language => topics[language].flatMap(([, primary, secondary], i) => [
    { id: language + i + "a", text: primary }, { id: language + i + "b", text: secondary },
  ]))
  const corpus = [...passages, ...negatives.map((text, i) => ({ id: "neg" + i, text }))]
    .sort((a, b) => a.text < b.text ? -1 : a.text > b.text ? 1 : 0)
    .map(p => ({ ...p, vector: localEmbedding(p.text) }))
  const byId = new Map(corpus.map(p => [p.id, p]))
  const groups = []
  for (const language of languages) {
    const scores: Metrics[] = []
    for (const [i, [query]] of topics[language].entries()) {
      const vector = localEmbedding(query)
      const dense = corpus.map(p => ({ id: p.id, score: p.vector.reduce((s, v, j) => s + v * vector[j], 0) }))
        .sort((a, b) => b.score - a.score).slice(0, 40).map(p => p.id)
      // An in-memory lexical proxy, not PostgreSQL ts_rank_cd. The SQL path has separate integration tests.
      const lexical = lexicalRerankScores(query, corpus.map(p => p.text)).filter(r => r.score > 0)
        .sort((a, b) => b.score - a.score).slice(0, 40).map(r => corpus[r.index].id)
      const candidates = reciprocalRankFusion([dense, lexical]).map(id => ({
        title: "Fixture", source_id: id, snippet: byId.get(id)!.text, url: id,
      }))
      const ranked = await rerankAcademicHits(query, candidates, { finalTopK: 8, recallLimit: 40, projectProvider: "lexical" })
      const result = projectEvidence(ranked.hits).sources.map(hit => hit.url)
      scores.push(rankMetrics(result, [language + i + "a", language + i + "b"]))
    }
    groups.push(summarizeGroup(language, scores))
  }
  return { suite: "Bilingual retrieval regression", offline: true, corpus: corpus.length, thresholds,
    groups, passed: groups.every(group => group.passed) }
}
