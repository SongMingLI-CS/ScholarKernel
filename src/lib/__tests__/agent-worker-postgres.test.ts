import { reservationFor, reservationHeader } from "../billing/reservation"
import { spawn } from "node:child_process"
import { once } from "node:events"
import type { AgentRunInput } from "@/lib/agent-server-run"
import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"

const run = vi.hoisted(() => vi.fn(async (_input: AgentRunInput) => ({ final: "finished", nodes: [], sources: [] })))
vi.mock("@/auth", () => ({ auth: vi.fn() }))
vi.mock("@/lib/agent-server-run", () => ({ runAgentOnServer: run }))

// Fail *after* the actual ledger writes, inside the PostgreSQL transaction.
// The test does not mock the settlement, reservation, queue or database.
const fault = vi.hoisted(() => ({ jobId: "", remaining: 0 }))
vi.mock("@/lib/billing/ledger", async original => {
  const ledger = await original<typeof import("@/lib/billing/ledger")>()
  return {
    ...ledger,
    settleRecordedJobUsage: async (...args: Parameters<typeof ledger.settleRecordedJobUsage>) => {
      const settled = await ledger.settleRecordedJobUsage(...args)
      if (args[1].jobId === fault.jobId && fault.remaining > 0) {
        fault.remaining--
        throw new Error("Synthetic post-ledger rollback")
      }
      return settled
    },
  }
})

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

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!process.env.SCHOLAR_TEST_AGENT_REDIS_URL)(
  "recovers a SIGKILLed lease once, reuses checkpoints and fences stale writes in the same billing attempt",
  async () => {
    const url = process.env.SCHOLAR_TEST_AGENT_REDIS_URL!
    vi.stubEnv("REDIS_URL", url)
    vi.stubEnv("AGENT_INLINE_EXECUTION", "")
    const { prisma } = await import("@/lib/prisma")
    const store = await import("@/lib/agent-job-store")
    const { renewWorkerLease } = await import("@/lib/agent-job-lease")
    const { closeAgentQueue, dispatchAgentJob } = await import("@/lib/agent-queue")
    const { closeJobEventBus } = await import("@/lib/job-event-bus")
    const { startAgentWorker, reconcileJobs } = await import("@/worker/agent-worker")
    const { suspendForApproval } = await import("@/lib/agent-intervention")
    const userId = randomUUID()
    await prisma.user.create({ data: { id: userId } })
    const input = { userInput: "recover work", provider: { providerId: "openai" as const, model: "mock" } }
    const saved = { stepKey: "saved", nodeType: "research" }
    const interrupted = { stepKey: "interrupted", nodeType: "reasoning" }
    const release = Promise.withResolvers<void>()
    let worker: ReturnType<typeof startAgentWorker> | undefined
    run.mockClear()
    try {
      const job = await store.submitAgentJob(userId, input, null)
      const { id } = job
      // Separate process with its own DB connection. Only the LLM is mocked;
      // accelerate the 30s expiry below rather than making the suite sleep.
      const child = spawn(process.execPath, ["--import", "tsx", "-e", `
        const { claimAgentJob } = require("./src/lib/agent-job-lease.ts")
        claimAgentJob(process.argv[1], 1, 0).then(row => process.send(row?.status))
        setInterval(() => {}, 1000)
      `, id], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
      try {
        expect(await once(child, "message", { signal: AbortSignal.timeout(6000) })).toEqual(["running", undefined])
        expect(await renewWorkerLease(id, 1, 0)).toBe(true)
        expect(await store.upsertJobStepWithVersion(id, 1, null, { ...saved, status: "running" })).toBe(1)
        expect(await store.upsertJobStepWithVersion(id, 1, 1, { ...saved, status: "done", output: "paid" })).toBe(2)
        expect(await store.upsertJobStepWithVersion(id, 1, null, { ...interrupted, status: "running" })).toBe(1)
        await reconcileJobs(userId)
        expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({ status: "running", workerGeneration: 0 })
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit")
          child.kill("SIGKILL")
          await exited
        }
      }
      await prisma.agentJob.update({ where: { id }, data: { workerLeaseUntil: new Date(0) } })
      expect(await renewWorkerLease(id, 1, 0)).toBe(false)
      expect(await store.writeJobEvent(id, 1, "direct_start", {})).toBeNull()
      await Promise.all([reconcileJobs(userId), reconcileJobs(userId)])
      expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
        status: "pending", executionAttempt: 1, workerGeneration: 1, workerLeaseUntil: null,
        quotaHoldTokens: job.quotaHoldTokens, executionDeadline: job.executionDeadline,
      })
      expect(await store.claimAgentJob(id, 1, 0, 0)).toBeNull()
      await dispatchAgentJob(job, "run_job")
      run.mockImplementationOnce(async ({ checkpoint }) => {
        await release.promise
        await checkpoint!.save({ ...interrupted, status: "running" })
        await checkpoint!.save({ ...interrupted, status: "done", output: "recovered" })
        return { final: "finished", nodes: [], sources: [] }
      })
      worker = startAgentWorker(url)
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1), { timeout: 5000 })
      expect(run.mock.calls[0][0].checkpoint!.completed.get("saved")).toBe("paid")
      expect(await store.upsertJobStepWithVersion(id, 1, 1, { ...interrupted, status: "done", output: "stale" })).toBeNull()
      expect(await store.writeJobEvent(id, 1, "direct_start", {})).toBeNull()
      expect(await store.failStreamJob(id, "late failure", 1)).toBeNull()
      expect(await store.finishAgentJob(id, { final: "stale", nodes: [], sources: [] }, 1)).toBeNull()
      expect(await suspendForApproval(id, userId, 1, "pending", {
        sessionId: id, nodeId: "review", status: "pending_approval", reason: "late",
      })).toBeNull()
      release.resolve()
      await vi.waitFor(async () => {
        expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
          status: "done", workerLeaseUntil: null, executionAttempt: 1, workerGeneration: 1, quotaHoldTokens: 0,
        })
      }, { timeout: 5000 })
      expect(await store.readAgentJobSteps(id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ ...saved, status: "done", version: 2, workerGeneration: 0 }),
        expect.objectContaining({ ...interrupted, status: "done", version: 3, workerGeneration: 1 }),
      ]))
      expect((await store.readJobEvents(id, 0)).map(event => event.type)).toEqual(["done"])
      expect(run).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await worker?.close()
      await closeAgentQueue()
      closeJobEventBus()
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 25_000,
)

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")(
  "retains a single hosted hold across takeover and expires jobs past their hard deadline",
  async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    const { prisma } = await import("@/lib/prisma")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const { recordTokenUsage } = await import("@/lib/billing/token-audit")
    const { submitAgentJob, claimAgentJob, finishAgentJob, getStreamJobStatus } = await import("@/lib/agent-job-store")
    const { requeueAbandonedJob } = await import("@/lib/agent-job-lease")
    const userId = randomUUID()
    await prisma.user.create({ data: { id: userId } })
    try {
      await creditBalance({ userId, amountMicroUsd: 1_000_000n, idempotencyKey: "test:" + userId, type: "grant" })
      const input = { userInput: "recover review", provider: { providerId: "openai" as const, model: "gpt-4o" } }
      const { id } = await submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
      await claimAgentJob(id, 1)
      await recordTokenUsage({
        userId, jobId: id, executionAttempt: 1, idempotencyKey: "usage:" + id,
        modelUsed: "gpt-4o", inputTokens: 40, outputTokens: 10,
      })
      await prisma.agentJob.update({ where: { id }, data: { workerLeaseUntil: new Date(0) } })
      expect(await requeueAbandonedJob(id, 1, 0)).toBe(true)
      await claimAgentJob(id, 1, 0, 1)
      const result = { final: "done", nodes: [], sources: [] }
      const writes = await Promise.all([finishAgentJob(id, result, 1, 1), finishAgentJob(id, result, 1, 1)])
      expect(writes.filter(Boolean)).toHaveLength(1)
      const entries = await prisma.billingLedger.findMany({ where: { jobId: id } })
      expect(entries).toHaveLength(2)
      expect(entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "reserve", executionAttempt: 1 }),
        expect.objectContaining({ type: "settle", executionAttempt: 1, amountMicroUsd: -200n }),
      ]))
      const timeout = await submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
      await claimAgentJob(timeout.id, 1)
      await prisma.agentJob.update({
        where: { id: timeout.id }, data: { workerLeaseUntil: new Date(0), executionDeadline: new Date(0) },
      })
      expect(await requeueAbandonedJob(timeout.id, 1, 0)).toBe(false)
      expect(await getStreamJobStatus(timeout.id)).toMatchObject({ status: "error", workerGeneration: 0 })
      expect(await prisma.billingLedger.count({ where: { jobId: timeout.id, type: "expire" } })).toBe(1)
      expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
        heldMicroUsd: 0n, balanceMicroUsd: 999_800n,
      })
    } finally {
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  },
)

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!process.env.SCHOLAR_TEST_AGENT_REDIS_URL)(
  "recovers only settlement after repeated post-debit rollbacks without rerunning the provider",
  async () => {
    const url = process.env.SCHOLAR_TEST_AGENT_REDIS_URL!
    vi.stubEnv("REDIS_URL", url)
    vi.stubEnv("AGENT_INLINE_EXECUTION", "")
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    vi.stubEnv("OPENAI_API_KEY", "synthetic-secret")
    const { prisma } = await import("@/lib/prisma")
    const store = await import("@/lib/agent-job-store")
    const { executeAgentJob } = await import("@/lib/agent-job-runner")
    const { closeAgentQueue } = await import("@/lib/agent-queue")
    const { closeJobEventBus } = await import("@/lib/job-event-bus")
    const { startAgentWorker, reconcileJobs } = await import("@/worker/agent-worker")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const { recordTokenUsage } = await import("@/lib/billing/token-audit")
    const { suspendForApproval } = await import("@/lib/agent-intervention")
    const metrics = vi.spyOn(await import("@/lib/ops/observability"), "recordSettlement")
    const userId = randomUUID()
    const assistantMessageId = randomUUID()
    let worker: ReturnType<typeof startAgentWorker> | undefined
    await prisma.user.create({ data: { id: userId } })
    try {
      await creditBalance({ userId, amountMicroUsd: 1_000_000n, idempotencyKey: "test:" + userId, type: "grant" })
      const { id: conversationId } = await prisma.conversation.create({ data: { userId } })
      const { id, executionDeadline } = await store.submitAgentJob(userId, {
        conversationId, assistantMessageId, userInput: "write notes", provider: { providerId: "openai", model: "gpt-4o" },
      }, "recovery", reservationHeader(reservationFor("write notes", { providerId: "openai", model: "gpt-4o" }, {}, 1)))
      fault.jobId = id
      fault.remaining = 3
      run.mockClear()
      run.mockImplementationOnce(async () => {
        await recordTokenUsage({
          userId, jobId: id, executionAttempt: 1, idempotencyKey: "provider:" + id,
          modelUsed: "gpt-4o", inputTokens: 40, outputTokens: 10,
        })
        return { final: 'synthetic-secret<scholar-canvas title="Report">body</scholar-canvas>', sources: [], nodes: [] }
      })
      await expect(executeAgentJob(id, 1, 0)).rejects.toThrow("AgentJobFinalizationDeferred")
      expect(fault.remaining).toBe(0)
      const final = '[redacted]<scholar-canvas title="Report">body</scholar-canvas>'
      expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
        status: "running", pendingResult: { final }, result: null, error: null, eventSequence: 0,
      })
      expect(await prisma.billingLedger.count({ where: { jobId: id } })).toBe(1)
      const held = await prisma.userBilling.findUniqueOrThrow({ where: { userId } })
      expect(held.heldMicroUsd).toBeGreaterThan(0n)
      expect(held.balanceMicroUsd).toBe(1_000_000n)
      expect(await prisma.message.findUnique({ where: { id: assistantMessageId } })).toMatchObject({ content: "" })
      expect(await prisma.document.count({ where: { conversationId } })).toBe(0)
      expect(await store.readJobEvents(id, 0)).toEqual([])
      expect(metrics).not.toHaveBeenCalled()
      // The original value is immutable, and the generation is now sealed.
      expect(await store.stageAgentJobResult(id, { final: "duplicate", nodes: [], sources: [] }, 1)).toBe(true)
      expect(await store.writeJobEvent(id, 1, "direct_start", {})).toBeNull()
      expect(await store.failStreamJob(id, "late failure", 1)).toBeNull()
      expect(await store.upsertJobStepWithVersion(id, 1, null, {
        stepKey: "late", nodeType: "reasoning", status: "running",
      })).toBeNull()
      expect(await suspendForApproval(id, userId, 1, "late", {
        sessionId: id, nodeId: "late", status: "pending_approval", reason: "stale",
      })).toBeNull()

      await prisma.agentJob.update({ where: { id }, data: { workerLeaseUntil: new Date(0) } })
      await Promise.all([reconcileJobs(userId), reconcileJobs(userId)])
      expect(await store.finishAgentJob(id, null, 1, 0)).toBeNull()
      vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "") // Billing pauses must not block a committed handoff.
      worker = startAgentWorker(url)
      await vi.waitFor(async () => {
        expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
          status: "done", executionAttempt: 1, workerGeneration: 1, executionDeadline,
          pendingResult: null, result: { final }, eventSequence: 1,
        })
      }, { timeout: 5000 })
      expect(run).toHaveBeenCalledTimes(1)
      expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
        balanceMicroUsd: 999_800n, heldMicroUsd: 0n,
      })
      expect(await prisma.billingLedger.count({ where: { jobId: id, type: "settle" } })).toBe(1)
      expect(await prisma.document.findMany({ where: { conversationId } }))
        .toEqual([expect.objectContaining({ content: "body", version: 1 })])
      expect(await prisma.message.findUnique({ where: { id: assistantMessageId } }))
        .toMatchObject({ content: expect.stringContaining("SK_CANVAS") })
      expect((await store.readJobEvents(id, 0)).map(event => event.type)).toEqual(["done"])
      expect(metrics.mock.calls).toEqual([["completed"]])
    } finally {
      fault.remaining = 0
      await worker?.close()
      await closeAgentQueue()
      closeJobEventBus()
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 18_000,
)

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!process.env.SCHOLAR_TEST_AGENT_REDIS_URL)(
  "clears staged results on cancellation or timeout and keeps dispatch moving past a failed expiry",
  async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    const url = process.env.SCHOLAR_TEST_AGENT_REDIS_URL!
    vi.stubEnv("REDIS_URL", url)
    vi.stubEnv("AGENT_INLINE_EXECUTION", "")
    const { prisma } = await import("@/lib/prisma")
    const store = await import("@/lib/agent-job-store")
    const { closeAgentQueue } = await import("@/lib/agent-queue")
    const { closeJobEventBus } = await import("@/lib/job-event-bus")
    const { startAgentWorker, reconcileJobs } = await import("@/worker/agent-worker")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const metrics = vi.spyOn(await import("@/lib/ops/observability"), "recordSettlement")
    const userId = randomUUID()
    await prisma.user.create({ data: { id: userId } })
    const input = { userInput: "fixture", provider: { providerId: "openai" as const, model: "gpt-4o" } }
    const worker = startAgentWorker(url)
    try {
      await creditBalance({ userId, amountMicroUsd: 2_000_000n, idempotencyKey: "test:" + userId, type: "grant" })
      const cancelled = await store.submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
      const expired = await store.submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
      const pending = await store.submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
      for (const { id } of [cancelled, expired]) {
        await store.claimAgentJob(id, 1)
        await store.stageAgentJobResult(id, { final: "unpublished", nodes: [], sources: [] }, 1)
      }
      await store.cancelAgentJob(cancelled.id, userId)
      await store.cancelAgentJob(cancelled.id, userId)
      expect(await store.finishAgentJob(cancelled.id, null, 1)).toBeNull()
      expect(await prisma.agentJob.findUnique({ where: { id: cancelled.id } })).toMatchObject({
        status: "cancelled", pendingResult: null, result: null,
      })
      await prisma.agentJob.update({ where: { id: expired.id }, data: { executionDeadline: new Date(0) } })
      fault.jobId = expired.id
      fault.remaining = 1
      run.mockClear()
      await reconcileJobs(userId)
      expect(fault.remaining).toBe(0)
      await vi.waitFor(async () => {
        expect(await prisma.agentJob.findUnique({ where: { id: pending.id } })).toMatchObject({ status: "done" })
      }, { timeout: 5000 })
      expect(run).toHaveBeenCalledTimes(1)
      await reconcileJobs(userId)
      expect(await prisma.agentJob.findUnique({ where: { id: expired.id } })).toMatchObject({
        status: "error", error: "AgentJobTimedOut", pendingResult: null, result: null,
      })
      expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({ heldMicroUsd: 0n })
      expect(metrics.mock.calls).toEqual([["cancelled"], ["completed"], ["expired"]])
    } finally {
      fault.remaining = 0
      await worker.close()
      await closeAgentQueue()
      closeJobEventBus()
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 15_000,
)

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1").each([false, true])(
  "settles without publishing or replaying unverified staged output (hosted %s)",
  async hosted => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE", hosted ? "1" : "0")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    const { prisma } = await import("@/lib/prisma")
    const store = await import("@/lib/agent-job-store")
    const { executeAgentJob } = await import("@/lib/agent-job-runner")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const { recordTokenUsage } = await import("@/lib/billing/token-audit")
    const userId = randomUUID()
    await prisma.user.create({ data: { id: userId } })
    try {
      if (hosted) await creditBalance({ userId, amountMicroUsd: 2_000_000n, idempotencyKey: "test:" + userId, type: "grant" })
      const { id: conversationId } = await prisma.conversation.create({ data: { userId } })
      const provider = { providerId: "openai" as const, model: "gpt-4o" }
      const userInput = "fixture"
      run.mockClear()
      for (const pendingResult of [
        { final: '<scholar-canvas title="legacy">not verified</scholar-canvas>', nodes: [], sources: [] },
        { completionVersion: 1, final: "   ", nodes: [], sources: [] },
        { completionVersion: 2, final: "unrecognized", nodes: [], sources: [] },
      ]) {
        const assistantMessageId = randomUUID()
        const { id } = await store.submitAgentJob(userId, { userInput, provider, conversationId, assistantMessageId },
          null, hosted ? reservationHeader(reservationFor(userInput, provider, {}, 1)) : null)
        await recordTokenUsage({
          userId, jobId: id, executionAttempt: 1, idempotencyKey: "provider:" + id,
          modelUsed: provider.model, inputTokens: 40, outputTokens: 10,
        })
        await prisma.agentJob.update({ where: { id }, data: { pendingResult } })
        await executeAgentJob(id, 1, 0)
        await executeAgentJob(id, 1, 0)
        expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
          status: "error", result: null, pendingResult: null, errorMessage: "UnverifiedCompletion", quotaHoldTokens: 0,
        })
        expect(await store.readJobEvents(id, 0)).toMatchObject([{ type: "error", payload: { message: "UnverifiedCompletion" } }])
        expect((await prisma.message.findUniqueOrThrow({ where: { id: assistantMessageId } })).content).toContain("无法确认")
        expect(await prisma.document.count({ where: { conversationId } })).toBe(0)
        await expect(store.resumeAgentJob(id, userId, 1)).rejects.toMatchObject({ status: 409 })
        if (hosted) expect(await prisma.billingLedger.count({ where: { jobId: id, type: "settle" } })).toBe(1)
      }
      expect(run).not.toHaveBeenCalled()
      if (hosted) expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
        balanceMicroUsd: 1_999_400n, heldMicroUsd: 0n,
      })
    } finally {
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  },
)

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1").each([
  ["withdrawn provider", "ProviderNotAllowed"],
  ["disabled billing", "HostedChargesPaused"],
  ["changed price", "BillingTermsChanged"],
  ["mismatched worker", "BillingTermsChanged"],
] as const)("checks %s after approval and closes the original hold without another call", async (scenario, reason) => {
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
  const { prisma } = await import("@/lib/prisma")
  const store = await import("@/lib/agent-job-store")
  const { executeAgentJob } = await import("@/lib/agent-job-runner")
  const { creditBalance } = await import("@/lib/billing/ledger")
  const { recordTokenUsage } = await import("@/lib/billing/token-audit")
  const gate = await import("@/lib/agent-intervention")
  const userId = randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    run.mockClear()
    await creditBalance({ userId, amountMicroUsd: 2_000_000n, idempotencyKey: "test:" + userId, type: "grant" })
    const provider = { providerId: "openai" as const, model: "gpt-4o" }
    const userInput = "fixture"
    const quote = reservationFor(userInput, provider, {}, 1)
    const { id } = await store.submitAgentJob(userId, { userInput, provider }, null, reservationHeader(quote))
    await store.claimAgentJob(id, 1)
    await recordTokenUsage({
      userId, jobId: id, executionAttempt: 1, idempotencyKey: "provider:" + id,
      modelUsed: provider.model, inputTokens: 40, outputTokens: 10,
    })
    await gate.suspendForApproval(id, userId, 1, "peer_review:decision", {
      sessionId: id, nodeId: "chair", status: "pending_approval", reason: "fixture",
    })
    const approval = await gate.getPendingApproval(id, userId)
    expect(approval).toBeTruthy()
    if (scenario === "withdrawn provider") {
      await prisma.organization.update({ where: { id: userId }, data: { allowedProviders: ["google"] } })
    } else if (scenario === "changed price") {
      await prisma.agentJob.update({ where: { id }, data: {
        runConfig: { meteringVersion: 1, reservation: { ...quote, priceVersion: "previous" } },
      } })
    } else if (scenario === "disabled billing") vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "")
    else vi.stubEnv("SCHOLAR_HOSTED_MODE", "0")
    const decision = await gate.decideApproval({
      jobId: id, userId, nodeId: "chair", approvalId: approval!.id, attempt: 1, action: "approve",
    })
    const next = decision!.job
    await executeAgentJob(id, 1, next.eventSequence, next.workerGeneration)
    expect(run).not.toHaveBeenCalled()
    expect(await prisma.agentJob.findUnique({ where: { id } })).toMatchObject({
      status: "error", result: null, errorMessage: reason, executionAttempt: 1,
    })
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
      balanceMicroUsd: 1_999_800n, heldMicroUsd: 0n,
    })
    expect(await prisma.billingLedger.count({ where: { jobId: id, type: "settle" } })).toBe(1)
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    vi.unstubAllEnvs()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!process.env.SCHOLAR_TEST_AGENT_REDIS_URL)(
  "delivers the fourth page behind 300 deferred jobs with two scanners and real BullMQ consumers", async () => {
    const url = process.env.SCHOLAR_TEST_AGENT_REDIS_URL!
    vi.stubEnv("REDIS_URL", url)
    vi.stubEnv("AGENT_INLINE_EXECUTION", "")
    const { prisma } = await import("@/lib/prisma")
    const queue = await import("@/lib/agent-queue")
    const { closeJobEventBus } = await import("@/lib/job-event-bus")
    const { createReconciler, startAgentWorker } = await import("@/worker/agent-worker")
    const userId = randomUUID()
    const ids = Array.from({ length: 307 }, (_, i) => userId + "-" + String(i).padStart(3, "0"))
    const blocked = new Set(ids.slice(0, 300))
    const seen = new Set<string>()
    const send = queue.tryDispatchAgentJob
    const dispatch = vi.spyOn(queue, "tryDispatchAgentJob").mockImplementation(async (job, task) => {
      seen.add(job.id)
      return blocked.has(job.id) ? false : send(job, task)
    })
    const left = createReconciler()
    let right = createReconciler()
    const workers = [startAgentWorker(url), startAgentWorker(url)]
    try {
      await prisma.user.create({ data: { id: userId } })
      const executionDeadline = new Date(Date.now() + 120_000)
      await prisma.agentJob.createMany({ data: ids.map(id => ({
        id, userId, input: "fixture", executionDeadline, runConfig: { meteringVersion: 1 },
        provider: { providerId: "openai", model: "mock" },
      })) })
      run.mockClear()
      for (let page = 0; page < 4; page++) {
        if (page === 2) right = createReconciler()
        await Promise.all([left(userId), right(userId)])
      }
      expect(seen.size).toBe(ids.length)
      const completed = async () => prisma.agentJob.count({ where: { userId, status: "done" } })
      await vi.waitFor(async () => expect(await completed()).toBe(7), { timeout: 8000 })
      expect(run).toHaveBeenCalledTimes(7)
      // A previously obstructed urgent row must still be revisited after the wrap.
      blocked.delete(ids[0])
      await Promise.all([left(userId), right(userId)])
      await vi.waitFor(async () => expect(await completed()).toBe(8), { timeout: 8000 })
      expect(run).toHaveBeenCalledTimes(8)
      expect(await prisma.agentJobEvent.count({ where: { job: { userId }, type: "done" } })).toBe(8)
    } finally {
      dispatch.mockRestore()
      await Promise.all(workers.map(worker => worker.close()))
      await queue.closeAgentQueue()
      closeJobEventBus()
      await prisma.user.deleteMany({ where: { id: userId } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 25_000,
)
