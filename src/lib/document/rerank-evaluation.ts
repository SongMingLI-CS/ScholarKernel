export type EvaluationRankedItem = { id: string; score: number }

/** Reorder the scored prefix while preserving the original tail and candidate pool. */
export function rerankPrefixPreservingTail<T extends EvaluationRankedItem>(
  base: T[],
  rerankedPrefixIds: string[]
): T[] {
  const uniqueBase: T[] = []
  const byId = new Map<string, T>()
  for (const item of base) {
    if (byId.has(item.id)) continue
    byId.set(item.id, item)
    uniqueBase.push(item)
  }

  const seen = new Set<string>()
  const prefix: T[] = []
  for (const id of rerankedPrefixIds) {
    const item = byId.get(id)
    if (!item || seen.has(id)) continue
    seen.add(id)
    prefix.push(item)
  }

  return [...prefix, ...uniqueBase.filter((item) => !seen.has(item.id))]
}
