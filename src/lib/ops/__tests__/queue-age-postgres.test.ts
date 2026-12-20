import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { queueAges } from "@/worker/heartbeat"
import { recordRecoveryBacklog } from "../observability"

vi.mock("../observability", async original => ({
  ...await original<typeof import("../observability")>(), recordRecoveryBacklog: vi.fn(),
}))

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && process.env.SCHOLAR_TEST_RLS !== "1")(
  "measures only dispatchable pending jobs and documents, excluding approvals, expired jobs and scheduled retries", async () => {
    const { prisma } = await import("@/lib/prisma")
    const rollback = new Error("RollbackQueueFixture")
    // Uncommitted fixtures cannot be picked up by a concurrently running worker.
    const result = prisma.$transaction(async tx => {
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now`
      const baseline = await queueAges(tx)
      const [oldest, abandoned] = vi.mocked(recordRecoveryBacklog).mock.calls.at(-1)!
      const seconds = Math.max(baseline.agentSeconds, baseline.documentSeconds, oldest) + 86_400
      const age = (n: number) => new Date(now.getTime() - (seconds + n) * 1000)
      const future = new Date(now.getTime() + 3600_000)
      const userId = randomUUID()
      await tx.user.create({ data: { id: userId } })
      const { id: projectId } = await tx.project.create({ data: { name: "health fixture", userId } })
      await tx.agentJob.createMany({ data: [
        { userId, input: "queued", status: "pending", updatedAt: age(100), executionDeadline: future },
        { userId, input: "approval", status: "waiting_approval", updatedAt: age(900), executionDeadline: future },
        { userId, input: "abandoned", status: "running", updatedAt: age(110), workerLeaseUntil: age(50), executionDeadline: future },
        { userId, input: "expired", status: "pending", updatedAt: age(900), executionDeadline: age(10) },
      ] })
      await tx.libraryDocument.createMany({ data: [
        { projectId, userId, title: "queued", status: "queued", updatedAt: age(200) },
        { projectId, userId, title: "in-flight", status: "processing", updatedAt: age(900) },
        { projectId, userId, title: "delayed", status: "queued", updatedAt: age(900), ingestRetryAt: future },
      ] })
      const ages = await queueAges(tx)
      expect(Math.abs(ages.agentSeconds - seconds - 100)).toBeLessThanOrEqual(1)
      expect(Math.abs(ages.documentSeconds - seconds - 200)).toBeLessThanOrEqual(1)
      const [expiredSeconds, abandonedJobs] = vi.mocked(recordRecoveryBacklog).mock.calls.at(-1)!
      expect(Math.abs(expiredSeconds - seconds - 10)).toBeLessThanOrEqual(1)
      expect(abandonedJobs).toBe(abandoned + 1)
      throw rollback
    })
    await expect(result).rejects.toBe(rollback)
  }
)
