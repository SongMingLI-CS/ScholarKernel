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
