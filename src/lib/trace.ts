import { trace, SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api"
import { recordOperation, scope, type Operation, type Result } from "./ops/observability"

export function traced<T>(name: Operation, attributes: Attributes, work: (span: Span) => Promise<T>) {
  return trace.getTracer(scope).startActiveSpan(name, { attributes }, async span => {
    const started = performance.now()
    let result: Result = "ok"
    try {
      const value = await work(span)
      if (name.startsWith("web.") && value instanceof Response) {
        if (value.status >= 500) result = "error"
        else if (value.status === 429) result = "throttled"
        else if (value.status >= 400) result = "rejected"
      }
      return value
    } catch (error) {
      result = error instanceof Error && error.name === "AbortError" ? "cancelled"
        : (error as { statusCode?: number })?.statusCode === 429 ? "throttled" : "error"
      throw error
    } finally {
      recordOperation(name, started, result, attributes.provider)
      if (result === "error" || result === "throttled") span.setStatus({ code: SpanStatusCode.ERROR })
      span.setAttribute("result", result)
      span.end()
    }
  })
}
