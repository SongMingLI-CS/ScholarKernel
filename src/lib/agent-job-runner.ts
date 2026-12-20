import { withPersonalOrganization } from "@/lib/auth/tenant"
import { LEASE_RENEW_MS, renewWorkerLease } from "@/lib/agent-job-lease"
import { decryptRuntimeSecret } from "@/lib/crypto-server"
import { runtimeKeysFromEnv } from "@/lib/agent/llm-utils"
import { runAgentOnServer } from "@/lib/agent-server-run"
import { checkAcceptedTerms, type AcceptedRun } from "@/lib/billing/reservation"
import { isHostedMode } from "@/lib/deployment-mode"
import { WorkflowPlanParseError } from "@/lib/agent/planner"
import { parsePeerReviewCheckpoint } from "@/lib/agent/peer-review-checkpoint"
import { claimAgentJob, failStreamJob, finishAgentJob, getStreamJobStatus, readAgentJobSteps, stageAgentJobResult, upsertJobStepWithVersion, writeJobEvent } from "@/lib/agent-job-store"
import { jobEventBus } from "@/lib/job-event-bus"
import type { AgentExecutorDeps, AgentExecutorHooks } from "@/lib/agent/executor-types"
import type { JobEventPayloads, JobSubmission } from "@/lib/agent-job-protocol"
import { createDeltaBuffer, createJobMonitor } from "@/lib/agent-job-progress"
import { normalizeWorkflowNodes } from "@/lib/agent/workflow-node-guard"
import { publicFailureCode, sanitizeAgentErrorText } from "@/lib/agent-job-errors"
import { assertProviderAllowed } from "@/lib/auth/rbac"
import { suspendForApproval } from "@/lib/agent-intervention"
import { JobAwaitingApproval, JobCheckpointWriteError } from "@/lib/agent/job-step-checkpoint"
import type { AgentJob } from "../../generated/prisma/client"

async function storedRuntimeKeys(userId: string): Promise<AgentExecutorDeps["runtimeKeys"]> {
  if (isHostedMode()) return undefined
  const setting = await withPersonalOrganization(userId, tx => tx.userSetting.findUnique({
    where: { userId }, select: { runtimeKeys: true },
  }))
  if (!setting?.runtimeKeys) return undefined
  const decoded: unknown = JSON.parse(await decryptRuntimeSecret(setting.runtimeKeys))
  if (!decoded || typeof decoded !== "object") throw new Error("StoredRuntimeKeysUnreadable")
  const record = decoded as Record<string, unknown>
  const allowed = runtimeKeysFromEnv()
  const keys = Object.entries(record).filter(([key, value]) =>
    Object.hasOwn(allowed, key) && typeof value === "string")
  return Object.fromEntries(keys)
}

type ProgressEvent = Exclude<keyof JobEventPayloads, "done" | "error" | "heartbeat">

// This retry loop is deliberately restricted to idempotent database commits.
// The provider, tool execution and client notifications are never retried here.
async function retryCommit<T>(work: () => Promise<T>) {
  for (let retry = 0; ; retry++) {
    try { return await work() }
    catch {
      if (retry >= 2) throw new Error("AgentJobFinalizationDeferred")
      await new Promise(resolve => setTimeout(resolve, 50 * 2 ** retry))
    }
  }
}

export async function executeAgentJob(id: string, requestedAttempt?: number, eventSequence?: number, generation = 0) {
  let stopMonitor: (() => void) | undefined
  let flushDeltas: (() => void) | undefined
  let job: AgentJob | null = null
  let writes = Promise.resolve()
  let finalizing = false
  const bus = jobEventBus()

  try {
    job = await claimAgentJob(id, requestedAttempt, eventSequence, generation)
    if (!job?.userId || job.status !== "running") return
    const attempt = job.executionAttempt
    const active = new AbortController()
    const remainingMs = Math.max(1, (job.executionDeadline?.getTime() ?? Date.now()) - Date.now())
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(remainingMs)])
    let nextRenewal = Date.now() + LEASE_RENEW_MS
    stopMonitor = createJobMonitor(async () => {
      if (Date.now() >= nextRenewal) {
        const renewed = await renewWorkerLease(id, attempt, generation)
        nextRenewal = Date.now() + LEASE_RENEW_MS
        return renewed
      }
      const current = await getStreamJobStatus(id)
      return current?.status === "running" && current.executionAttempt === attempt && current.workerGeneration === generation
    }, active)
    const publishStagedResult = async () => {
      const done = await retryCommit(() => finishAgentJob(id, null, attempt, generation))
      // The event already exists in PostgreSQL. A Redis notification is only
      // a fast path and must never change the outcome of the completed job.
      if (done) await bus.publish(id, done).catch(() => console.warn("[agent job] event notification deferred"))
    }
    if (job.pendingResult !== null) {
      finalizing = true
      await publishStagedResult()
      return
    }
    const run = job.runConfig as AcceptedRun
    const provider = job.provider as JobSubmission["provider"]
    const organizationId = job.organizationId ?? job.userId
    const allowedProviders = await assertProviderAllowed(organizationId, provider.providerId)
    const hosted = isHostedMode()
    checkAcceptedTerms(job.input, provider, run, attempt, hosted, process.env.SCHOLAR_HOSTED_CHARGES_APPROVED === "1")
    const upstream = provider.providerId === "ollama" ? process.env.AGENT_OLLAMA_BASE_URL : undefined
    if (hosted && provider.providerId === "ollama" && !upstream) throw new Error("ServerOllamaNotConfigured")
    const runtimeKeys = await storedRuntimeKeys(job.userId)
    const secrets = [...new Set([...Object.values(runtimeKeysFromEnv()),
      ...["OPENAI", "ANTHROPIC", "GOOGLE", "DEEPSEEK"].flatMap(name => process.env[name + "_API_KEYS"]?.split(",") ?? []), ...Object.values(runtimeKeys ?? {})]
      .map(value => value?.trim()).filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    const redactText = (text: string) => secrets.reduce((safe, secret) => safe.replaceAll(secret, "[redacted]"), text)
    const redact = <T extends object>(payload: T): T =>
      JSON.parse(JSON.stringify(payload, (_key, value: unknown) =>
        typeof value === "string" ? redactText(value) : value)) as T

    const steps = await readAgentJobSteps(id)
    const versions = new Map(steps.map(step => [step.stepKey, step.version]))
    const completed = new Map<string, unknown>(steps.filter(step => step.status === "done").map(step => [step.stepKey, step.output]))
    const legacy = job.checkpoint as { nodes?: unknown } | null
    const restoredPlan = normalizeWorkflowNodes(completed.get("plan") ?? legacy?.nodes)
    const plan = restoredPlan?.length ? restoredPlan.map(node => {
      const metadata = { ...node.metadata }
      delete metadata.streamDrafts
      delete metadata.activeStreamId
      delete metadata.streamStatusLines
      return { ...node, status: "pending" as const, output: undefined, error: undefined, logs: [], metadata }
    }) : undefined

    let directSoFar = ""
    const send = <Type extends ProgressEvent>(type: Type, payload: JobEventPayloads[Type]) => {
      const safe = redact(payload)
      writes = writes.then(async () => {
        if (signal.aborted) return
        const event = await writeJobEvent(id, attempt, type, safe, generation)
        if (!event) { active.abort(); return }
        await bus.publish(id, event)
      })
      void writes.catch(() => active.abort())
      return writes
    }
    const delta = createDeltaBuffer(value => {
      if ("streamPatch" in value) void send("node_patch", value.streamPatch)
      else void send("stream_delta", value)
    })
    flushDeltas = delta.flush
    const push = <Type extends ProgressEvent>(type: Type, payload: JobEventPayloads[Type]) => {
      delta.flush()
      return send(type, payload)
    }

    const hooks: AgentExecutorHooks = {
      onWorkflowPlanned: plan => { void push("plan", plan) },
      onNodePatch: (nodeId, patch) => {
        if (Object.keys(patch).length === 1 && patch.metadata?.streamDrafts &&
          typeof patch.metadata.activeStreamId === "string" && Object.keys(patch.metadata).length === 2) {
          // onProgress already carries the same reviewer draft.
          return
        }
        if (Object.keys(patch).length === 1 && patch.output && typeof patch.output === "object" && "text" in patch.output) {
          delta.push({ streamPatch: { nodeId, patch } })
        } else {
          void push("node_patch", { nodeId, patch })
        }
      },
      onNodeLog: (nodeId, line) => { void push("node_log", { nodeId, line }) },
      onProgress: (progress) => {
        if (progress.kind === "stream_delta") delta.push({ progress })
        else void push(progress.kind === "stream_complete" ? "stream_complete" : "stream_delta", { progress })
      },
      onDirectChatStart: () => { void push("direct_start", {}) },
      onDirectChatStream: (text) => {
        // Redact before splitting so a provider key in accumulated output never becomes an event.
        const next = redactText(text)
        if (next === directSoFar) return
        const prefix = next.startsWith(directSoFar)
        const directDelta = prefix ? next.slice(directSoFar.length) : next
        if (!prefix) void push("direct_start", {})
        directSoFar = next
        delta.push({ directDelta })
      },
      onStreamFlush: ({ reason }) => {
        if (reason === "pre-reasoning-stream") void push("stream_flush", {})
      },
      onPlanHttpError: () => { void push("plan_http_error", { message: "AgentPlanUnavailable" }) },
      onResearchResultsSynced: ({ sources }) => { void push("sources", sources) },
      onInterventionPending: (event) => { void push("intervention_pending", event) },
      onWorkflowTopologyPruned: (plan) => { void push("topology_pruned", plan) },
    }

    signal.throwIfAborted()
    const result = await runAgentOnServer({
      userId: job.userId, jobId: id, executionAttempt: attempt, interventionSessionId: id, workerGeneration: generation,
      legacySettlement: run.meteringVersion === undefined,
      userInput: job.input, activeProvider: { ...provider, ...(upstream ? { baseUrl: upstream } : {}) },
      organizationId, allowedProviders, runtimeKeys,
      projectId: run.projectId, chatHistory: run.chatHistory, inference: run.inference, planRetryMessage: run.planRetryMessage, signal,
      peerReviewCheckpoint: parsePeerReviewCheckpoint(job.checkpoint),
      checkpoint: {
        nodes: plan,
        completed,
        save: async (step) => {
          try {
            signal.throwIfAborted()
            const safe = redact(step)
            if (safe.status === "error") safe.errorMessage = sanitizeAgentErrorText(safe.errorMessage)
            const version = await upsertJobStepWithVersion(id, attempt, versions.get(step.stepKey) ?? null, safe, generation)
            if (version === null) throw new JobCheckpointWriteError()
            versions.set(step.stepKey, version)
          } catch (error) {
            console.error("[agent job] checkpoint write failed", id, step.nodeType, error instanceof Error && "code" in error ? error.code : undefined)
            active.abort()
            throw new JobCheckpointWriteError()
          }
        },
      },
    }, hooks)
    const safe = redact(result)
    finalizing = true
    if (directSoFar) void push("stream_complete", { direct: true })
    delta.flush()
    // A missing progress frame cannot invalidate a complete answer. The DB
    // ownership checks below still honor cancellation, takeover and timeout.
    await writes.catch(() => console.warn("[agent job] progress write incomplete"))
    if (await retryCommit(() => stageAgentJobResult(id, safe, attempt, generation))) {
      await publishStagedResult()
    }
  } catch (error) {
    if (finalizing) {
      // Never convert a possibly committed success into a failure/refund.
      // Stop renewing; the existing lease sweeper will resume settlement.
      throw new Error("AgentJobFinalizationDeferred")
    }
    // Flush earlier events before appending the terminal event.
    flushDeltas?.()
    try {
      await writes
      if (error instanceof JobAwaitingApproval && job?.userId) {
        const pending = await suspendForApproval(id, job.userId, job.executionAttempt, error.stepKey, error.event, generation)
        if (pending) await bus.publish(id, pending)
        return
      }
    } catch {
      console.error("[agent job] progress or approval write failed", id)
    }
    const replan = error instanceof WorkflowPlanParseError
    const message = replan ? "WorkflowPlanParseError" : publicFailureCode(error)
    if (!job) throw new Error("AgentJobClaimFailed")
    try {
      const result = await failStreamJob(id, message, job.executionAttempt, replan ? "replan" : undefined, generation)
      if (result?.event) await bus.publish(id, result.event)
      if (result?.event) console.error("[agent job] execution failed", id, message)
    } catch {
      throw new Error("AgentJobTerminalWriteFailed")
    }
  } finally {
    stopMonitor?.()
  }
}
