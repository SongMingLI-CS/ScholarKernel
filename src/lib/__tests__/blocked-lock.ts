import { expect, vi } from "vitest"
import type { PrismaClient } from "../../../generated/prisma/client"

// Require a real lock waiter while its deadline is still valid. Do not
// infer the interleaving from a timeout alone.
export async function afterLockWait<T>(
  db: PrismaClient, table: "AgentJob" | "LibraryDocument", id: string, deadline: Date, action: () => Promise<T>,
) {
  const locked = Promise.withResolvers<void>()
  const blocker = db.$transaction(async tx => {
    if (table === "AgentJob") await tx.$queryRaw`SELECT id FROM "AgentJob" WHERE id = ${id} FOR UPDATE`
    else await tx.$queryRaw`SELECT id FROM "LibraryDocument" WHERE id = ${id} FOR UPDATE`
    locked.resolve()
    await vi.waitFor(async () => {
      const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))) AS waiting`
      expect(row.waiting).toBe(true)
    }, { timeout: 1500 })
    expect(Date.now()).toBeLessThan(deadline.getTime())
    await new Promise(resolve => setTimeout(resolve, deadline.getTime() - Date.now() + 50))
  }, { timeout: 6500 })
  await Promise.race([locked.promise, blocker])
  const [, result] = await Promise.all([blocker, action()])
  return result
}
