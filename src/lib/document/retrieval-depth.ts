export type RetrievalDepth = { retrievalCandidateK: number; rerankCandidateK: number; finalTopK: number }
export type RetrievalOptions = Partial<RetrievalDepth>
export type RetrievalCandidateTrace = RetrievalDepth & { bm25Ids: string[]; denseIds: string[]; fusedIds: string[]; finalIds: string[]; rerankedIds: string[]; rerankerUsed: boolean }

/** Candidate limits are per retriever, then per reranker; finalTopK only trims output. */
export function normalizeRetrievalDepth(input: number | RetrievalOptions = 8): RetrievalDepth {
  const options = typeof input === "number" ? { finalTopK: Number.isFinite(input) ? Math.max(1, Math.min(20, Math.floor(input))) : NaN } : input
  const result = { retrievalCandidateK: options.retrievalCandidateK ?? 28, rerankCandidateK: options.rerankCandidateK ?? 28, finalTopK: options.finalTopK ?? 8 }
  for (const [key, value] of Object.entries(result)) {
    if (!Number.isInteger(value) || value < 1 || value > (key === "finalTopK" ? 20 : 100)) throw new Error(`Invalid retrieval depth: ${key}`)
  }
  if (result.finalTopK > result.rerankCandidateK || result.rerankCandidateK > result.retrievalCandidateK) throw new Error("Require finalTopK <= rerankCandidateK <= retrievalCandidateK")
  return result
}
