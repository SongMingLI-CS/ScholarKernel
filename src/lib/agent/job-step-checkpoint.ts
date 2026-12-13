import type { InterventionPendingEvent } from "@/lib/agent/human-intervention-gate"
import type { WorkflowNode } from "@/lib/agent/planner"

export type JobStepUpdate = {
  stepKey: string
  nodeType: string
} & (
  | { status: "running"; input?: unknown }
  | { status: "done"; output: unknown }
  | { status: "error"; errorMessage: string }
)

export type WorkflowCheckpoint = {
  nodes?: WorkflowNode[]
  completed: ReadonlyMap<string, unknown>
  save: (step: JobStepUpdate) => Promise<void>
}

export const workflowStepKey = (node: WorkflowNode) => `${node.type}:${node.id}`

export class JobCheckpointWriteError extends Error {
  constructor() { super("AgentJobCheckpointWriteFailed") }
}

/** Nonterminal control transfer. The runner persists the question after draining preceding events. */
export class JobAwaitingApproval extends Error {
  constructor(readonly stepKey: string, readonly event: InterventionPendingEvent) {
    super("AgentJobWaitingApproval")
  }
}
