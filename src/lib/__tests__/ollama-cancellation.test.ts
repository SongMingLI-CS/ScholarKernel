import { afterEach, expect, it, vi } from "vitest"
import { fetchOllama } from "../agent/llm-utils"

afterEach(() => { vi.unstubAllGlobals() })

// A transport wrapper can stop watching its signal once headers arrive.
// Cancellation must also reach the body reader, even when no bytes follow.
it.each(["job", "sdk"] as const)("cancels a silent response body on %s abort", async source => {
  const cancel = vi.fn()
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array([1])) },
    cancel,
  })
  const job = new AbortController(), sdk = new AbortController()
  const transport = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(stream))
  vi.stubGlobal("fetch", transport)
  const response = await fetchOllama("http://127.0.0.1/api/chat", { signal: sdk.signal }, job.signal)
  const reader = response.body!.getReader()
  expect((await reader.read()).value).toEqual(new Uint8Array([1]))
  const waiting = reader.read().catch(e => e)
  const reason = new DOMException("Stop", "AbortError")
  ;(source === "job" ? job : sdk).abort(reason)
  try {
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason)
    expect(await waiting).toBe(reason)
  } finally { await reader.cancel().catch(() => {}) }
})

it("discards late response headers instead of exposing a cancelled inference", async () => {
  const controller = new AbortController()
  const cancel = vi.fn()
  vi.stubGlobal("fetch", async () => {
    controller.abort()
    return new Response(new ReadableStream({ cancel }))
  })
  await expect(fetchOllama("http://127.0.0.1/api/chat", undefined, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" })
  expect(cancel).toHaveBeenCalledOnce()
})

it("detaches cancellation after a completed response", async () => {
  const controller = new AbortController()
  let forwarded: AbortSignal | undefined
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    forwarded = init.signal!
    return new Response("complete")
  })
  const response = await fetchOllama("http://127.0.0.1/api/chat", undefined, controller.signal)
  expect(await response.text()).toBe("complete")
  controller.abort()
  expect(forwarded?.aborted).toBe(false)
})
