import { randomUUID } from "node:crypto"
import type { Attributes } from "@opentelemetry/api"
import { NodeSDK } from "@opentelemetry/sdk-node"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { OTLPMetricExporter, AggregationTemporalityPreference } from "@opentelemetry/exporter-metrics-otlp-http"
import { isOperation, providerLabel, recordRuntime, scope } from "./ops/observability"
import { telemetryConfig } from "./ops/telemetry-config"

let sdk: NodeSDK | undefined

// Apply an allowlist at the export boundary, including attributes added by
// downstream code after a span starts. Drop third-party/Next spans, arbitrary
// model names, job IDs, URLs, status messages, events, links and tracestate.
function safeAttributes(input: Attributes) {
  const output: Attributes = {}
  if (input.provider !== undefined) output.provider = providerLabel(input.provider)
  for (const key of ["queued", "resumed", "projectRetrieval", "cacheHit"]) {
    if (typeof input[key] === "boolean") output[key] = input[key]
  }
  for (const key of ["inputTokens", "outputTokens", "ttftMs", "retrieval.rows", "retrieval.results",
    "retrieval.candidates", "retrieval.evidence_papers", "retrieval.evidence_chars", "retrieval.estimated_tokens"]) {
    if (typeof input[key] === "number" && Number.isFinite(input[key])) output[key] = input[key]
  }
  for (const [key, allowed] of Object.entries({
    "result": ["ok", "rejected", "error", "throttled", "cancelled"],
    "retrieval.mode": ["hybrid", "fts-only"],
    "document.outcome": ["ready", "failed", "retry", "stale"],
    "messaging.operation.name": ["run_job", "resume_job"],
  })) {
    const value = input[key]
    if (typeof value === "string" && allowed.includes(value)) output[key] = value
  }
  return output
}

class AppTraces extends OTLPTraceExporter {
  override export(...[spans, done]: Parameters<OTLPTraceExporter["export"]>) {
    const selected = spans.filter(s => s.instrumentationScope.name === scope && isOperation(s.name))
    if (!selected.length) return done({ code: 0 })
    super.export(selected.map(s => ({
      name: s.name, kind: s.kind, resource: s.resource, instrumentationScope: { name: scope },
      spanContext: () => ({ ...s.spanContext(), traceState: undefined }),
      parentSpanContext: s.parentSpanContext && { ...s.parentSpanContext, traceState: undefined },
      startTime: s.startTime, endTime: s.endTime, duration: s.duration, ended: s.ended,
      attributes: safeAttributes(s.attributes), status: { code: s.status.code },
      events: [], links: [], droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0,
    })), done)
  }
}

class AppMetrics extends OTLPMetricExporter {
  override export(...[batch, done]: Parameters<OTLPMetricExporter["export"]>) {
    const scopeMetrics = batch.scopeMetrics.filter(entry => entry.scope.name === scope)
    if (!scopeMetrics.length) return done({ code: 0 })
    super.export({ resource: batch.resource, scopeMetrics }, done)
  }
}

export function startTelemetry(component: "web" | "worker" = "web") {
  if (sdk) return
  const config = telemetryConfig(process.env)
  if (config.issues.length) console.warn("[telemetry] invalid configuration; run the integration preflight")
  if (!config.traces && !config.metrics) return
  const timeoutMillis = 4000
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || scope,
    autoDetectResources: false,
    resource: resourceFromAttributes({ "service.instance.id": randomUUID(), "sk.component": component }),
    // Explicit empty arrays suppress SDK defaults, including implicit exports
    // to localhost and the process command line resource detector.
    logRecordProcessors: [],
    ...(config.traces ? { traceExporter: new AppTraces({ url: config.traces, timeoutMillis }) } : { spanProcessors: [] }),
    metricReaders: config.metrics ? [new PeriodicExportingMetricReader({
      exporter: new AppMetrics({ url: config.metrics, timeoutMillis,
        temporalityPreference: AggregationTemporalityPreference.CUMULATIVE }),
      exportIntervalMillis: config.interval, exportTimeoutMillis: timeoutMillis,
      cardinalityLimits: { default: 128 },
    })] : [],
  })
  sdk.start()
  if (config.metrics) recordRuntime(component)
}

export async function closeTelemetry() {
  await sdk?.shutdown()
  sdk = undefined
}
