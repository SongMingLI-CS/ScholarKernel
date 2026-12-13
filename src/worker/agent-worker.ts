import { context, propagation } from "@opentelemetry/api"
import { Worker } from "bullmq"
import { executeAgentJob } from "@/lib/agent-job-runner"
import { getStreamJobStatus } from "@/lib/agent-job-store"
import { agentQueueName, dispatchAgentJob, type AgentQueuePayload } from "@/lib/agent-queue"
import { prisma } from "@/lib/prisma"
import { traced } from "@/lib/trace"

export function startAgentWorker(url: string) {
  const concurrency = Number(process.env.AGENT_WORKER_CONCURRENCY)
  const worker = new Worker<AgentQueuePayload>(agentQueueName, async ({ data, name }) => {
    const parent = propagation.extract(context.active(), { traceparent: data.traceparent })
    return context.with(parent, () => traced("agent.queue.process", {
      "messaging.operation.name": name,
      "agent.job.id": data.id,
      "agent.attempt": data.executionAttempt,
    }, () => executeAgentJob(data.id, data.executionAttempt, data.eventSequence)))
  }, {
    connection: { url, maxRetriesPerRequest: null },
    concurrency: Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= 128 ? concurrency : 4,
  })
  worker.on("error", () => console.error("[agent worker] queue connection failed"))
  worker.on("failed", job => console.error("[agent worker] delivery failed", job?.id))
  return worker
}

/** Repair a crash between committing a pending row and enqueueing it. BullMQ IDs deduplicate overlapping sweeps. */
export async function reconcileJobs(userId?: string) {
  const now = new Date()
  const expired = await prisma.agentJob.findMany({
    where: { userId, status: { in: ["pending", "running", "waiting_approval"] }, executionDeadline: { lte: now } },
    orderBy: { executionDeadline: "asc" }, select: { id: true }, take: 100,
  })
  // The store checks the deadline again under the billing lock and settles each hold once.
  for (const { id } of expired) await getStreamJobStatus(id)
  const pending = await prisma.agentJob.findMany({
    where: { userId, status: "pending", executionDeadline: { gt: now } },
    select: { id: true, executionAttempt: true, eventSequence: true },
    orderBy: { executionDeadline: "asc" }, take: 100,
  })
  await Promise.all(pending.map(job =>
    dispatchAgentJob(job, job.executionAttempt > 1 || job.eventSequence > 0 ? "resume_job" : "run_job")
  ))
}
