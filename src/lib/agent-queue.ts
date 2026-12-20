import { recordOperation } from "@/lib/ops/observability"
import { Queue } from "bullmq"
import { context, propagation } from "@opentelemetry/api"
import { isHostedMode } from "@/lib/deployment-mode"

export const agentQueueName = "scholarkernel-agent"
export type JobDispatch = { id: string; executionAttempt: number; eventSequence: number; workerGeneration?: number }
export type AgentQueuePayload = JobDispatch & { traceparent?: string }
type AgentTask = "run_job" | "resume_job"
const state = globalThis as typeof globalThis & { scholarAgentQueue?: Queue<AgentQueuePayload> }

export function inlineAgentEnabled() {
  return process.env.NODE_ENV !== "production" && !isHostedMode() && process.env.AGENT_INLINE_EXECUTION === "1"
}

export function canDispatchAgentJobs() {
  return Boolean(process.env.REDIS_URL?.trim()) || inlineAgentEnabled()
}

function getQueue() {
  if (state.scholarAgentQueue) return state.scholarAgentQueue
  const url = process.env.REDIS_URL?.trim()
  if (!url) throw new Error("AgentQueueUnavailable")
  const queue = new Queue<AgentQueuePayload>(agentQueueName, {
    connection: { url, maxRetriesPerRequest: 1, connectTimeout: 1500, commandTimeout: 2000 },
    defaultJobOptions: {
      attempts: 3, backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: true, removeOnFail: true,
    },
  })
  queue.on("error", () => console.warn("[agent queue] Redis connection error"))
  state.scholarAgentQueue = queue
  return queue
}

// Never put prompts, user credentials, provider payloads or payment metadata in the queue.
// After-response hooks return void. The reconciler also needs to distinguish
// an acknowledged enqueue from a deferred delivery.
export async function dispatchAgentJob(payload: JobDispatch, task: AgentTask) {
  await tryDispatchAgentJob(payload, task)
}

export async function tryDispatchAgentJob({ id, executionAttempt, eventSequence, workerGeneration = 0 }: JobDispatch, task: AgentTask) {
  if (inlineAgentEnabled()) {
    const { executeAgentJob } = await import("@/lib/agent-job-runner")
    await executeAgentJob(id, executionAttempt, eventSequence, workerGeneration)
    return true
  }
  const started = performance.now()
  const carrier: Record<string, string> = {}
  propagation.inject(context.active(), carrier)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      getQueue().add(task, { id, executionAttempt, eventSequence, workerGeneration, traceparent: carrier.traceparent }, {
        jobId: `${id}-a${executionAttempt}-s${eventSequence}-g${workerGeneration}`,
      }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("QueueTimeout")), 3000) }),
    ])
    recordOperation("agent.dispatch", started, "ok")
    return true
  } catch {
    // The PostgreSQL pending row remains the source of truth. Every worker reconciles missed deliveries.
    recordOperation("agent.dispatch", started, "deferred")
    console.warn("[agent queue] dispatch deferred to reconciliation")
    return false
  } finally {
    clearTimeout(timer)
  }
}

export async function closeAgentQueue() {
  const queue = state.scholarAgentQueue
  delete state.scholarAgentQueue
  await queue?.close()
}
