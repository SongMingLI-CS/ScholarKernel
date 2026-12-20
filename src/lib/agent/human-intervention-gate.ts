import type { WorkflowNode } from "@/lib/agent/planner"

export type HumanInterventionDecision =
  | { action: "approve" }
  | { action: "redirect"; instruction: string; prunedNodes?: WorkflowNode[] }

export type InterventionPendingEvent = {
  approvalId?: string
  attempt?: number
  nodeId: string
  status: "pending_approval"
  reason: string
  sessionId: string
}

type PendingGate = {
  nodeId: string
  reason: string
  resolve: (decision: HumanInterventionDecision) => void
  reject: (err: Error) => void
  createdAt: number
  ownerId?: string
}

// Browser-only local Ollama runs have no server job. Server workers persist questions in PostgreSQL.
const gates = new Map<string, PendingGate>()

/** Used only by the local executor and its in-tab panel. */
export function waitForHumanIntervention(
  sessionId: string,
  nodeId: string,
  reason: string,
  signal?: AbortSignal,
  ownerId?: string
): Promise<HumanInterventionDecision> {
  if (signal?.aborted) return Promise.reject(new Error("InterventionAborted"))
  if (!sessionId.trim()) {
    return Promise.resolve({ action: "approve" })
  }

  if (gates.has(sessionId)) {
    return Promise.reject(new Error(`InterventionSessionBusy:${sessionId}`))
  }

  return new Promise<HumanInterventionDecision>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort)
    const gate: PendingGate = {
      nodeId,
      reason,
      createdAt: Date.now(),
      ownerId,
      resolve: (decision) => { cleanup(); resolve(decision) },
      reject: (error) => { cleanup(); reject(error) },
    }
    gates.set(sessionId, gate)

    const onAbort = () => {
      gates.delete(sessionId)
      gate.reject(new Error("InterventionAborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * 归属判定：门记录了属主时必须与请求者一致；未记录属主则不设限。
 * 注意**不能**在拒绝时删除门 —— 拒绝只是「这次不给你」，断点仍在等合法属主。
 */
function isOwnedBy(gate: PendingGate, requesterId: string | undefined): boolean {
  if (!gate.ownerId) return true
  return gate.ownerId === requesterId
}

export function resolveHumanInterventionSession(
  sessionId: string,
  decision: HumanInterventionDecision,
  requesterId?: string
): { ok: true; nodeId: string } | { ok: false; error: string } {
  const gate = gates.get(sessionId)
  if (!gate) return { ok: false, error: "InterventionSessionNotFound" }
  if (!isOwnedBy(gate, requesterId)) {
    return { ok: false, error: "InterventionSessionForbidden" }
  }
  gates.delete(sessionId)
  gate.resolve(decision)
  return { ok: true, nodeId: gate.nodeId }
}

export function getPendingIntervention(
  sessionId: string,
  requesterId?: string
): Omit<PendingGate, "resolve" | "reject"> | null {
  const gate = gates.get(sessionId)
  if (!gate) return null
  if (!isOwnedBy(gate, requesterId)) return null
  return { nodeId: gate.nodeId, reason: gate.reason, createdAt: gate.createdAt, ownerId: gate.ownerId }
}

export function cancelHumanInterventionSession(sessionId: string, err?: Error) {
  const gate = gates.get(sessionId)
  if (!gate) return
  gates.delete(sessionId)
  gate.reject(err ?? new Error("InterventionCancelled"))
}

/** 测试专用：清空全局 gate 表。 */
export function resetHumanInterventionGatesForTests() {
  for (const [, gate] of gates) {
    gate.reject(new Error("InterventionReset"))
  }
  gates.clear()
}
