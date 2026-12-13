// This module must remain SDK-free: the release preflight imports it too.
export function telemetryConfig(env: Record<string, string | undefined>) {
  const issues: { signal: "metrics" | "otlp"; issue: string }[] = []
  const value = (key: string) => env[key]?.trim() ?? ""
  const url = (key: string, signal: "metrics" | "otlp") => {
    if (!value(key)) return
    try {
      const target = new URL(value(key))
      const loopback = target.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
      if ((loopback || target.protocol === "https:") && !target.username && !target.password &&
          !target.hash && !target.search) return target.href
    } catch { /* no endpoint values in diagnostics */ }
    issues.push({ signal, issue: "invalid-url:" + key })
  }
  const base = url("OTEL_EXPORTER_OTLP_ENDPOINT", "otlp")
  const traces = url("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "otlp") ?? (base && base.replace(/\/$/, "") + "/v1/traces")
  const metrics = url("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "metrics")
  // The SDK merges common headers into each signal, even when per-signal
  // headers are set. An override must not forward a token to another origin.
  if (value("OTEL_EXPORTER_OTLP_HEADERS")) {
    const origins = new Set([base, traces, metrics].flatMap(endpoint => endpoint ? [new URL(endpoint).origin] : []))
    if (origins.size > 1 || issues.length) {
      for (const signal of ["otlp", "metrics"] as const) {
        issues.push({ signal, issue: "unsafe-shared:OTEL_EXPORTER_OTLP_HEADERS" })
      }
    }
  }
  const raw = value("OTEL_METRIC_EXPORT_INTERVAL") || "30000"
  const interval = Number(raw)
  if (!/^\d+$/.test(raw) || interval < 5000 || interval > 60000) {
    issues.push({ signal: "metrics", issue: "invalid:OTEL_METRIC_EXPORT_INTERVAL" })
  }
  if (!metrics && value("OTEL_EXPORTER_OTLP_METRICS_HEADERS")) {
    issues.push({ signal: "metrics", issue: "missing:OTEL_EXPORTER_OTLP_METRICS_ENDPOINT" })
  }
  if (!traces && (value("OTEL_EXPORTER_OTLP_TRACES_HEADERS") || (!metrics && value("OTEL_EXPORTER_OTLP_HEADERS")))) {
    issues.push({ signal: "otlp", issue: "missing:OTLP-endpoint" })
  }
  const disabled = value("OTEL_SDK_DISABLED").toLowerCase() === "true"
  return {
    traces: disabled || issues.some(item => item.signal === "otlp") ? undefined : traces,
    metrics: disabled || issues.some(item => item.signal === "metrics") ? undefined : metrics,
    interval, issues,
  }
}
