import { after } from "next/server"
import { enforceRateLimit } from "@/lib/rate-limit"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { decideApproval, getPendingApproval } from "@/lib/agent-intervention"
import { dispatchAgentJob } from "@/lib/agent-queue"
import { isWorkflowInstructionWithinLimit, normalizeWorkflowNodes } from "@/lib/agent/workflow-node-guard"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited

  const body = await parseJsonBody<Record<string, unknown>>(req)
  if (!body) return jsonError("Invalid body", 400)
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : ""
  const nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : ""
  const action = body.action
  if (!sessionId || !nodeId || (action !== "approve" && action !== "redirect")) {
    return jsonError("Invalid body: sessionId, nodeId, action required", 400)
  }
  if (body.jobId !== undefined && (typeof body.jobId !== "string" || body.jobId.trim() !== sessionId)) {
    return jsonError("Invalid body: sessionId does not match jobId", 400)
  }
  if (body.instruction !== undefined && (typeof body.instruction !== "string" || !isWorkflowInstructionWithinLimit(body.instruction))) {
    return jsonError("Invalid instruction", 400)
  }
  const instruction = typeof body.instruction === "string" ? body.instruction.trim() : undefined
  if (action === "redirect" && !instruction) return jsonError("Instruction required for redirect", 400)
  // Old clients still submit the rendered topology. Validate it, but use only the server plan for pruning.
  if (body.workflowNodes !== undefined && !normalizeWorkflowNodes(body.workflowNodes)) {
    return jsonError("Invalid body: workflowNodes", 400)
  }

  try {
    const result = await decideApproval({ jobId: sessionId, userId, nodeId, action, instruction })
    if (!result) return jsonError("Pending approval not found", 404)
    after(() => dispatchAgentJob(result.job, "resume_job"))
    return jsonOk({ ok: true, nodeId, action, prunedNodes: result.prunedNodes })
  } catch {
    console.error("[agent approval] decision transaction failed")
    return jsonError("Unable to process approval", 500)
  }
}

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const sessionId = new URL(req.url).searchParams.get("sessionId")?.trim()
  if (!sessionId) return jsonError("sessionId required", 400)

  try {
    const pending = await getPendingApproval(sessionId, userId)
    return jsonOk(pending ? {
      pending: true, nodeId: pending.nodeId, reason: pending.reason,
      createdAt: pending.createdAt.getTime(), expiresAt: pending.expiresAt.getTime(),
    } : { pending: false }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    console.error("[agent approval] pending lookup failed")
    return jsonError("Unable to read approval", 500)
  }
}
