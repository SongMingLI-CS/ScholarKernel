import { it, expect, vi } from "vitest"
import { scanRecovery, type RecoveryCursor } from "../recovery-scan"

it("visits the 101st job behind a persistently failed first page and checks urgent inserts", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ id: String(i + 1).padStart(3, "0"), due: new Date(0) }))
  const read = async (after?: RecoveryCursor, limit?: number) => rows.filter(r => !after || r.id > after.id).slice(0, limit)
  const apply = vi.fn(async (row: RecoveryCursor) => {
    if (row.id !== "101" && row.id !== "000") throw new Error("fixture")
  })
  const first = await scanRecovery(undefined, read, apply)
  expect(first.deferred).toBe(100)
  expect(first.next?.id).toBe("100")
  rows.unshift({ id: "000", due: new Date(0) })
  const second = await scanRecovery(first.next, read, apply)
  expect(second.next).toBeUndefined()
  expect(second.visited - second.deferred).toBe(2)
})

it("handles colliding deadlines, process restarts and two independent cursors without losing the last page", async () => {
  const rows = Array.from({ length: 317 }, (_, i) => ({ id: String(i).padStart(4, "0"), due: new Date(Math.floor(i / 140)) }))
  const read = async (after?: RecoveryCursor, limit?: number) =>
    rows.filter(r => !after || r.due > after.due || (+r.due === +after.due && r.id > after.id)).slice(0, limit)
  const completed = new Set<string>()
  let unhealthy = true
  const apply = async (job: RecoveryCursor) => {
    if (unhealthy && job.id < "0100") return false
    if (completed.has(job.id)) return false
    completed.add(job.id)
    return true
  }
  const worker = async () => {
    let after: RecoveryCursor | undefined
    let pages = 0
    do {
      const page = await scanRecovery(after, read, apply)
      after = page.next
      pages++
    } while (after && pages <= 4)
    return pages
  }
  await scanRecovery(undefined, read, apply)
  expect(await Promise.all([worker(), worker()])).toEqual([4, 4])
  expect(completed.size).toBe(217)
  expect(completed.has("0316")).toBe(true)
  unhealthy = false
  await worker()
  expect(completed.size).toBe(rows.length)
  await expect(scanRecovery(undefined, read, apply, 0)).rejects.toThrow("InvalidRecoveryWindow")
  await expect(scanRecovery(undefined, read, apply, 10, 0)).rejects.toThrow("InvalidRecoveryWindow")
})

it("reports queue unavailability as deferred instead of a successful delivery", async () => {
  vi.stubEnv("AGENT_INLINE_EXECUTION", "0")
  vi.stubEnv("REDIS_URL", "")
  try {
    const { tryDispatchAgentJob } = await import("../agent-queue")
    const dispatch = () => tryDispatchAgentJob({ id: "synthetic", executionAttempt: 1, eventSequence: 0 }, "run_job")
    const stats = await scanRecovery(undefined, async () => [{ id: "synthetic", due: new Date() }], dispatch)
    expect(stats).toMatchObject({ visited: 1, deferred: 1 })
  } finally { vi.unstubAllEnvs() }
})
