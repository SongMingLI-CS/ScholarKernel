export type RecoveryCandidate = { id: string; due: Date }
export type RecoveryCursor = Pick<RecoveryCandidate, "id" | "due">

type RecoveryReader<T> = (after?: RecoveryCursor, limit?: number) => Promise<T[]>

/** Keep a small urgent sample while advancing past a persistently blocked front page. */
export async function recoveryPage<T extends RecoveryCandidate>(
  cursor: RecoveryCursor | undefined, read: RecoveryReader<T>, limit: number,
) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("InvalidRecoveryWindow")
  const page = await read(cursor, limit)
  const urgent = cursor ? await read(undefined, 5) : []
  const tasks = [...new Map([...page, ...urgent].map(job => [job.id, job])).values()]
  const last = page.at(-1)
  const next = page.length === limit && last ? { id: last.id, due: last.due } : undefined
  return { tasks, next }
}

/** Keyset traversal advances after every visited row, including deferred mutations. */
export async function scanRecovery<T extends RecoveryCandidate>(
  cursor: RecoveryCursor | undefined, read: RecoveryReader<T>,
  apply: (row: T) => Promise<unknown>, limit = 100, parallel = 4,
) {
  if (!Number.isSafeInteger(parallel) || parallel < 1) {
    throw new RangeError("InvalidRecoveryWindow")
  }
  const start = performance.now()
  const { tasks, next } = await recoveryPage(cursor, read, limit)
  let deferred = 0
  for (let pos = 0; pos < tasks.length; pos += parallel) {
    const settled = await Promise.allSettled(tasks.slice(pos, pos + parallel).map(async job => apply(job)))
    deferred += settled.filter(row => row.status === "rejected" || row.value === false).length
  }
  return { next, visited: tasks.length, deferred, seconds: (performance.now() - start) / 1000 }
}
