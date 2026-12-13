import { appPath } from "@/lib/app-path"
import type { JobAccepted, JobEvent, JobEventPayloads, JobResult, JobSubmission } from "@/lib/agent-job-protocol"

export class AgentJobClientError extends Error {
  constructor(message: string, readonly status?: number, readonly event?: JobEventPayloads["error"]) {
    super(message)
  }
}

const jobsPath = "/api/agent/jobs"
export const agentJobStreamPath = (id: string) => appPath(`${jobsPath}/${encodeURIComponent(id)}/stream`)

async function responseError(response: Response) {
  const json = await response.json().catch(() => null)
  return new AgentJobClientError(json?.message ?? json?.error ?? `HTTP ${response.status}`, response.status)
}

export async function submitBrowserJob(input: JobSubmission, idempotencyKey: string): Promise<JobAccepted> {
  const body = JSON.stringify(input)
  for (let retry = 0; ; retry++) {
    try {
      const response = await fetch(appPath(jobsPath), {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body, signal: AbortSignal.timeout(20_000),
      })
      if (response.status !== 202) throw await responseError(response)
      return await response.json() as JobAccepted
    } catch (error) {
      if (retry >= 2 || (error instanceof AgentJobClientError && (error.status ?? 500) < 500)) throw error
      await new Promise(resolve => setTimeout(resolve, 300 * (retry + 1)))
    }
  }
}

export async function cancelBrowserJob(id: string) {
  const response = await fetch(appPath(`${jobsPath}/${encodeURIComponent(id)}/cancel`), {
    method: "POST", signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw await responseError(response)
  return response.json() as Promise<{ jobId: string; status: JobAccepted["status"] }>
}

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve() }, ms)
    signal.addEventListener("abort", stop, { once: true })
  })
}

export async function consumeAgentJob(
  streamUrl: string,
  onEvent: (event: JobEvent) => void,
  signal: AbortSignal,
  options: { fetcher?: typeof fetch; retryDelayMs?: number } = {},
): Promise<JobResult> {
  let seq = 0
  let retry = 0
  const fetcher = options.fetcher ?? fetch

  while (!signal.aborted) {
    const idle = new AbortController()
    const connection = AbortSignal.any([signal, idle.signal])
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const resetIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => idle.abort(), 40_000)
    }
    resetIdle()
    try {
      const headers = new Headers({ Accept: "text/event-stream" })
      if (seq > 0) headers.set("Last-Event-ID", String(seq))
      const response = await fetcher(streamUrl, { headers, cache: "no-store", signal: connection, redirect: "error" })
      if (response.status === 204) throw new AgentJobClientError("AgentJobStreamEnded", 410)
      if (!response.ok) throw await responseError(response)
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new AgentJobClientError("Invalid agent job stream", 400)
      }

      const startAfter = Number(response.headers.get("X-Agent-Start-After"))
      if (Number.isSafeInteger(startAfter) && startAfter > seq) seq = startAfter
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      try {
        while (!connection.aborted) {
          const { done, value } = await reader.read()
          if (done) break
          resetIdle()
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf("\n\n")
          while (boundary !== -1) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            boundary = buffer.indexOf("\n\n")
            const data = frame.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n")
            if (!data) continue
            const event = JSON.parse(data) as JobEvent
            if (event.type === "heartbeat" || event.seq <= seq) continue
            if (event.seq !== seq + 1) throw new Error("Missing agent job event")
            onEvent(event)
            seq = event.seq
            retry = 0
            if (event.type === "done") return event.payload
            if (event.type === "error") throw new AgentJobClientError(event.payload.message, undefined, event.payload)
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof AgentJobClientError && (error.event || (error.status ?? 500) < 500)) throw error
    } finally {
      clearTimeout(idleTimer)
    }

    retry += 1
    await delay(options.retryDelayMs ?? Math.min(500 * 2 ** Math.min(retry - 1, 4), 8000), signal)
  }
  signal.throwIfAborted()
  throw new DOMException("Aborted", "AbortError")
}
