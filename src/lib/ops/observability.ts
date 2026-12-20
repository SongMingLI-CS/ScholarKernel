import { metrics, type MeterProvider } from "@opentelemetry/api"
import type { QueueAges } from "./worker-health"

export const scope = "scholarkernel"
const operations = [
  "web.agent.submit", "web.ready", "web.worker", "agent.dispatch", "document.dispatch",
  "agent.queue.process", "document.ingest", "agent.run", "llm.request", "llm.usage",
  "retrieval.search", "retrieval.hybrid", "retrieval.embedding", "retrieval.db", "retrieval.rerank",
] as const
export type Operation = typeof operations[number]
export type Result = "ok" | "error" | "rejected" | "throttled" | "cancelled" | "deferred"
const providers = new Set(["openai", "anthropic", "google", "deepseek_openai_compat", "ollama",
  "openalex", "semantic", "arxiv", "crossref", "cohere", "bge-http", "lexical"])

export function isOperation(value: string): value is Operation {
  return operations.some(name => name === value)
}

export function providerLabel(value: unknown) {
  return typeof value === "string" && providers.has(value) ? value : "other"
}

// The worker imports this module before SDK startup. Bind lazily so a no-op
// provider is never cached across SDK registration (or an isolated test).
function build(provider: MeterProvider) {
  const meter = provider.getMeter(scope)
  return {
    provider,
    up: meter.createGauge("sk_runtime_up"),
    duration: meter.createHistogram("sk_operation_duration_seconds", {
      unit: "s", advice: { explicitBucketBoundaries: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600] },
    }),
    age: meter.createGauge("sk_queue_oldest_seconds", { unit: "s" }),
    lastBeat: meter.createGauge("sk_worker_last_heartbeat_timestamp_seconds", { unit: "s" }),
    scan: meter.createCounter("sk_recovery_rows"),
    wraps: meter.createCounter("sk_recovery_wraps"),
    scanTime: meter.createHistogram("sk_recovery_scan_seconds", { unit: "s" }),
    abandoned: meter.createGauge("sk_recovery_abandoned_jobs"),
    settled: meter.createCounter("sk_agent_settlements"),
  }
}
let cached: ReturnType<typeof build> | undefined

function record(write: (instruments: ReturnType<typeof build>) => void) {
  try {
    const provider = metrics.getMeterProvider()
    if (cached?.provider !== provider) cached = build(provider)
    write(cached)
  } catch {
    // A broken meter cannot change a queue write, settlement or HTTP result.
  }
}

export function recordRuntime(component: "web" | "worker") {
  record(m => m.up.record(1, { component }))
}

export function recordOperation(operation: Operation, start: number, result: Result, source?: unknown) {
  const seconds = (performance.now() - start) / 1000
  if (!isOperation(operation) || !Number.isFinite(seconds) || seconds < 0) return
  const provider = operation === "llm.request" || operation === "retrieval.search" ? providerLabel(source) : "none"
  record(m => m.duration.record(seconds, { operation, result, provider }))
}

export function recordHeartbeat(ages: QueueAges) {
  if (![ages.agentSeconds, ages.documentSeconds].every(n => Number.isSafeInteger(n) && n >= 0)) return
  record(m => {
    m.age.record(ages.agentSeconds, { queue: "agent" })
    m.age.record(ages.documentSeconds, { queue: "document" })
    m.lastBeat.record(Math.floor(Date.now() / 1000))
  })
}

export function recordSettlement(result: "completed" | "failed" | "cancelled" | "expired") {
  if (["completed", "failed", "cancelled", "expired"].includes(result)) record(m => m.settled.add(1, { result }))
}

export function recordRecovery(kind: "expired" | "abandoned" | "pending" | "document_expired" | "document_pending", result: {
  next?: unknown; deferred: number; visited: number; seconds: number
}) {
  record(m => {
    m.scan.add(result.visited - result.deferred, { kind, result: "processed" })
    m.scan.add(result.deferred, { kind, result: "deferred" })
    if (!result.next) m.wraps.add(1, { kind })
    m.scanTime.record(result.seconds, { kind })
  })
}

export function recordRecoveryBacklog(expired: number, abandoned: number) {
  if (![expired, abandoned].every(n => Number.isSafeInteger(n) && n >= 0)) return
  record(m => {
    m.age.record(expired, { queue: "expired_settlement" })
    m.abandoned.record(abandoned)
  })
}
