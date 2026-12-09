import { prisma } from "@/lib/prisma"
import { decryptFromStorage } from "@/lib/crypto-server"
import { runtimeKeysFromEnv } from "@/lib/agent/llm-utils"
import { runAgentOnServer } from "@/lib/agent-server-run"
import { isHostedMode } from "@/lib/deployment-mode"
import { WorkflowPlanParseError, type WorkflowNode } from "@/lib/agent/planner"
import { mergePeerReviewCheckpoint } from "@/lib/agent/peer-review-checkpoint"
import { claimAgentJob, failStreamJob, finishAgentJob, getStreamJobStatus, writeJobEvent } from "@/lib/agent-job-store"
import { jobEventBus } from "@/lib/job-event-bus"
import type { AgentExecutorDeps, AgentExecutorHooks } from "@/lib/agent/executor-types"
import type { JobEventPayloads, JobSubmission } from "@/lib/agent-job-protocol"
import type { PeerReviewCheckpointData } from "@/lib/agent/peer-review-checkpoint"

const state = globalThis as typeof globalThis & { scholarJobControllers?: Map<string, AbortController> }
const controllers = state.scholarJobControllers ??= new Map()

export function abortExecutingJob(id: string) {
  controllers.get(id)?.abort()
}

async function storedRuntimeKeys(userId: string): Promise<AgentExecutorDeps["runtimeKeys"]> {
  if (isHostedMode()) return undefined
  const setting = await prisma.userSetting.findUnique({ where: { userId }, select: { runtimeKeys: true } })
  if (!setting?.runtimeKeys) return undefined
  const decoded: unknown = JSON.parse(decryptFromStorage(setting.runtimeKeys))
  if (!decoded || typeof decoded !== "object") throw new Error("StoredRuntimeKeysUnreadable")
  const record = decoded as Record<string, unknown>
  const allowed = runtimeKeysFromEnv()
  const keys = Object.entries(record).filter(([key, value]) =>
    Object.hasOwn(allowed, key) && typeof value === "string")
  return Object.fromEntries(keys)
}

type ProgressEvent = Exclude<keyof JobEventPayloads, "done" | "error" | "heartbeat">

export async function executeAgentJob(id: string) {
  let controller: AbortController | undefined
  let monitor: ReturnType<typeof setInterval> | undefined
  let writes = Promise.resolve()
  const bus = jobEventBus()

  try {
    const job = await claimAgentJob(id)
    if (!job?.userId || job.status !== "running") return
    const run = job.runConfig as Omit<JobSubmission, "userInput" | "provider">
    const provider = job.provider as JobSubmission["provider"]
    const hosted = isHostedMode()
    const upstream = provider.providerId === "ollama" ? process.env.AGENT_OLLAMA_BASE_URL : undefined
    if (hosted && provider.providerId === "ollama" && !upstream) throw new Error("ServerOllamaNotConfigured")
    const runtimeKeys = await storedRuntimeKeys(job.userId)
    const secrets = [...new Set([...Object.values(runtimeKeysFromEnv()), ...Object.values(runtimeKeys ?? {})])]
      .filter(value => Boolean(value?.trim()))
      .sort((a, b) => b.length - a.length)
    const redactText = (text: string) => secrets.reduce((safe, secret) => safe.replaceAll(secret, "[redacted]"), text)
    const redact = <T extends object>(payload: T): T =>
      JSON.parse(JSON.stringify(payload, (_key, value: unknown) =>
        typeof value === "string" ? redactText(value) : value)) as T

    const active = new AbortController()
    controller = active
    controllers.set(id, active)

    let polling = false
    monitor = setInterval(() => {
      if (polling || active.signal.aborted) return
      polling = true
      void getStreamJobStatus(id).then((current) => {
        if (current?.status !== "running") active.abort()
      }).catch(() => {
        console.error("[agent job] state polling failed")
        active.abort()
      }).finally(() => { polling = false })
    }, 500)
    const remainingMs = Math.max(1, (job.executionDeadline?.getTime() ?? Date.now()) - Date.now())
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(remainingMs)])

    let nodes: WorkflowNode[] = []
    let peerReview: PeerReviewCheckpointData | null = null
    let pending: JobEventPayloads["intervention_pending"] | null = null
    let directSoFar = ""
    const push = <Type extends ProgressEvent>(type: Type, payload: JobEventPayloads[Type], save = false) => {
      const snapshot = save ? redact({ phase: "running", nodes, peerReview, humanInterventionPending: pending }) : undefined
      const safe = redact(payload)
      writes = writes.then(async () => {
        if (signal.aborted) return
        const event = await writeJobEvent(id, type, safe, snapshot)
        if (!event) { active.abort(); return }
        await bus.publish(id, event)
      })
      // The runner observes the same rejection at finalization.
      void writes.catch(() => active.abort())
      return writes
    }

    const hooks: AgentExecutorHooks = {
      onWorkflowPlanned: (plan) => { nodes = plan; void push("plan", nodes, true) },
      onNodePatch: (nodeId, patch) => {
        nodes = nodes.map(node => node.id === nodeId ? { ...node, ...patch, metadata: { ...node.metadata, ...patch.metadata } } : node)
        if (pending?.nodeId === nodeId && patch.status && patch.status !== "pending_approval") pending = null
        void push("node_patch", { nodeId, patch }, Boolean(patch.status))
      },
      onNodeLog: (nodeId, line) => { void push("node_log", { nodeId, line }) },
      onProgress: (progress) => { void push(progress.kind === "stream_complete" ? "stream_complete" : "stream_delta", { progress }) },
      onDirectChatStart: () => { void push("direct_start", {}) },
      onDirectChatStream: (text) => {
        // Redact before splitting so a provider key in accumulated output never becomes an event.
        const next = redactText(text)
        if (next === directSoFar) return
        const prefix = next.startsWith(directSoFar)
        const directDelta = prefix ? next.slice(directSoFar.length) : next
        if (!prefix) void push("direct_start", {})
        directSoFar = next
        void push("stream_delta", { directDelta })
      },
      onStreamFlush: ({ reason }) => {
        if (reason === "pre-reasoning-stream") void push("stream_flush", {})
      },
      onPlanHttpError: () => { void push("plan_http_error", { message: "AgentPlanUnavailable" }) },
      onResearchResultsSynced: ({ sources }) => { void push("sources", sources) },
      onInterventionPending: (event) => { pending = event; void push("intervention_pending", event, true) },
      onWorkflowTopologyPruned: (plan) => { nodes = plan; pending = null; void push("topology_pruned", nodes, true) },
    }

    if ((await getStreamJobStatus(id))?.status !== "running") return
    const result = await runAgentOnServer({
      userId: job.userId, jobId: id, interventionSessionId: id,
      userInput: job.input, activeProvider: { ...provider, ...(upstream ? { baseUrl: upstream } : {}) },
      runtimeKeys, allowLocalFileAccess: false,
      chatHistory: run.chatHistory, inference: run.inference, planRetryMessage: run.planRetryMessage, signal,
      onPeerReviewCheckpoint: async (patch) => {
        peerReview = mergePeerReviewCheckpoint(peerReview, patch)
        // The completed reviewer snapshot is flushed before its execution continues.
        await push("checkpoint_saved", {}, true)
      },
    }, hooks)
    if (directSoFar) await push("stream_complete", { direct: true })
    await writes
    signal.throwIfAborted()
    const done = await finishAgentJob(id, redact(result))
    if (done) await bus.publish(id, done)
  } catch (error) {
    // Flush earlier events before appending the terminal event.
    await writes.catch(() => console.error("[agent job] progress write failed"))
    const replan = error instanceof WorkflowPlanParseError
    const message = replan ? "WorkflowPlanParseError" : error instanceof Error && error.message === "MissingApiKey"
      ? "MissingApiKey"
      : "AgentJobExecutionFailed"
    try {
      const result = await failStreamJob(id, message, replan ? "replan" : undefined)
      if (result?.event) await bus.publish(id, result.event)
      if (result?.status !== "cancelled") console.error("[agent job] execution failed", id, message)
    } catch {
      console.error("[agent job] terminal state could not be persisted", id)
    }
  } finally {
    clearInterval(monitor)
    if (controller && controllers.get(id) === controller) controllers.delete(id)
  }
}
