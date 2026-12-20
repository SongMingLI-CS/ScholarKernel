import { afterLockWait } from "./blocked-lock"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { interceptScholarCanvasInAssistantBubble } from "@/lib/scholar-canvas"

const userId = "wp01-" + randomUUID()
const worker = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("@/auth", () => ({ auth: vi.fn() }))
vi.mock("@/lib/agent-server-run", () => ({ runAgentOnServer: worker.run }))

describe.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("agent jobs on PostgreSQL", () => {
  let db: typeof import("@/lib/prisma").prisma
  let store: typeof import("@/lib/agent-job-store")
  const options = { userInput: "Summarize", provider: { providerId: "openai" as const, model: "mock" } }

  beforeAll(async () => {
    db = (await import("@/lib/prisma")).prisma
    store = await import("@/lib/agent-job-store")
    await db.user.create({ data: { id: userId } })
  })

  afterAll(async () => {
    if (!db) return
    await db.user.deleteMany({ where: { id: userId } })
    await db.$disconnect()
  })

  it("atomically deduplicates submissions and keeps quota reserved until a terminal transition", async () => {
    await db.userBilling.create({ data: { userId, tokenQuota: 9000 } })
    const jobs = await Promise.all(Array.from({ length: 4 }, () => store.submitAgentJob(userId, options, "same")))
    expect(new Set(jobs.map(job => job.id)).size).toBe(1)
    await expect(store.submitAgentJob(userId, { ...options, userInput: "Different" }, "same"))
      .rejects.toMatchObject({ status: 409 })
    await expect(store.submitAgentJob(userId, options, "over-quota")).rejects.toMatchObject({ code: 402 })

    const first = jobs[0]!
    await expect(store.cancelAgentJob(first.id, "someone-else")).resolves.toBeNull()
    await store.cancelAgentJob(first.id, userId)
    await expect(store.submitAgentJob(userId, options, "after-cancel")).resolves.toMatchObject({ status: "pending" })
    await db.agentJob.deleteMany({ where: { userId } })
    await db.userBilling.update({ where: { userId }, data: { tokenQuota: 500000 } })
  })

  it("replays the persisted events and commits the same full answer and parsed Canvas once", async () => {
    const final = 'Summary<scholar-canvas title="Methods">完整正文</scholar-canvas>'
    const conversation = await db.conversation.create({ data: { userId } })
    const assistantMessageId = randomUUID()
    const job = await store.submitAgentJob(userId, {
      ...options, conversationId: conversation.id, assistantMessageId, userMessageId: randomUUID(),
    }, "canvas")
    worker.run.mockImplementationOnce(async (_input, hooks) => {
      hooks.onDirectChatStart()
      hooks.onDirectChatStream("Sum")
      hooks.onDirectChatStream(final)
      return { final, nodes: [], sources: [] }
    })
    const { executeAgentJob } = await import("@/lib/agent-job-runner")
    await Promise.all([executeAgentJob(job.id), executeAgentJob(job.id)])
    expect(worker.run).toHaveBeenCalledTimes(1)
    const events = await store.readJobEvents(job.id, 0)
    const replay = await store.readJobEvents(job.id, 2)
    expect(replay).toEqual(events.slice(2))
    expect(events.map(e => e.seq)).toEqual(events.map((_, index) => index + 1))
    expect(events.at(-1)).toMatchObject({ type: "done", payload: { final } })
    const message = await db.message.findUniqueOrThrow({ where: { id: assistantMessageId } })
    const documents = await db.document.findMany({ where: { conversationId: conversation.id } })
    expect(message.content).toContain("SK_CANVAS")
    expect(documents).toHaveLength(1)
    expect(documents[0]?.content).toBe(interceptScholarCanvasInAssistantBubble(final)?.content)
  })

  it("refuses a submission already waiting on a conversation that is being deleted", async () => {
    const { guardConversationRemoval } = await import("@/lib/conversation-jobs")
    const conversation = await db.conversation.create({ data: { userId } })
    const conversationId = conversation.id
    const assistantMessageId = randomUUID()
    const key = randomUUID()
    const locked = Promise.withResolvers<void>()
    const submitted = Promise.withResolvers<void>()
    const removal = db.$transaction(async tx => {
      expect(await guardConversationRemoval(tx, userId, conversationId)).toBeNull()
      locked.resolve()
      await submitted.promise
      // Observe a real blocked connection, not a scheduling delay. The other
      // transaction must recheck the result of SELECT ... FOR UPDATE.
      await vi.waitFor(async () => {
        const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))) AS waiting
        `
        expect(row.waiting).toBe(true)
      }, { timeout: 2500 })
      await tx.conversation.delete({ where: { id: conversationId } })
    }, { timeout: 8000 })
    await Promise.race([locked.promise, removal])
    const pending = store.submitAgentJob(userId, {
      ...options, conversationId, assistantMessageId, userMessageId: randomUUID(),
    }, key)
    submitted.resolve()
    await Promise.all([removal, expect(pending).rejects.toMatchObject({ status: 404 })])
    expect(await db.message.findUnique({ where: { id: assistantMessageId } })).toBeNull()
    expect(await db.agentJob.count({ where: { userId, idempotencyKey: key } })).toBe(0)
  })

  it.each(["renew", "step", "event", "stage", "claim"] as const)(
    "rejects a late %s after waiting on a row lock past the lease or execution deadline", async operation => {
      const { renewWorkerLease } = await import("@/lib/agent-job-lease")
      const job = await store.submitAgentJob(userId, options, randomUUID())
      if (operation !== "claim") await store.claimAgentJob(job.id)
      const deadline = new Date(Date.now() + 1800)
      await db.agentJob.update({
        where: { id: job.id },
        data: operation === "claim" ? { executionDeadline: deadline } : { workerLeaseUntil: deadline },
      })
      const result = await afterLockWait(db, "AgentJob", job.id, deadline, async () => {
        if (operation === "renew") return renewWorkerLease(job.id, 1, 0)
        if (operation === "step") return store.upsertJobStepWithVersion(job.id, 1, null, {
          nodeType: "research", stepKey: "stale", status: "running",
        })
        if (operation === "event") return store.writeJobEvent(job.id, 1, "direct_start", {})
        if (operation === "claim") return store.claimAgentJob(job.id)
        return store.stageAgentJobResult(job.id, { final: "late", nodes: [], sources: [] }, 1)
      })
      expect(result).toBeFalsy()
      expect(await db.agentJob.findUnique({ where: { id: job.id } })).toMatchObject({
        status: operation === "claim" ? "pending" : "running", workerGeneration: 0, eventSequence: 0,
        workerLeaseUntil: operation === "claim" ? null : deadline, pendingResult: null,
      })
      expect(await db.agentJobStep.count({ where: { jobId: job.id } })).toBe(0)
      await store.cancelAgentJob(job.id, userId)
    }, 12_000,
  )

  it("cannot approve a question that expired while the decision was blocked by the job lock", async () => {
    const { suspendForApproval, decideApproval, getPendingApproval } = await import("@/lib/agent-intervention")
    const job = await store.submitAgentJob(userId, options, randomUUID())
    await store.claimAgentJob(job.id)
    await suspendForApproval(job.id, userId, 1, "review", {
      sessionId: job.id, nodeId: "review", status: "pending_approval", reason: "fixture",
    })
    const question = await getPendingApproval(job.id, userId)
    expect(question).not.toBeNull()
    const deadline = new Date(Date.now() + 1800)
    await db.agentJob.update({ where: { id: job.id }, data: { executionDeadline: deadline } })
    await db.humanIntervention.update({ where: { id: question!.id }, data: { expiresAt: deadline } })
    const decision = await afterLockWait(db, "AgentJob", job.id, deadline, () => decideApproval({
      jobId: job.id, userId, nodeId: question!.nodeId, action: "approve", approvalId: question!.id, attempt: 1,
    }))
    expect(decision).toBeNull()
    expect(await getPendingApproval(job.id, userId)).toBeNull()
    expect(await store.getStreamJobStatus(job.id, userId)).toMatchObject({ status: "error" })
    expect(await db.humanIntervention.findUnique({ where: { id: question!.id } })).toMatchObject({ status: "expired" })
    expect(await db.agentJobStep.count({ where: { jobId: job.id } })).toBe(0)
  }, 12_000)

  it("keeps exactly one terminal event and one consistent target when publication races cancellation", async () => {
    for (let i = 0; i < 4; i++) {
      const { id: conversationId } = await db.conversation.create({ data: { userId } })
      const assistantMessageId = randomUUID()
      const job = await store.submitAgentJob(userId, {
        ...options, conversationId, assistantMessageId, userMessageId: randomUUID(),
      }, randomUUID())
      expect(await store.claimAgentJob(job.id)).toMatchObject({ status: "running" })
      const final = 'Result <scholar-canvas title="Test">Committed paper</scholar-canvas>'
      expect(await store.stageAgentJobResult(job.id, { final, nodes: [], sources: [] }, 1)).toBe(true)
      const publish = () => store.finishAgentJob(job.id, null, 1)
      const cancel = () => store.cancelAgentJob(job.id, userId)
      await Promise.all(i % 2 ? [cancel(), publish()] : [publish(), cancel()])
      const stored = await db.agentJob.findUniqueOrThrow({ where: { id: job.id } })
      const message = await db.message.findUniqueOrThrow({ where: { id: assistantMessageId } })
      const events = await store.readJobEvents(job.id, 0)
      const documents = await db.document.findMany({ where: { conversationId } })
      expect(stored).toMatchObject({ pendingResult: null, quotaHoldTokens: 0 })
      expect(events).toHaveLength(1)
      if (stored.status === "done") {
        expect(events[0]).toMatchObject({ type: "done", payload: { final } })
        expect(message.content).toContain("SK_CANVAS")
        expect(documents).toMatchObject([{ content: "Committed paper" }])
      } else {
        expect(stored.status).toBe("cancelled")
        expect(stored.result).toBeNull()
        expect(events[0]).toMatchObject({ type: "error", payload: { code: "cancelled" } })
        expect(message.content).not.toContain("SK_CANVAS")
        expect(documents).toEqual([])
      }
      expect(await publish()).toBeNull()
      expect(await cancel()).toMatchObject({ status: stored.status, event: null })
      expect(await store.readJobEvents(job.id, 0)).toHaveLength(1)
    }
  })

  it("cancellation releases the reservation and aborts the upstream request", async () => {
    const job = await store.submitAgentJob(userId, options, "cancel-running")
    let started!: () => void
    const runStarted = new Promise<void>(resolve => { started = resolve })
    worker.run.mockImplementationOnce(async ({ signal }: { signal: AbortSignal }) => {
      started()
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    })
    const { executeAgentJob } = await import("@/lib/agent-job-runner")
    const executing = executeAgentJob(job.id)
    await runStarted
    await store.cancelAgentJob(job.id, userId)
    await executing

    const persisted = await db.agentJob.findUniqueOrThrow({ where: { id: job.id } })
    expect(persisted).toMatchObject({ status: "cancelled", quotaHoldTokens: 0, result: null })
    const events = await store.readJobEvents(job.id, 0)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: "error", payload: { code: "cancelled" } })
  })
})
