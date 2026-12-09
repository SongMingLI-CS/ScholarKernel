import { expect, it, vi } from "vitest"
import { consumeAgentJob } from "@/lib/agent-job-client"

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
