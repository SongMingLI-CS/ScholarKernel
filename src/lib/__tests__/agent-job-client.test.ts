import { expect, it, vi } from "vitest"
import { consumeAgentJob, submitBrowserJob, receiptBatch } from "@/lib/agent-job-client"

it("reconnects with its last applied sequence and decodes UTF-8 across chunks", async () => {
  const encode = new TextEncoder()
  const stream = (seq: number, type: string, payload: unknown) => {
    const value = encode.encode(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({
      id: String(seq), seq, type, ts: "2026-12-09T08:00:00Z", payload,
    })}\n\n`)
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < value.length; i += 3) controller.enqueue(value.slice(i, i + 3))
        controller.close()
      },
    }), { headers: { "Content-Type": "text/event-stream" } })
  }

  const final = "<scholar-canvas>论文方法</scholar-canvas>"
  const fetcher = vi.fn()
    .mockResolvedValueOnce(stream(1, "stream_delta", { directDelta: "论文" }))
    .mockResolvedValueOnce(stream(2, "done", { final, nodes: [], sources: [] }))
  const onEvent = vi.fn()
  const result = await consumeAgentJob("/scholar/api/agent/jobs/a/stream", onEvent, new AbortController().signal, {
    fetcher, retryDelayMs: 0,
  })
  expect(fetcher.mock.calls[1]?.[1]?.headers.get("Last-Event-ID")).toBe("1")
  expect(onEvent.mock.calls.map(([e]) => e.seq)).toEqual([1, 2])
  expect(result.final).toBe(final)
})

it("uses the server replay floor for a resumed job", async () => {
  const final = { final: "resumed", nodes: [], sources: [] }
  const fetcher = vi.fn().mockImplementationOnce(async () => new Response(
    `id: 9\nevent: done\ndata: ${JSON.stringify({ id: "9", seq: 9, type: "done", ts: "", payload: final })}\n\n`,
    { headers: { "Content-Type": "text/event-stream", "X-Agent-Start-After": "8" } },
  ))
  const onEvent = vi.fn()
  await expect(consumeAgentJob("/api/agent/jobs/a/stream", onEvent, AbortSignal.timeout(500), {
    fetcher, retryDelayMs: 0,
  })).resolves.toEqual(final)
  expect(onEvent).toHaveBeenCalledOnce()
  expect(onEvent.mock.calls[0]?.[0]).toMatchObject({ seq: 9, type: "done" })
})

it("respects server backoff and resumes at the last applied event without a new submission", async () => {
  vi.useFakeTimers()
  try {
    const frame = (seq: number, type: string) => "data: " + JSON.stringify({
      seq, type, payload: type === "done" ? { final: "ok", nodes: [], sources: [] } : { directDelta: "a" },
    }) + "\r\n\r\n"
    const stream = (body: string) => new Response(body, { headers: { "Content-Type": "text/event-stream" } })
    const fetcher = vi.fn().mockResolvedValueOnce(stream(frame(1, "stream_delta")))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "3" } }))
      .mockResolvedValueOnce(stream(frame(1, "stream_delta") + frame(2, "done")))
    const onEvent = vi.fn()
    const result = consumeAgentJob("/job/stream", onEvent, new AbortController().signal, { fetcher, retryDelayMs: 0 })
    await vi.advanceTimersByTimeAsync(2999)
    expect(fetcher).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2)
    expect((await result).final).toBe("ok")
    expect(fetcher.mock.calls[2]?.[1]?.headers.get("Last-Event-ID")).toBe("1")
    expect(onEvent.mock.calls.map(([e]) => e.seq)).toEqual([1, 2])
  } finally { vi.useRealTimers() }
})

it("pauses on a long Retry-After date and reconciles an ended stream with detail", async () => {
  const headers = { Date: "Fri, 01 Jan 2027 09:00:00 GMT", "Retry-After": "Fri, 01 Jan 2027 09:03:00 GMT" }
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503, headers }))
  const signal = new AbortController().signal
  await expect(consumeAgentJob("/job/stream", vi.fn(), signal, { fetcher })).rejects.toMatchObject({
    kind: "paused", retryAfterMs: 180000,
  })
  expect(fetcher).toHaveBeenCalledOnce()
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ status: "done", result: { final: "published" } }))
  await expect(consumeAgentJob("/job/stream", vi.fn(), signal, { fetcher })).resolves.toMatchObject({ final: "published" })
  expect(fetcher.mock.calls.at(-1)?.[0]).toBe("/job")
})

it("respects the server retry window on POST and uses one receipt, including after network loss", async () => {
  vi.useFakeTimers()
  const input = { userInput: "hi", provider: { providerId: "ollama" as const, model: "fixture" } }
  const send = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "3" } }))
    .mockRejectedValueOnce(new Error("connection reset"))
    .mockResolvedValueOnce(Response.json({ jobId: "one" }, { status: 202 }))
  vi.stubGlobal("fetch", send)
  try {
    const result = submitBrowserJob(input, "stable")
    await vi.advanceTimersByTimeAsync(2999)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(602)
    await expect(result).resolves.toMatchObject({ jobId: "one" })
    expect(send.mock.calls.map(([, init]) => init.headers["Idempotency-Key"])).toEqual(["stable", "stable", "stable"])
    send.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "Retry-After": "3600" } }))
    await expect(submitBrowserJob(input, "pause")).rejects.toMatchObject({ retryAfterMs: 3600000 })
    const controller = new AbortController()
    send.mockRejectedValueOnce(new Error("offline"))
    const abort = submitBrowserJob(input, "abort", controller.signal)
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    await expect(abort).rejects.toMatchObject({ name: "AbortError" })
    await vi.advanceTimersByTimeAsync(10000)
    expect(send).toHaveBeenCalledTimes(5)
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each(["HostedChargesDisabled", "JobQueueDisabled"])("does not retry a definitive admission refusal %s", async code => {
  const fetcher = vi.fn(async () => Response.json({ error: code }, { status: 503 }))
  vi.stubGlobal("fetch", fetcher)
  try {
    await expect(submitBrowserJob({ userInput: "hello", provider: { providerId: "openai", model: "gpt-4o" } }, "receipt"))
      .rejects.toMatchObject({ message: code, status: 503, kind: "request" })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})

it("keeps an earlier lost receipt uncertain even when a later attempt is refused", async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce(Response.json({ error: "JobQueueDisabled" }, { status: 503 }))
  vi.stubGlobal("fetch", fetcher)
  try {
    await expect(submitBrowserJob({ userInput: "hello", provider: { providerId: "openai", model: "gpt-4o" } }, "receipt"))
      .rejects.toMatchObject({ kind: "unconfirmed" })
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally { vi.unstubAllGlobals() }
})

const eventStream = (data: string | Uint8Array<ArrayBuffer>) =>
  new Response(data, { headers: { "Content-Type": "text/event-stream" } })
const frame = (seq: number) => "data: " + JSON.stringify({
  seq, type: "stream_delta", payload: { directDelta: "ok" },
}) + "\n\n"

it.each(["gap", "invalid JSON", "invalid UTF-8", "truncated UTF-8"])(
  "reconciles a persistent %s only once at the last successfully applied event", async fault => {
    const broken = () => {
      if (fault === "gap") return eventStream(frame(3))
      if (fault === "invalid JSON") return eventStream("data: {\n\n")
      if (fault === "truncated UTF-8") return eventStream(new Uint8Array([0xe4]))
      const corrupt = new TextEncoder().encode(frame(2))
      corrupt[frame(2).indexOf("ok")] = 0xff
      return eventStream(corrupt)
    }
    const applied = vi.fn()
    const fetcher = vi.fn().mockResolvedValueOnce(eventStream(frame(1)))
      .mockResolvedValueOnce(broken()).mockResolvedValueOnce(broken())
      .mockResolvedValueOnce(Response.json({ status: "done", result: { final: "confirmed" } }))
    await expect(consumeAgentJob("/app/jobs/one/stream?start=0", applied, AbortSignal.timeout(1500),
      { fetcher, retryDelayMs: 0, maxRetries: 2 })).resolves.toMatchObject({ final: "confirmed" })
    expect(applied.mock.calls.map(([e]) => e.seq)).toEqual([1])
    expect(fetcher.mock.calls).toHaveLength(4)
    for (const call of fetcher.mock.calls.slice(1, 3)) expect(call[1].headers.get("Last-Event-ID")).toBe("1")
    expect(fetcher.mock.calls[3][0]).toBe("/app/jobs/one")
  },
)

it.each([429, 503])("does not bypass status %i to query job detail on exhaustion", async status => {
  const fetcher = vi.fn().mockResolvedValueOnce(eventStream(frame(2)))
    .mockResolvedValueOnce(new Response(null, { status, headers: { "Retry-After": "35" } }))
  await expect(consumeAgentJob("/jobs/one/stream", vi.fn(), AbortSignal.timeout(1500),
    { fetcher, retryDelayMs: 0, maxRetries: 1 })).rejects.toMatchObject({ kind: "paused", retryAfterMs: 35000 })
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/jobs/one/stream", "/jobs/one/stream"])
})

it("honors detail rate limits and keeps an intact cursor after a persistent gap", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(eventStream(frame(9)))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "42" } }))
  const state = vi.fn()
  await expect(consumeAgentJob("/job/stream", vi.fn(), AbortSignal.timeout(1500),
    { fetcher, onTransportState: state, maxRetries: 0, afterSeq: 5 }))
    .rejects.toMatchObject({ kind: "paused", retryAfterMs: 42000 })
  expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "paused", lastSeq: 5 }))
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it.each([401, 403, 404])("preserves a final detail authorization failure %i without replay", async status => {
  const fetcher = vi.fn().mockResolvedValueOnce(eventStream(frame(5)))
    .mockResolvedValueOnce(new Response(null, { status }))
  await expect(consumeAgentJob("/job/stream", vi.fn(), AbortSignal.timeout(1500),
    { fetcher, maxRetries: 0 })).rejects.toMatchObject({ status })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it("rotates the four lookups past stale receipts and skips jobs already listed", () => {
  const ids = ["g", "a", "f", "d", "e", "b", "c", "a", "listed"]
  const first = receiptBatch(ids, ["listed"], undefined, ["f", "f", "listed"])
  expect(first.ids).toEqual(["f", "a", "b", "c"])
  const next = receiptBatch(ids.toReversed(), ["listed"], first.after, ["f"])
  expect(next.ids).toEqual(["f", "d", "e", "g"])
  expect(receiptBatch(["a", "b", "d", "e", "g"], [], "c").ids).toEqual(["d", "e", "g", "a"])
  expect(receiptBatch(["a", "b"], ["a", "b"], "c").ids).toEqual([])
})
