import { NodeSDK } from "@opentelemetry/sdk-node"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"

let sdk: NodeSDK | undefined

export function startTelemetry() {
  if (sdk || !(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT)) return
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || "scholarkernel",
    traceExporter: new OTLPTraceExporter(),
  })
  sdk.start()
}

export async function closeTelemetry() {
  await sdk?.shutdown()
  sdk = undefined
}
