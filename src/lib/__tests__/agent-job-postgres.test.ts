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
