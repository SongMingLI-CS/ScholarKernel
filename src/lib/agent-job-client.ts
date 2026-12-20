import { retryAfterMs } from "@/lib/retry-after"
import { reservationHeader, type Reservation } from "@/lib/billing/reservation"
export { retryAfterMs } from "@/lib/retry-after"
import { appPath } from "@/lib/app-path"
import type { JobAccepted, JobEvent, JobEventPayloads, JobResult, JobSubmission } from "@/lib/agent-job-protocol"

export class AgentJobClientError extends Error {
  constructor(message: string, readonly status?: number, readonly event?: JobEventPayloads["error"],
    readonly retryAfterMs?: number, readonly kind: "request" | "paused" | "terminal" | "unconfirmed" = "request") {
    super(message)
  }
}

const jobsPath = "/api/agent/jobs"
export const agentJobStreamPath = (id: string) => appPath(`${jobsPath}/${encodeURIComponent(id)}/stream`)

export type TransportState = {
  phase: "connected" | "retrying" | "paused" | "auth" | "stopping"
  lastSeq: number; retries: number; nextAt?: number
}

export type ConversationJob = {
  jobId: string; assistantMessageId: string; attempt: number; status: JobAccepted["status"]
  provider: JobSubmission["provider"]; reservation?: Reservation; afterSeq: number; eventSequence: number; canResume: boolean
}
export async function findConversationJobs(id: string, signal?: AbortSignal, assistant?: string, cursor?: string, recoverable = false) {
  const params = new URLSearchParams()
  if (recoverable) params.set("recoverable", "1")
  if (assistant) params.set("assistantMessageId", assistant)
  if (cursor) params.set("cursor", cursor)
  const res = await fetch(appPath(`/api/conversations/${encodeURIComponent(id)}/jobs?${params}`), { signal, cache: "no-store" })
  if (!res.ok) throw await responseError(res)
  return res.json() as Promise<{ items: ConversationJob[]; nextCursor: string | null }>
}

function reservationHeaders(reservation?: Reservation): Record<string, string> {
  return reservation ? { "X-Scholar-Reservation": reservationHeader(reservation) } : {}
}

export async function resumeBrowserJob(jobId: string, expectedAttempt: number, reservation?: Reservation) {
  const res = await fetch(appPath(`${jobsPath}/${encodeURIComponent(jobId)}/resume`), {
    method: "POST", headers: { "Content-Type": "application/json", ...reservationHeaders(reservation) }, signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ expectedAttempt }),
  })
  if (!res.ok) throw await responseError(res)
  return res.json() as Promise<JobAccepted & { attempt: number; afterSeq: number }>
}

async function responseError(response: Response) {
  const json = await response.json().catch(() => null)
  return new AgentJobClientError(json?.message ?? json?.error ?? `HTTP ${response.status}`, response.status, undefined, retryAfterMs(response.headers))
}

export function admissionDisabled(error: AgentJobClientError) {
  return error.status === 503 && ["HostedChargesDisabled", "JobQueueDisabled"].includes(error.message)
}

export async function submitBrowserJob(input: JobSubmission, idempotencyKey: string, signal = new AbortController().signal, reservation?: Reservation): Promise<JobAccepted> {
  const body = JSON.stringify(input)
  let uncertain = false
  for (let retry = 0; ; retry++) {
    try {
      signal.throwIfAborted()
      const response = await fetch(appPath(jobsPath), {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey, ...reservationHeaders(reservation) },
        body, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
      if (response.status !== 202) throw await responseError(response)
      const accepted = await response.json() as JobAccepted
      if (typeof accepted?.jobId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(accepted.jobId)) {
        throw new Error("MissingReceipt")
      }
      return accepted
    } catch (error) {
      signal.throwIfAborted()
      const status = error instanceof AgentJobClientError ? error.status ?? 500 : 500
      const pause = error instanceof AgentJobClientError ? error.retryAfterMs ?? 0 : 0
      const refused = error instanceof AgentJobClientError && admissionDisabled(error)
      // A later refusal cannot rule out acceptance of a previous timed-out request.
      uncertain ||= !refused && (status >= 500 || status === 408 || status < 400)
      if (refused || retry >= 2 || pause > 60_000 || (status < 500 && ![408, 429].includes(status))) {
        if (!uncertain) throw error
        throw new AgentJobClientError("SubmissionUnconfirmed", status, undefined, pause || undefined, "unconfirmed")
      }
      await delay(Math.max(pause, 300 * (retry + 1)), signal)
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
  options: {
    fetcher?: typeof fetch; retryDelayMs?: number; maxRetries?: number; afterSeq?: number
    onTransportState?: (state: TransportState) => void
  } = {},
): Promise<JobResult> {
  let seq = options.afterSeq ?? 0
  let retry = 0
  const fetcher = options.fetcher ?? fetch

  const maxRetries = options.maxRetries ?? 7
  async function readTerminal(connection: AbortSignal): Promise<JobResult> {
    connection.throwIfAborted()
    const detail = await fetcher(streamUrl.replace(/\/stream(?:\?.*)?$/, ""), {
      cache: "no-store", signal: connection, redirect: "error",
    })
    if (!detail.ok) throw await responseError(detail)
    const current = await detail.json()
    if (current.status === "done" && typeof current.result?.final === "string" && current.result.final.trim()) return current.result
    if (["cancelled", "error"].includes(current.status)) {
      throw new AgentJobClientError("AgentJobEnded", undefined, {
        message: current.errorMessage || "AgentJobEnded", ...(current.status === "cancelled" ? { code: "cancelled" } : {}),
      }, undefined, "terminal")
    }
    throw new Error("AgentJobStreamEnded")
  }

  while (!signal.aborted) {
    let pause = 0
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
      if (response.status === 204) return await readTerminal(connection)
      if (!response.ok) throw await responseError(response)
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        throw new AgentJobClientError("Invalid agent job stream", 400)
      }

      const startAfter = Number(response.headers.get("X-Agent-Start-After"))
      if (Number.isSafeInteger(startAfter) && startAfter > seq) seq = startAfter
      options.onTransportState?.({ phase: "connected", lastSeq: seq, retries: retry })
      const reader = response.body.getReader()
      const decoder = new TextDecoder("utf-8", { fatal: true })
      let buffer = ""
      try {
        while (!connection.aborted) {
          const { done, value } = await reader.read()
          if (done) { decoder.decode(); break }
          resetIdle()
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n")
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
            if (event.type === "error") throw new AgentJobClientError(event.payload.message, undefined, event.payload, undefined, "terminal")
          }
        }
      } catch (error) {
        if (error instanceof AgentJobClientError || connection.aborted || retry < maxRetries) throw error
        // At the retry budget a valid SSE response with a gap or damaged frame
        // can still have a durable result. Release the stream before one final GET.
      } finally {
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
      if (retry >= maxRetries && !connection.aborted) {
        resetIdle()
        return await readTerminal(connection)
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof AgentJobClientError) {
        if (error.status === 401) options.onTransportState?.({ phase: "auth", lastSeq: seq, retries: retry })
        if (error.event || ((error.status ?? 500) < 500 && ![408, 429].includes(error.status!))) throw error
        pause = error.retryAfterMs ?? 0
      }
    } finally {
      clearTimeout(idleTimer)
    }

    retry += 1
    const backoff = options.retryDelayMs ?? Math.min(500 * 2 ** Math.min(retry - 1, 4), 8000) + Math.random() * 250
    const waitMs = Math.max(pause, backoff)
    const paused = retry > maxRetries || waitMs > 60_000
    options.onTransportState?.({ phase: paused ? "paused" : "retrying", lastSeq: seq, retries: retry, nextAt: Date.now() + waitMs })
    if (paused) throw new AgentJobClientError("TransportPaused", undefined, undefined, waitMs, "paused")
    await delay(waitMs, signal)
  }
  signal.throwIfAborted()
  throw new DOMException("Aborted", "AbortError")
}

const receiptPrefix = "sk:job-receipt:"
export function rememberSubmission(conversationId: string, assistantMessageId: string, resolved = false) {
  try {
    const key = receiptPrefix + conversationId + ":" + assistantMessageId
    if (resolved) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, String(Date.now()))
  } catch { /* Authorized server discovery remains available. */ }
}

export function pendingSubmissions(conversationId: string) {
  try {
    const prefix = receiptPrefix + conversationId + ":"
    return Object.keys(sessionStorage).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))
  } catch { return [] }
}

// Rotate through unresolved receipts only on an explicit discovery pass. The
// cursor is an ID, not an array index: another tab or a resolved job can change
// the set and browser storage enumeration order is not stable.
export function receiptBatch(
  targets: Iterable<string>, listed: string[], after?: string, priority: (string | undefined)[] = [],
) {
  const remaining = new Set(targets)
  for (const id of listed) remaining.delete(id)
  const ids: string[] = []
  const budget = 4
  for (const id of priority) {
    if (ids.length < budget && id && remaining.delete(id)) ids.push(id)
  }
  const ordered = [...remaining].sort()
  const start = after ? Math.max(0, ordered.findIndex(id => id > after)) : 0
  const count = Math.min(budget - ids.length, ordered.length)
  for (let i = 0; i < count; i++) ids.push(ordered[(start + i) % ordered.length])
  return { ids, after: count ? ids.at(-1) : after }
}

export function clearJobReferences() {
  try {
    for (const k of Object.keys(sessionStorage)) {
      if ([receiptPrefix, "sk:active-agent-job:", "sk:restore:", "sk:learning-draft:"].some(prefix => k.startsWith(prefix))) {
        sessionStorage.removeItem(k)
      }
    }
  } catch { /* cleanup is best effort in storage-restricted browsers */ }
}
