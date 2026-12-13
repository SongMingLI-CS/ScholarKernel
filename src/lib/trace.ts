import { trace, SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api"

export function traced<T>(name: string, attributes: Attributes, work: (span: Span) => Promise<T>) {
  return trace.getTracer("scholarkernel").startActiveSpan(name, { attributes }, async span => {
    try {
      return await work(span)
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
}
