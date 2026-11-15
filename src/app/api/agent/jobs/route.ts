import { resolveUserIdFromRequest } from "@/lib/auth-user"
import {
  completeAgentJob,
  createAgentJob,
  failAgentJob,
  markAgentJobRunning,
  updateAgentJobCheckpoint,
  updateAgentJobPeerReviewCheckpoint,
  updateAgentJobWorkflowTopology,
  type AgentJobCheckpoint,
} from "@/lib/agent-jobs"
import {
  mergePeerReviewCheckpoint,
  parsePeerReviewCheckpoint,
  peerReviewCheckpointToJobPatch,
} from "@/lib/agent/peer-review-checkpoint"
import { runAgentOnServer } from "@/lib/agent-server-run"
import { assertQuotaAvailable, jsonQuotaExceeded, QuotaExceededError } from "@/lib/billing/quota-gate"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { findOwnedConversation } from "@/lib/conversation-access"
import type { ActiveProviderConfig, WorkflowNode } from "@/lib/agent/planner"
import type { AgentExecutorDeps } from "@/lib/agent/executor-types"

type AgentJobBody = {
  userInput?: string
  conversationId?: string
  provider?: ActiveProviderConfig
  chatHistory?: import("@/lib/agent/planner").ChatHistoryEntry[]
  inference?: AgentExecutorDeps["inference"]
  localOnly?: boolean
  planRetryMessage?: string
  runtimeKeys?: AgentExecutorDeps["runtimeKeys"]
}

function isValidProvider(p: unknown): p is ActiveProviderConfig {
  if (!p || typeof p !== "object") return false
  const rec = p as Record<string, unknown>
  return typeof rec.providerId === "string" && typeof rec.model === "string"
}

function mergeNodePatch(nodes: unknown[] | undefined, id: string, patch: Partial<WorkflowNode>): unknown[] {
  const next = Array.isArray(nodes) ? [...nodes] : []
  const index = next.findIndex(
    (node) => node !== null && typeof node === "object" && !Array.isArray(node) && (node as WorkflowNode).id === id
  )
  const current =
    index >= 0 && next[index] !== null && typeof next[index] === "object" && !Array.isArray(next[index])
      ? (next[index] as WorkflowNode)
      : ({ id } as WorkflowNode)
  const metadata = {
    ...(current.metadata && typeof current.metadata === "object" ? current.metadata : {}),
    ...(patch.metadata && typeof patch.metadata === "object" ? patch.metadata : {}),
  }
  const merged = { ...current, ...patch, id, metadata }
  if (index >= 0) next[index] = merged
  else next.push(merged)
  return next
}

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)

  const body = await parseJsonBody<AgentJobBody>(req)
  if (!body?.userInput?.trim() || !isValidProvider(body.provider)) {
    return jsonError("Invalid body: userInput and provider required", 400)
  }
  if (body.conversationId !== undefined && (typeof body.conversationId !== "string" || !body.conversationId.trim())) {
    return jsonError("Invalid conversationId", 400)
  }
  if (body.conversationId && !(await findOwnedConversation(userId, body.conversationId))) {
    return jsonError("Conversation not found", 404)
  }

  try {
    await assertQuotaAvailable(userId)
  } catch (e) {
    if (e instanceof QuotaExceededError) return jsonQuotaExceeded(e.message)
    throw e
  }

  const job = await createAgentJob(userId, {
    userInput: body.userInput.trim(),
    provider: body.provider,
    ...(body.conversationId ? { conversationId: body.conversationId } : {}),
  })

  const origin = new URL(req.url)
  const sourceApiBase = `${origin.protocol}//${origin.host}`
  let pendingCheckpointWrites = Promise.resolve()
  let checkpointWriteError: unknown = null

  const queueCheckpointWrite = (write: () => Promise<unknown>) => {
    pendingCheckpointWrites = pendingCheckpointWrites.then(async () => {
      try {
        await write()
      } catch (error) {
        checkpointWriteError ??= error
        console.error("[POST /api/agent/jobs] checkpoint write failed", error)
      }
    })
  }

  const flushCheckpointWrites = async () => {
    await pendingCheckpointWrites
    if (checkpointWriteError) throw checkpointWriteError
  }

  try {
    await markAgentJobRunning(job.id)
    let jobCheckpoint: AgentJobCheckpoint = {
      phase: "running",
      ...(job.checkpoint && typeof job.checkpoint === "object" ? (job.checkpoint as AgentJobCheckpoint) : {}),
    }
    let peerReviewCheckpoint = parsePeerReviewCheckpoint(jobCheckpoint)

    const result = await runAgentOnServer(
      {
        userId,
        conversationId: body.conversationId,
        userInput: body.userInput.trim(),
        activeProvider: body.provider,
        jobId: job.id,
        interventionSessionId: job.id,
        peerReviewCheckpoint,
        onPeerReviewCheckpoint: (patch) => {
          peerReviewCheckpoint = mergePeerReviewCheckpoint(peerReviewCheckpoint, patch)
          jobCheckpoint = { ...jobCheckpoint, ...peerReviewCheckpointToJobPatch(peerReviewCheckpoint) }
          const snapshot = jobCheckpoint
          queueCheckpointWrite(() => updateAgentJobPeerReviewCheckpoint(job.id, snapshot, patch))
        },
        chatHistory: body.chatHistory,
        inference: body.inference,
        localOnly: body.localOnly,
        planRetryMessage: body.planRetryMessage,
        runtimeKeys: body.runtimeKeys,
        sourceApiBase,
        signal: req.signal,
      },
      {
        onWorkflowPlanned: (nodes) => {
          jobCheckpoint = { ...jobCheckpoint, phase: "planning", nodes }
          const snapshot = jobCheckpoint
          queueCheckpointWrite(() => updateAgentJobCheckpoint(job.id, snapshot))
        },
        onNodePatch: (id, patch) => {
          jobCheckpoint = {
            ...jobCheckpoint,
            phase: "running",
            nodes: mergeNodePatch(jobCheckpoint.nodes, id, patch),
          }
          const snapshot = jobCheckpoint
          queueCheckpointWrite(() => updateAgentJobCheckpoint(job.id, snapshot))
        },
        onInterventionPending: (event) => {
          jobCheckpoint = {
            ...jobCheckpoint,
            phase: "running",
            humanInterventionPending: {
              nodeId: event.nodeId,
              reason: event.reason,
              sessionId: event.sessionId,
              at: Date.now(),
            },
          } as AgentJobCheckpoint & { humanInterventionPending?: unknown }
          const snapshot = jobCheckpoint
          queueCheckpointWrite(() => updateAgentJobCheckpoint(job.id, snapshot))
        },
        onWorkflowTopologyPruned: (nodes) => {
          jobCheckpoint = { ...jobCheckpoint, phase: "running", nodes }
          const snapshot = jobCheckpoint
          queueCheckpointWrite(() => updateAgentJobWorkflowTopology(job.id, nodes, snapshot))
        },
      }
    )
    await flushCheckpointWrites()
    const done = await completeAgentJob(job.id, result)
    return jsonOk(done)
  } catch (e) {
    await pendingCheckpointWrites
    const failed = await failAgentJob(job.id, e, { phase: "error" })
    console.error("[POST /api/agent/jobs]", e)
    return jsonOk(failed, { status: 500 })
  }
}
