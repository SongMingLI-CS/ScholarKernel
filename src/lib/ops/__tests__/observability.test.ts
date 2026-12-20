import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { context, metrics, propagation, trace } from "@opentelemetry/api"
import { afterEach, expect, it, vi } from "vitest"
import { checkIntegrations } from "../../integration-preflight"
import { startTelemetry, closeTelemetry } from "../../telemetry.node"
import { traced } from "../../trace"
import { recordHeartbeat, recordSettlement, recordRecovery, recordRecoveryBacklog } from "../observability"

afterEach(async () => {
  await closeTelemetry()
  trace.disable()
  metrics.disable()
  propagation.disable()
  context.disable()
  vi.unstubAllEnvs()
})

it("requires explicit metrics opt-in and valid endpoints without printing secrets", () => {
  const env = { ENCRYPTION_SECRET: "fixture", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.invalid" }
  expect(checkIntegrations(env, ["metrics"]).ok).toBe(false)
  const enabled = { ...env, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://127.0.0.1:4318/v1/metrics" }
  expect(checkIntegrations(enabled, ["otlp", "metrics"]).ok).toBe(true)
  for (const patch of [
    { OTEL_SDK_DISABLED: "true" }, { OTEL_METRIC_EXPORT_INTERVAL: "0" },
    { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://private-value@collector.invalid" },
    { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://external.invalid" },
  ]) {
    const result = checkIntegrations({ ...enabled, ...patch }, ["metrics"])
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain("private-value")
  }
})

it("never reuses a shared header across different signal destinations", () => {
  const split = {
    ENCRYPTION_SECRET: "fixture", OTEL_EXPORTER_OTLP_ENDPOINT: "https://a.invalid",
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://b.invalid/v1/metrics",
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: "authorization=fixture-b",
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: "authorization=fixture-a",
  }
  expect(checkIntegrations(split, ["otlp", "metrics"]).ok).toBe(true)
  const unsafe = { ...split, OTEL_EXPORTER_OTLP_HEADERS: "x-private=fixture-secret" }
  const result = checkIntegrations(unsafe)
  expect(result.ok).toBe(false)
  expect(result.services.metrics.status).toBe("invalid")
  expect(result.services.otlp.status).toBe("invalid")
  expect(JSON.stringify(result)).not.toContain("fixture")
  expect(checkIntegrations({ ...unsafe, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://a.invalid/v1/metrics" }).ok).toBe(true)
})

// Exercise the installed SDK and wire format, not just an exporter mock. Only
// listen on an ephemeral loopback port; clear inherited SDK options and headers.
it.each([true, false])("exports bounded metrics and only opted-in, sanitized spans (tracing=%s)", async tracing => {
  for (const name of Object.keys(process.env)) if (name.startsWith("OTEL_")) vi.stubEnv(name, undefined)
  const wire: Record<string, string[]> = {}
  const server = createServer((req, res) => {
    let body = ""
    req.setEncoding("utf8")
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      ;(wire[req.url!] ??= []).push(body)
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}")
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  try {
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port
    vi.stubEnv("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", base + "/v1/metrics")
    if (tracing) vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", base + "/v1/traces")
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "secret=private-resource")
    startTelemetry("worker")
    startTelemetry("worker")

    await traced("web.agent.submit", {}, async () => new Response(null, { status: 202 }))
    await traced("web.agent.submit", {}, async () => new Response(null, { status: 401 }))
    await traced("web.ready", {}, async () => new Response(null, { status: 503 }))
    const error = Object.assign(new Error("private-error"), { statusCode: 429 })
    await expect(traced("llm.request", { provider: "openai", model: "private-model" },
      async () => { throw error })).rejects.toBe(error)
    for (let i = 0; i < 50; i++) {
      await traced("retrieval.search", { provider: "private-" + i }, async span => {
        span.setAttribute("url", "https://private-path")
        span.addEvent("private-event")
      })
    }
    trace.getTracer("other-library").startSpan("private-route").end()
    metrics.getMeter("other-library").createCounter("private_count").add(1, { url: "private-label" })
    recordSettlement("failed")
    recordHeartbeat({ agentSeconds: 321, documentSeconds: 7 })
    recordRecoveryBacklog(123, 9)
    recordRecovery("expired", { visited: 105, deferred: 5, seconds: 1.25 })
    recordRecovery("pending", { visited: 100, deferred: 100, seconds: 2, next: { id: "private-job-id" } })
    await closeTelemetry()
    expect(Object.keys(wire).sort()).toEqual(tracing ? ["/v1/metrics", "/v1/traces"] : ["/v1/metrics"])
    expect(JSON.stringify(wire)).not.toMatch(/private-|private_count|process\.command|host\.name/)
    const batches = JSON.parse(wire["/v1/metrics"][0]).resourceMetrics
    const series = batches[0].scopeMetrics[0].metrics as {
      name: string; histogram?: { dataPoints: {
        attributes: { key: string; value: { stringValue: string } }[]
        count: string; explicitBounds: number[]
      }[] }
      gauge?: { dataPoints: { asDouble: number }[] }
      sum?: { dataPoints: { asDouble: number }[] }
    }[]
    const metric = (name: string) => series.find(row => row.name === name)!
    const points = metric("sk_operation_duration_seconds").histogram!.dataPoints
    const rows = points.map(point => ({
      ...Object.fromEntries(point.attributes.map(a => [a.key, a.value.stringValue])),
      count: Number(point.count),
    }))
    expect(rows).toHaveLength(5)
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: "web.agent.submit", result: "ok" }),
      expect.objectContaining({ operation: "web.agent.submit", result: "rejected" }),
      expect.objectContaining({ operation: "web.ready", result: "error" }),
      expect.objectContaining({ operation: "llm.request", result: "throttled", provider: "openai" }),
      expect.objectContaining({ operation: "retrieval.search", provider: "other", count: 50 }),
    ]))
    expect(points[0].explicitBounds).toContain(1)
    expect(metric("sk_queue_oldest_seconds").gauge!.dataPoints.map(d => d.asDouble).sort()).toEqual([123, 321, 7])
    expect(metric("sk_recovery_abandoned_jobs").gauge!.dataPoints[0].asDouble).toBe(9)
    expect(metric("sk_recovery_wraps").sum!.dataPoints.map(d => d.asDouble)).toEqual([1])
    expect(metric("sk_recovery_rows").sum!.dataPoints.map(d => d.asDouble).sort((a, b) => a - b)).toEqual([0, 5, 100, 100])
    expect(metric("sk_recovery_scan_seconds").histogram!.dataPoints).toHaveLength(2)
    expect(metric("sk_worker_last_heartbeat_timestamp_seconds").gauge!.dataPoints[0].asDouble).toBeGreaterThan(0)
    expect(metric("sk_agent_settlements").sum!.dataPoints[0].asDouble).toBe(1)
    if (tracing) {
      expect(wire["/v1/traces"].join("")).toContain("llm.request")
      expect(wire["/v1/traces"].join("")).toContain("openai")
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}, 10000)
