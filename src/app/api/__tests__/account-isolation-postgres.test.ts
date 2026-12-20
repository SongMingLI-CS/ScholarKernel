import { randomUUID } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { reservationFor, reservationHeader } from "@/lib/billing/reservation"

const actor = vi.hoisted(() => ({ id: "", after: vi.fn(), checkout: vi.fn(async () => ({ sessionId: "cs_" + randomUUID(), checkoutUrl: "https://checkout.test" })) }))
vi.mock("@/auth", () => ({ auth: async () => actor.id ? { user: { id: actor.id } } : null }))
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: actor.after }))
vi.mock("@/lib/billing/payment-provider", () => ({ getBillingProvider: () => ({ createCheckout: actor.checkout }) }))
vi.mock("@/lib/agent-queue", () => ({ canDispatchAgentJobs: () => true, dispatchAgentJob: vi.fn() }))

const context = (id: string) => ({ params: Promise.resolve({ id }) })
function request(path: string, method = "GET", body?: unknown) {
  return new Request("https://app.test/scholar/api/" + path, {
    method, headers: { "Content-Type": "application/json", "Idempotency-Key": "isolation-fixture" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("account boundaries on PostgreSQL", () => {
  it("authenticates before consuming a conversation write payload", async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    vi.stubEnv("SCHOLAR_CHECKOUT_APPROVED", "1")
    vi.stubEnv("STRIPE_TOPUP_USD_CENTS", "500")
    actor.id = ""
    try {
      const messages = await import("../conversations/[id]/messages/route")
      const documents = await import("../conversations/[id]/documents/route")
      const document = await import("../conversations/[id]/documents/[docId]/route")
      for (const route of [messages.POST, documents.POST, document.PATCH]) {
        const req = request("conversations/invalid", "POST", {})
        const result = await route(req, { params: Promise.resolve({ id: "c", docId: "d" }) })
        expect(result.status).toBe(401)
        expect(req.bodyUsed).toBe(false)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("isolates API reads, writes, SSE, approvals, settings, and billing despite a forged user or resource ID", async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    vi.stubEnv("SCHOLAR_CHECKOUT_APPROVED", "1")
    vi.stubEnv("STRIPE_TOPUP_USD_CENTS", "500")
    const a = randomUUID()
    const b = randomUUID()
    actor.id = a
    const { prisma } = await import("@/lib/prisma")
    const conversations = await import("../conversations/route")
    const conversation = await import("../conversations/[id]/route")
    const messages = await import("../conversations/[id]/messages/route")
    const documents = await import("../conversations/[id]/documents/route")
    const document = await import("../conversations/[id]/documents/[docId]/route")
    const status = await import("../agent/jobs/[id]/route")
    const cancel = await import("../agent/jobs/[id]/cancel/route")
    const stream = await import("../agent/jobs/[id]/stream/route")
    const resume = await import("../agent/jobs/[id]/resume/route")
    const jobs = await import("../agent/jobs/route")
    const approval = await import("../agent/intervention/route")
    const settings = await import("../settings/route")
    const metrics = await import("../user/billing-metrics/route")
    const checkout = await import("../billing/checkout/route")
    const { suspendForApproval } = await import("@/lib/agent-intervention")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const { submitAgentJob, claimAgentJob, failStreamJob } = await import("@/lib/agent-job-store")
    await prisma.user.createMany({ data: [{ id: a }, { id: b }] })
    try {
      await creditBalance({ userId: a, amountMicroUsd: 5_000_000n, type: "grant", idempotencyKey: "signup:grant:" + a })
      await creditBalance({ userId: b, amountMicroUsd: 9_000_000n, type: "grant", idempotencyKey: "signup:grant:" + b })
      const own = await prisma.conversation.create({ data: { userId: a } })
      const other = await prisma.conversation.create({ data: { userId: b, title: "private" } })
      const msg = await prisma.message.create({ data: { conversationId: other.id, role: "user", content: "private" } })
      const doc = await prisma.document.create({ data: { conversationId: other.id, content: "private" } })
      const input = { userInput: "private", provider: { providerId: "openai" as const, model: "gpt-4o" } }
      const confirmation = reservationHeader(reservationFor(input.userInput, input.provider, {}, 1))
      const waiting = await submitAgentJob(b, input, null, confirmation)
      await claimAgentJob(waiting.id, 1)
      await suspendForApproval(waiting.id, b, 1, "peer_review:decision", {
        sessionId: waiting.id, nodeId: "peer-r3", status: "pending_approval", reason: "private",
      })
      const failed = await submitAgentJob(b, input, null, confirmation)
      await claimAgentJob(failed.id, 1)
      await failStreamJob(failed.id, "fixture", 1)
      const account = await prisma.userBilling.findUniqueOrThrow({ where: { userId: b } })
      const entries = await prisma.billingLedger.count({ where: { userId: b } })
      const setting = await prisma.userSetting.create({ data: { userId: b, theme: "light" } })

      const path = "conversations/" + other.id
      expect((await conversations.GET(request("conversations?userId=" + b))).status).toBe(200)
      const list = await (await conversations.GET(request("conversations"))).json()
      expect(list.map((row: { id: string }) => row.id)).toEqual([own.id])
      const ctx = context(other.id)
      expect((await conversation.GET(request(path + "?canvas=1"), ctx)).status).toBe(404)
      expect((await conversation.PATCH(request(path, "PATCH", { title: "overwritten" }), ctx)).status).toBe(404)
      expect((await conversation.DELETE(request(path, "DELETE"), ctx)).status).toBe(404)
      expect((await messages.DELETE(request(path + "/messages", "DELETE"), ctx)).status).toBe(404)
      const write = { id: msg.id, role: "user", content: "overwritten" }
      expect((await messages.POST(request(path + "/messages", "POST", write), ctx)).status).toBe(404)
      expect((await messages.POST(request(path + "/messages", "POST", write), context(own.id))).status).toBe(409)
      expect((await documents.POST(request(path + "/documents", "POST", write), ctx)).status).toBe(400)
      const validDraft = { clientDraftId: randomUUID(), title: "draft", content: "overwritten" }
      expect((await documents.POST(request(path + "/documents", "POST", validDraft), ctx)).status).toBe(404)
      for (const id of [own.id, other.id]) {
        const updated = await document.PATCH(request(path + "/documents/" + doc.id, "PATCH", { baseVersion: 1, content: "overwritten" }), {
          params: Promise.resolve({ id, docId: doc.id }),
        })
        expect(updated.status).toBe(404)
      }
      const deniedSubmission = request("agent/jobs", "POST", {
        ...input, conversationId: other.id, assistantMessageId: randomUUID(),
      })
      deniedSubmission.headers.set("X-Scholar-Reservation", confirmation)
      expect((await jobs.POST(deniedSubmission)).status).toBe(404)
      const job = "agent/jobs/" + waiting.id
      expect((await status.GET(request(job), context(waiting.id))).status).toBe(404)
      expect((await stream.GET(request(job + "/stream"), context(waiting.id))).status).toBe(404)
      expect((await cancel.POST(request(job + "/cancel", "POST"), context(waiting.id))).status).toBe(404)
      expect((await resume.POST(request("agent/jobs/" + failed.id + "/resume", "POST"), context(failed.id))).status).toBe(404)
      const poll = () => approval.GET(request("agent/intervention?sessionId=" + waiting.id))
      expect(await (await poll()).json()).toEqual({ pending: false })
      for (const jobId of [waiting.id, undefined]) {
        const body = { jobId, sessionId: waiting.id, nodeId: "peer-r3", userId: b, action: "approve" }
        expect((await approval.POST(request("agent/intervention", "POST", body))).status).toBe(404)
      }
      expect(actor.after).not.toHaveBeenCalled()
      const prefs = await settings.GET(request("settings?userId=" + b))
      expect(await prefs.json()).toMatchObject({ userId: a, theme: "dark" })
      const changed = await settings.PATCH(request("settings", "PATCH", { userId: b, theme: "dark" }))
      expect(await changed.json()).toMatchObject({ userId: a })
      const balance = await metrics.GET(request("user/billing-metrics?userId=" + b))
      expect(await balance.json()).toMatchObject({ credits: { balanceMicroUsd: "5000000" } })
      expect((await checkout.POST(request("billing/checkout", "POST", { userId: b }))).status).toBe(201)
      expect(actor.checkout).toHaveBeenCalledWith(expect.objectContaining({ userId: a }))

      expect(await prisma.userBilling.findUnique({ where: { userId: b } })).toEqual(account)
      expect(await prisma.billingLedger.count({ where: { userId: b } })).toBe(entries)
      expect(await prisma.userSetting.findUnique({ where: { userId: b } })).toEqual(setting)
      expect(await prisma.agentJob.findUnique({ where: { id: waiting.id } })).toMatchObject({
        status: "waiting_approval", eventSequence: 1, executionAttempt: 1,
      })
      expect(await prisma.agentJob.findUnique({ where: { id: failed.id } })).toMatchObject({ status: "error", executionAttempt: 1 })
      actor.id = b
      expect(await (await poll()).json()).toMatchObject({ pending: true, reason: "private" })
      expect(await (await conversation.GET(request(path + "?canvas=1"), ctx)).json()).toMatchObject({
        title: "private", messages: [msg && { id: msg.id, content: "private" }], activeDocument: { id: doc.id, content: "private" },
      })
      expect((await cancel.POST(request(job + "/cancel", "POST"), context(waiting.id))).status).toBe(200)
      expect(await prisma.humanIntervention.findFirst({ where: { jobId: waiting.id } })).toMatchObject({ status: "expired" })
      expect(await prisma.userBilling.findUnique({ where: { userId: b } })).toMatchObject({ heldMicroUsd: 0n })
    } finally {
      await prisma.user.deleteMany({ where: { id: { in: [a, b] } } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 15_000)
})
