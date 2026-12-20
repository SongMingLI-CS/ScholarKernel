import { reservationFor, reservationHeader } from "../reservation"
import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({ userId: "", after: vi.fn() }))
vi.mock("@/lib/agent-queue", () => ({ canDispatchAgentJobs: () => true, dispatchAgentJob: vi.fn() }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: fixture.userId } }) }))
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: fixture.after }))

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("admits exactly one of ten hosted submissions and settles the ledger once", async () => {
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
  fixture.userId = randomUUID()
  const { prisma } = await import("@/lib/prisma")
  const { POST } = await import("@/app/api/agent/jobs/route")
  const { estimateJobCredits, creditBalance } = await import("@/lib/billing/ledger")
  const { claimAgentJob, finishAgentJob } = await import("@/lib/agent-job-store")
  const { recordTokenUsage } = await import("@/lib/billing/token-audit")
  const userId = fixture.userId
  await prisma.user.create({ data: { id: userId } })
  try {
    const input = { userInput: "hello", provider: { providerId: "openai", model: "gpt-4o" } }
    const estimate = estimateJobCredits(input.provider.model, 8195)
    await creditBalance({ userId, amountMicroUsd: estimate, idempotencyKey: `grant:${userId}`, type: "grant" })
    const quote = reservationFor(input.userInput, { ...input.provider, providerId: "openai" }, {}, 1)
    expect(quote.heldMicroUsd).toBe(String(estimate))
    for (const value of ["", "wrong", reservationHeader({ ...quote, heldMicroUsd: "1" })]) {
      const preview = await POST(new Request("https://example.test/api/agent/jobs", {
        method: "POST", body: JSON.stringify(input), headers: { "Idempotency-Key": "first", "X-Scholar-Reservation": value },
      }))
      expect(preview.status).toBe(428)
      expect(preview.headers.get("cache-control")).toContain("no-store")
      expect(await preview.json()).toMatchObject({ reservation: quote })
    }
    expect(await prisma.agentJob.count({ where: { userId } })).toBe(0)
    expect(await prisma.billingLedger.count({ where: { userId, type: "reserve" } })).toBe(0)
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => POST(new Request("https://example.test/api/agent/jobs", {
      method: "POST", body: JSON.stringify(input), headers: { "Idempotency-Key": String(i), "X-Scholar-Reservation": reservationHeader(quote) },
    }))))
    expect(results.filter(res => res.status === 202)).toHaveLength(1)
    expect(results.filter(res => res.status === 402)).toHaveLength(9)
    expect(fixture.after).toHaveBeenCalledOnce()
    const { jobId } = await results.find(res => res.status === 202)!.json()
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
      balanceMicroUsd: estimate, heldMicroUsd: estimate,
    })
    await claimAgentJob(jobId, 1)
    const usage = { userId, jobId, executionAttempt: 1, idempotencyKey: `usage:${jobId}`, modelUsed: "gpt-4o", inputTokens: 100, outputTokens: 50 }
    await Promise.all([recordTokenUsage(usage), recordTokenUsage(usage)])
    await finishAgentJob(jobId, { final: "done", nodes: [], sources: [] }, 1)
    await finishAgentJob(jobId, { final: "duplicate", nodes: [], sources: [] }, 1)
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
      balanceMicroUsd: estimate - 750n, heldMicroUsd: 0n, tokenUsed: 150,
    })
    const entries = await prisma.billingLedger.findMany({ where: { userId } })
    expect(entries.map(entry => entry.type).sort()).toEqual(["grant", "reserve", "settle"])
    expect(entries.reduce((sum, entry) => sum + entry.amountMicroUsd, 0n)).toBe(estimate - 750n)
    expect(entries.reduce((sum, entry) => sum + entry.heldDeltaMicroUsd, 0n)).toBe(0n)
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    vi.unstubAllEnvs()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("refunds cancellation and charges late usage only once", async () => {
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
  const { prisma } = await import("@/lib/prisma")
  const { creditBalance } = await import("@/lib/billing/ledger")
  const { submitAgentJob, cancelAgentJob, claimAgentJob } = await import("@/lib/agent-job-store")
  const { recordTokenUsage } = await import("@/lib/billing/token-audit")
  const userId = randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    await creditBalance({ userId, amountMicroUsd: 1_000_000n, idempotencyKey: `grant:${userId}`, type: "grant" })
    const input = { userInput: "hello", provider: { providerId: "openai" as const, model: "gpt-4o" } }
    const job = await submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
    await claimAgentJob(job.id)
    await cancelAgentJob(job.id, userId)
    await cancelAgentJob(job.id, userId)
    const usage = { userId, jobId: job.id, executionAttempt: 1, idempotencyKey: `late:${job.id}`, modelUsed: "gpt-4o", inputTokens: 40, outputTokens: 10 }
    await recordTokenUsage(usage)
    await recordTokenUsage(usage)
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({ heldMicroUsd: 0n, balanceMicroUsd: 999800n })
    const entries = await prisma.billingLedger.findMany({ where: { jobId: job.id } })
    expect(entries.map(entry => entry.type).sort()).toEqual(["refund", "reserve", "settle"])
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    vi.unstubAllEnvs()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("credits a paid Checkout Session once across distinct Stripe deliveries and enforces an append-only ledger", async () => {
  const { prisma } = await import("@/lib/prisma")
  const { recordPaymentTopup } = await import("@/lib/billing/ledger")
  const userId = randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    const payment = { provider: "stripe" as const, sessionId: `cs_fixture_${userId}`, userId, amountMicroUsd: 5_000_000n }
    const first = { ...payment, eventId: `evt_complete_${userId}` }
    const second = { ...payment, eventId: `evt_async_${userId}` }
    await Promise.all([recordPaymentTopup(first), recordPaymentTopup(second), recordPaymentTopup(first)])
    expect(await prisma.billingWebhookEvent.count({ where: { eventId: { in: [first.eventId, second.eventId] } } })).toBe(2)
    const entries = await prisma.billingLedger.findMany({ where: { userId } })
    expect(entries).toEqual([expect.objectContaining({ type: "topup", amountMicroUsd: 5_000_000n })])
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({ balanceMicroUsd: 5_000_000n })
    await expect(prisma.billingLedger.update({ where: { id: entries[0]!.id }, data: { amountMicroUsd: 0n } })).rejects.toThrow()
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("expires abandoned holds and charges a fresh hold on resume without double-settling the prior attempt", async () => {
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
  const { prisma } = await import("@/lib/prisma")
  const { creditBalance, estimateJobCredits } = await import("@/lib/billing/ledger")
  const { submitAgentJob, resumeAgentJob, claimAgentJob, failStreamJob, finishAgentJob } = await import("@/lib/agent-job-store")
  const { recordTokenUsage } = await import("@/lib/billing/token-audit")
  const userId = randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    const input = { userInput: "hello", provider: { providerId: "openai" as const, model: "gpt-4o" } }
    const estimate = estimateJobCredits(input.provider.model, 8195)
    await creditBalance({ userId, amountMicroUsd: estimate * 2n, idempotencyKey: `grant:${userId}`, type: "grant" })
    const abandoned = await submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
    await prisma.agentJob.update({ where: { id: abandoned.id }, data: { executionDeadline: new Date(0) } })
    const job = await submitAgentJob(userId, input, null, reservationHeader(reservationFor(input.userInput, input.provider, {}, 1)))
    expect(await prisma.billingLedger.findFirst({ where: { jobId: abandoned.id, type: "expire" } })).toMatchObject({
      amountMicroUsd: 0n, heldDeltaMicroUsd: -estimate,
    })
    await claimAgentJob(job.id, 1)
    await recordTokenUsage({
      userId, jobId: job.id, executionAttempt: 1, idempotencyKey: `usage-one:${job.id}`,
      modelUsed: "gpt-4o", inputTokens: 40, outputTokens: 10,
    })
    await failStreamJob(job.id, "fixture failure", 1)
    const confirm = (n: number) => reservationHeader(reservationFor(input.userInput, input.provider, {}, n))
    await expect(resumeAgentJob(job.id, userId, 1, confirm(1))).rejects.toThrow("ReservationRequired")
    expect(await prisma.billingLedger.count({ where: { jobId: job.id, type: "reserve" } })).toBe(1)
    await resumeAgentJob(job.id, userId, 1, confirm(2))
    await claimAgentJob(job.id, 2)
    await finishAgentJob(job.id, { final: "reused steps", nodes: [], sources: [] }, 2)
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({
      heldMicroUsd: 0n, balanceMicroUsd: estimate * 2n - 200n,
    })
    const settlements = await prisma.billingLedger.findMany({ where: { jobId: job.id, type: "settle" }, orderBy: { executionAttempt: "asc" } })
    expect(settlements.map(row => row.amountMicroUsd)).toEqual([-200n, 0n])
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    vi.unstubAllEnvs()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("disables unapproved paid admissions without changing previously accepted work", async () => {
  const { prisma } = await import("@/lib/prisma")
  const { submitAgentJob, cancelAgentJob } = await import("@/lib/agent-job-store")
  const { creditBalance } = await import("@/lib/billing/ledger")
  const userId = randomUUID()
  const request = { userInput: "test", provider: { providerId: "openai" as const, model: "gpt-4o-mini" } }
  await prisma.user.create({ data: { id: userId } })
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  try {
    await creditBalance({ userId, idempotencyKey: randomUUID(), type: "grant", amountMicroUsd: 1000000n })
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "")
    await expect(submitAgentJob(userId, request, "one")).rejects.toMatchObject({ status: 503 })
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "1")
    await expect(submitAgentJob(userId, { ...request, provider: { ...request.provider, model: "gpt-4o-modified" } }, "one"))
      .rejects.toMatchObject({ status: 422 })
    expect(await prisma.agentJob.count({ where: { userId } })).toBe(0)
    const accepted = await submitAgentJob(userId, request, "one", reservationHeader(reservationFor(request.userInput, request.provider, {}, 1)))
    vi.stubEnv("SCHOLAR_HOSTED_CHARGES_APPROVED", "")
    expect((await submitAgentJob(userId, request, "one")).id).toBe(accepted.id)
    await cancelAgentJob(accepted.id, userId)
    expect(await prisma.userBilling.findUnique({ where: { userId } })).toMatchObject({ heldMicroUsd: 0n })
  } finally {
    vi.unstubAllEnvs()
    await prisma.user.delete({ where: { id: userId } })
    await prisma.$disconnect()
  }
})
