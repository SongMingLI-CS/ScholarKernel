import type { NodeProgressPayload, InterventionPendingEvent } from "@/lib/agent/executor-types"
import type { ActiveProviderConfig, ChatHistoryEntry, WorkflowNode } from "@/lib/agent/planner"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"
import type { ScholarDocument } from "@/lib/db-types"
import type { Lang } from "@/store/types"

export type JobSubmission = {
  projectId?: string
  userInput: string
  provider: ActiveProviderConfig
  chatHistory?: ChatHistoryEntry[]
  inference?: { temperature?: number; maxTokens?: number; contextLimit?: number }
  planRetryMessage?: string
  conversationId?: string
  assistantMessageId?: string
  userMessageId?: string
  lang?: Lang
}

export type JobAccepted = {
  jobId: string
  status: "pending" | "running" | "waiting_approval" | "done" | "error" | "cancelled"
  streamUrl: string
}

export type JobResult = {
  citation?: import("@/lib/tools/citation-verifier").CitationSummary
  final: string
  nodes: WorkflowNode[]
  sources: AcademicSearchHit[]
  displayContent?: string
  document?: ScholarDocument
}

export type JobEventPayloads = {
  plan: WorkflowNode[]
  node_patch: { nodeId: string; patch: Partial<WorkflowNode> }
  node_log: { nodeId: string; line: string }
  stream_delta: { directDelta: string } | { progress: NodeProgressPayload }
  stream_complete: { direct: true } | { progress: NodeProgressPayload }
  checkpoint_saved: Record<string, never>
  direct_start: Record<string, never>
  stream_flush: Record<string, never>
  plan_http_error: { message: string }
  sources: AcademicSearchHit[]
  intervention_pending: InterventionPendingEvent
  topology_pruned: WorkflowNode[]
  done: JobResult
  error: { message: string; code?: "cancelled" | "replan"; displayContent?: string }
  heartbeat: null
}

export type JobEventType = keyof JobEventPayloads
export type JobEvent = {
  [Type in JobEventType]: { id: string; seq: number; type: Type; ts: string; payload: JobEventPayloads[Type] }
}[JobEventType]

export const isTerminalJobStatus = (status: JobAccepted["status"]) =>
  status === "done" || status === "error" || status === "cancelled"

export const isTerminalJobEvent = (event: JobEvent) => event.type === "done" || event.type === "error"
