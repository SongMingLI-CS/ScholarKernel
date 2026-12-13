import { withPersonalOrganization } from "@/lib/auth/tenant"
import { lockWorkerLease } from "@/lib/agent-job-lease"
import { EXECUTION_WINDOW_MS } from "@/lib/agent-job-store"
import type { InterventionPendingEvent } from "@/lib/agent/human-intervention-gate"
import { normalizeWorkflowNodes } from "@/lib/agent/workflow-node-guard"
import { pruneWorkflowAfterHumanIntervention } from "@/lib/agent/human-intervention-pruning"
import type { JobEvent } from "@/lib/agent-job-protocol"
import type { Prisma } from "../../generated/prisma/client"

function approvalTtl() {
  const ms = Number(process.env.AGENT_APPROVAL_TTL_MS)
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 30 * 86_400_000 ? ms : 86_400_000
}

/** The state, outstanding question and SSE frame must become visible together. */
export async function suspendForApproval(
  jobId: string, userId: string, attempt: number, stepKey: string, event: InterventionPendingEvent, workerGeneration = 0,
): Promise<JobEvent | null> {
  return withPersonalOrganization(userId, async tx => {
    if (!await lockWorkerLease(tx, jobId, attempt, workerGeneration)) return null
    const now = new Date()
    const expiresAt = new Date(now.getTime() + approvalTtl())
    const [job] = await tx.agentJob.updateManyAndReturn({
      where: { id: jobId, userId, executionAttempt: attempt, workerGeneration, status: "running" },
      data: { status: "waiting_approval", workerLeaseUntil: null, executionDeadline: expiresAt, eventSequence: { increment: 1 } },
      select: { eventSequence: true },
    })
    if (!job) return null
    await tx.humanIntervention.create({
      data: { jobId, userId, attempt, stepKey, nodeId: event.nodeId, reason: event.reason, expiresAt },
    })
    const frame = await tx.agentJobEvent.create({
      data: { jobId, seq: job.eventSequence, type: "intervention_pending", payload: event },
    })
    return { id: String(frame.seq), seq: frame.seq, type: "intervention_pending", payload: event, ts: frame.createdAt.toISOString() }
  })
}

export function getPendingApproval(jobId: string, userId: string) {
  return withPersonalOrganization(userId, tx => tx.humanIntervention.findFirst({
    where: { jobId, userId, status: "pending", expiresAt: { gt: new Date() }, job: { userId, status: "waiting_approval" } },
    select: { nodeId: true, status: true, reason: true, createdAt: true, expiresAt: true },
  }))
}

type Approval = {
  jobId: string
  userId: string
  nodeId: string
  action: "approve" | "redirect"
  instruction?: string
}

/** Keep the original billing hold and attempt. A concurrent cancel/expiry wins or loses on the same job row. */
export async function decideApproval(input: Approval) {
  const { jobId, userId, nodeId, action } = input
  const instruction = action === "redirect" ? input.instruction?.trim() : undefined
  if (action === "redirect" && !instruction) return null
  return withPersonalOrganization(userId, async tx => {
    const now = new Date()
    const pending = await tx.humanIntervention.findFirst({
      where: { jobId, userId, nodeId, status: "pending", expiresAt: { gt: now } },
    })
    if (!pending) return null
    const [job] = await tx.agentJob.updateManyAndReturn({
      where: { id: jobId, userId, executionAttempt: pending.attempt, status: "waiting_approval", executionDeadline: { gt: now } },
      data: { status: "pending", workerGeneration: { increment: 1 }, executionDeadline: new Date(now.getTime() + EXECUTION_WINDOW_MS) },
      select: { id: true, executionAttempt: true, eventSequence: true, workerGeneration: true },
    })
    if (!job) return null
    await tx.humanIntervention.update({
      where: { id: pending.id, status: "pending" },
      data: { status: instruction ? "redirected" : "approved", instruction, resolvedAt: now },
    })
    // Only the worker's persisted plan can define the topology. Never trust client-supplied workflow nodes.
    let output: Prisma.InputJsonValue = {}
    let prunedNodes = null
    if (instruction) {
      const plan = await tx.agentJobStep.findUnique({ where: { jobId_stepKey: { jobId, stepKey: "plan" } } })
      const nodes = normalizeWorkflowNodes(plan?.output)
      if (!nodes?.some(node => node.id === nodeId)) throw new Error("ApprovalPlanUnavailable")
      const topology = pruneWorkflowAfterHumanIntervention({ nodes, breakpointNodeId: nodeId, instruction })
      prunedNodes = topology.nodes
      output = JSON.parse(JSON.stringify({ instruction, topology })) as Prisma.InputJsonValue
    }
    const step = {
      jobId, stepKey: pending.stepKey, nodeType: "peer_review", attempt: pending.attempt, workerGeneration: job.workerGeneration,
      status: "done" as const, input: { nodeId }, output, startedAt: pending.createdAt, finishedAt: now,
      durationMs: Math.min(2_147_483_647, Math.max(0, now.getTime() - pending.createdAt.getTime())),
    }
    await tx.agentJobStep.upsert({
      where: { jobId_stepKey: { jobId, stepKey: pending.stepKey } },
      create: step,
      update: { ...step, errorMessage: null, version: { increment: 1 } },
    })
    return { job, prunedNodes }
  })
}
