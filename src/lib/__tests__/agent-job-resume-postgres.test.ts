import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"

const review = vi.hoisted(() => vi.fn())
vi.mock("@/auth", () => ({ auth: vi.fn() }))
vi.mock("@/lib/agent/peer-review-runner", async original => {
  const actual = await original<typeof import("@/lib/agent/peer-review-runner")>()
  return {
    ...actual,
    executePeerReviewGroup: (input: Parameters<typeof actual.executePeerReviewGroup>[0]) =>
      actual.executePeerReviewGroup({ ...input, generateReview: review, generateDebate: async () => "debate" }),
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("reuses a paid reviewer after concurrent resume requests on PostgreSQL", async () => {
  const { prisma } = await import("@/lib/prisma")
  const { AgentExecutor } = await import("@/lib/agent-executor")
  const { buildPeerReviewWorkflowNodes } = await import("@/lib/agent/planner")
  const { submitAgentJob, resumeAgentJob, readJobEvents } = await import("@/lib/agent-job-store")
  const { executeAgentJob } = await import("@/lib/agent-job-runner")
  const gate = await import("@/lib/agent-intervention")
  const planner = vi.spyOn(AgentExecutor.prototype, "plan").mockResolvedValue(buildPeerReviewWorkflowNodes())
  const userId = "wp02-" + randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    const conversation = await prisma.conversation.create({ data: { userId } })
    const job = await submitAgentJob(userId, {
      userInput: "Please peer review this abstract and methodology",
      provider: { providerId: "openai", model: "mock" },
      conversationId: conversation.id, assistantMessageId: randomUUID(), userMessageId: randomUUID(),
    }, "resume-fixture")
    let willFail = true
    review.mockImplementation(async ({ personaId }: { personaId: string }) => {
      if (personaId === "innovation_scout" && willFail) throw new Error("Synthetic rate limit")
      return personaId === "area_chair" ? "## Summary\nFinal methods assessment" : "Review complete"
    })
    await executeAgentJob(job.id)
    const row = await prisma.agentJob.findUniqueOrThrow({ where: { id: job.id } })
    expect(row.status).toBe("error")
    const initialSteps = await prisma.agentJobStep.findMany({ where: { jobId: job.id }, orderBy: { stepKey: "asc" } })
    expect(initialSteps).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepKey: "peer_review:r1", status: "done", attempt: 1, version: 2 }),
      expect.objectContaining({ stepKey: "peer_review:r2", status: "error", attempt: 1, version: 2 }),
    ]))
    await expect(resumeAgentJob(job.id, "another-user")).resolves.toBeNull()
    await prisma.userBilling.update({ where: { userId }, data: { tokenQuota: 0 } })
    await expect(resumeAgentJob(job.id, userId)).rejects.toMatchObject({ code: 402 })
    expect(await prisma.agentJob.findUnique({ where: { id: job.id } })).toMatchObject({ status: "error", quotaHoldTokens: 0 })
    await prisma.userBilling.update({ where: { userId }, data: { tokenQuota: 500000 } })
    const accepted = await Promise.allSettled([resumeAgentJob(job.id, userId), resumeAgentJob(job.id, userId)])
    expect(accepted.map(x => x.status).sort()).toEqual(["fulfilled", "rejected"])
    willFail = false
    review.mockClear()
    const artifactId = `agent-${job.id}`
    await prisma.document.create({ data: { id: artifactId, conversationId: conversation.id, title: "Existing Canvas", content: "Edited before retry" } })
    await executeAgentJob(job.id, 2)
    await expect(prisma.agentJob.findUniqueOrThrow({ where: { id: job.id } })).resolves.toMatchObject({
      status: "waiting_approval", executionAttempt: 2, quotaHoldTokens: expect.any(Number),
    })
    await expect(gate.getPendingApproval(job.id, "another-user")).resolves.toBeNull()
    const pending = await gate.getPendingApproval(job.id, userId)
    expect(pending).toMatchObject({ status: "pending", nodeId: "peer-r3" })
    const legacy = { jobId: job.id, userId, nodeId: pending!.nodeId, action: "approve" as const }
    const decision = { ...legacy, approvalId: pending!.id, attempt: pending!.attempt }
    await expect(gate.decideApproval(legacy)).resolves.toBeNull()
    await expect(gate.decideApproval({ ...decision, attempt: 1 })).resolves.toBeNull()
    await expect(gate.decideApproval({ ...decision, approvalId: "stale" })).resolves.toBeNull()
    await expect(gate.decideApproval({ ...decision, userId: "another-user" })).resolves.toBeNull()
    await expect(gate.decideApproval({ ...decision, nodeId: "wrong" })).resolves.toBeNull()
    const approvals = await Promise.all([gate.decideApproval(decision), gate.decideApproval(decision)])
    expect(approvals.filter(Boolean)).toHaveLength(1)
    expect(await gate.getPendingApproval(job.id, userId)).toBeNull()
    const dispatch = approvals.find(Boolean)!.job
    await executeAgentJob(job.id, 2, dispatch.eventSequence, dispatch.workerGeneration)
    await expect(prisma.agentJob.findUnique({ where: { id: job.id } })).resolves.toMatchObject({ status: "done", executionAttempt: 2, quotaHoldTokens: 0 })
    expect(planner).toHaveBeenCalledTimes(1)
    expect(review.mock.calls.map(([arg]) => arg.personaId)).toEqual(["innovation_scout", "area_chair"])
    expect(await prisma.message.count({ where: { conversationId: conversation.id } })).toBe(2)
    expect(await prisma.document.count({ where: { conversationId: conversation.id } })).toBe(2)
    await expect(prisma.document.findUnique({ where: { id: artifactId } })).resolves.toMatchObject({
      content: "Edited before retry", title: "Existing Canvas",
    })
    const publication = await prisma.document.findFirstOrThrow({ where: {
      conversationId: conversation.id, id: { not: artifactId },
    } })
    expect(publication.content).toContain("Final methods assessment")
    await expect(prisma.message.findFirst({ where: { conversationId: conversation.id, role: "assistant" } })).resolves.toMatchObject({
      metadata: { canvas: { documentId: publication.id, generatedVersion: 1 } },
    })
    const completed = await prisma.agentJobStep.findMany({ where: { jobId: job.id, status: "done" } })
    expect(completed).toEqual(expect.arrayContaining([
      expect.objectContaining({ stepKey: "peer_review:r1", attempt: 1, version: 2 }),
      expect.objectContaining({ stepKey: "peer_review:r2", attempt: 2, version: 4 }),
      expect.objectContaining({ stepKey: "peer_review:decision", attempt: 2, status: "done" }),
    ]))
    const events = await readJobEvents(job.id, row.eventSequence)
    expect(events.at(-1)).toMatchObject({ type: "done" })
    expect(events.every(event => event.type !== "error")).toBe(true)
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("rejects competing versions and fences writes from an older attempt", async () => {
  const { prisma } = await import("@/lib/prisma")
  const { submitAgentJob, claimAgentJob, upsertJobStepWithVersion, failStreamJob, resumeAgentJob } =
    await import("@/lib/agent-job-store")
  const userId = "wp02-cas-" + randomUUID()
  await prisma.user.create({ data: { id: userId } })
  try {
    const job = await submitAgentJob(userId, {
      userInput: "Extract evidence", provider: { providerId: "openai", model: "mock" },
    }, null)
    await claimAgentJob(job.id, 1)
    const step = { stepKey: "research:research-1", nodeType: "research" }
    await expect(upsertJobStepWithVersion(job.id, 1, null, { ...step, status: "running" })).resolves.toBe(1)
    const writes = await Promise.all([
      upsertJobStepWithVersion(job.id, 1, 1, { ...step, status: "done", output: { winner: "first" } }),
      upsertJobStepWithVersion(job.id, 1, 1, { ...step, status: "done", output: { winner: "second" } }),
    ])
    expect(writes.filter(version => version === 2)).toHaveLength(1)
    expect(writes.filter(version => version === null)).toHaveLength(1)

    await failStreamJob(job.id, "fixture", 1)
    await resumeAgentJob(job.id, userId)
    await claimAgentJob(job.id, 2)
    await expect(upsertJobStepWithVersion(job.id, 1, null, { stepKey: "stale", nodeType: "reasoning", status: "running" })).resolves.toBeNull()
    await expect(failStreamJob(job.id, "stale failure", 1)).resolves.toBeNull()
    await expect(upsertJobStepWithVersion(job.id, 2, 2, { ...step, status: "running" })).resolves.toBeNull()
    const rows = await prisma.agentJobStep.findMany({ where: { jobId: job.id } })
    expect(rows).toEqual([expect.objectContaining({ status: "done", attempt: 1, version: 2, output: { winner: writes[0] === 2 ? "first" : "second" } })])
    await expect(prisma.agentJob.findUniqueOrThrow({ where: { id: job.id } })).resolves.toMatchObject({ status: "running", executionAttempt: 2 })
    await failStreamJob(job.id, "second failure", 2)
    await expect(resumeAgentJob(job.id, userId, 1)).rejects.toMatchObject({ status: 409 })
    await expect(prisma.agentJob.findUniqueOrThrow({ where: { id: job.id } })).resolves.toMatchObject({
      status: "error", executionAttempt: 2, quotaHoldTokens: 0,
    })
    await expect(resumeAgentJob(job.id, userId, 2)).resolves.toMatchObject({ executionAttempt: 3 })
  } finally {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  }
})
