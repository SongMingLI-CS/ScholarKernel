import "dotenv/config"
import { startWorkerHeartbeat } from "./heartbeat"
import { assertRuntimeRole } from "@/lib/ops/runtime-role"
import { startTelemetry, closeTelemetry } from "@/lib/telemetry.node"

async function main() {
  const url = process.env.REDIS_URL?.trim()
  if (!url) throw new Error("REDIS_URL required")
  await assertRuntimeRole("worker")
  startTelemetry("worker")
  const { startAgentWorker, reconcileJobs } = await import("./agent-worker")
  const { startDocumentWorker, closeDocumentQueue } = await import("@/lib/document/worker")
  const { closeAgentQueue } = await import("@/lib/agent-queue")
  const { closeJobEventBus } = await import("@/lib/job-event-bus")
  const { prisma, closePrisma } = await import("@/lib/prisma")
  const { closeScholarlyCache } = await import("@/lib/tools/scholarly-sources")
  const documents = startDocumentWorker(url)
  const agents = startAgentWorker(url)
  const stopHeartbeat = startWorkerHeartbeat(url, prisma, agents, documents.worker)
  let reconciling: Promise<void> | undefined
  const sweep = () => {
    reconciling ??= reconcileJobs()
      .catch(() => console.error("[worker] pending dispatch reconciliation failed"))
      .finally(() => { reconciling = undefined })
  }
  const interval = setInterval(sweep, 10_000)
  sweep()
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    clearInterval(interval)
    const drained = await Promise.allSettled([stopHeartbeat(), agents.close(), documents.close(), reconciling])
    closeJobEventBus()
    closeScholarlyCache()
    const closed = await Promise.allSettled([closeAgentQueue(), closeDocumentQueue(), closePrisma(), closeTelemetry()])
    if ([...drained, ...closed].some(r => r.status === "rejected")) {
      console.error("[worker] shutdown incomplete")
      process.exitCode = 1
    }
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  console.info("[worker] agent and document consumers started")
}

main().catch(() => {
  console.error("[worker] startup failed, check Redis and database configuration")
  process.exit(1)
})
