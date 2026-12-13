import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"

const run = vi.hoisted(() => vi.fn(async () => ({ final: "finished", nodes: [], sources: [] })))
vi.mock("@/auth", () => ({ auth: vi.fn() }))
vi.mock("@/lib/agent-server-run", () => ({ runAgentOnServer: run }))

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!process.env.SCHOLAR_TEST_AGENT_REDIS_URL)(
  "uses BullMQ across worker restarts, recovers pending rows and ignores stale deliveries",
  async () => {
    const url = process.env.SCHOLAR_TEST_AGENT_REDIS_URL!
    vi.stubEnv("REDIS_URL", url)
    vi.stubEnv("AGENT_INLINE_EXECUTION", "")
    const { prisma } = await import("@/lib/prisma")
    const { submitAgentJob, claimAgentJob } = await import("@/lib/agent-job-store")
    const { closeAgentQueue, dispatchAgentJob } = await import("@/lib/agent-queue")
    const { closeJobEventBus } = await import("@/lib/job-event-bus")
    const { startAgentWorker, reconcileJobs } = await import("@/worker/agent-worker")
    const { suspendForApproval, decideApproval } = await import("@/lib/agent-intervention")
    const userId = randomUUID()
    await prisma.user.create({ data: { id: userId } })
    const input = { userInput: "worker integration", provider: { providerId: "openai" as const, model: "mock" } }
    let worker = startAgentWorker(url)
    try {
      const first = await submitAgentJob(userId, input, null)
      await reconcileJobs(userId)
      await vi.waitFor(async () => {
        expect(await prisma.agentJob.findUnique({ where: { id: first.id } })).toMatchObject({ status: "done" })
      }, { timeout: 5000 })
      await worker.close()
      const next = await submitAgentJob(userId, input, null)
      await claimAgentJob(next.id, 1)
      await suspendForApproval(next.id, userId, 1, "peer_review:decision", {
        sessionId: next.id, nodeId: "peer-r3", status: "pending_approval", reason: "Expert input needed",
      })
      const approval = await decideApproval({ jobId: next.id, userId, nodeId: "peer-r3", action: "approve" })
      expect(approval).toBeTruthy()
      await dispatchAgentJob(next, "run_job")
      await Promise.all(Array.from({ length: 3 }, () => dispatchAgentJob(approval!.job, "resume_job")))
      worker = startAgentWorker(url)
      await vi.waitFor(async () => {
        expect(await prisma.agentJob.findUnique({ where: { id: next.id } })).toMatchObject({
          status: "done", quotaHoldTokens: 0, executionAttempt: 1,
        })
      }, { timeout: 5000 })
      expect(run).toHaveBeenCalledTimes(2)
    } finally {
      await worker.close()
      await closeAgentQueue()
      closeJobEventBus()
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 15_000,
)
