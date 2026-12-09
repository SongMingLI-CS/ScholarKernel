import { afterEach, expect, it, vi } from "vitest"
import { createDeltaBuffer, createJobMonitor } from "@/lib/agent-job-progress"

afterEach(() => vi.useRealTimers())

it("batches consecutive direct chunks and flushes across distinct node streams", async () => {
  vi.useFakeTimers()
  const emit = vi.fn()
  const buffer = createDeltaBuffer(emit)
  buffer.push({ directDelta: "A" })
  buffer.push({ directDelta: "B" })
  await vi.advanceTimersByTimeAsync(99)
  expect(emit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(emit).toHaveBeenCalledWith({ directDelta: "AB" })
  buffer.push({ progress: { kind: "stream_delta", nodeId: "r1", streamId: "x", text: "甲", delta: "甲" } })
  buffer.push({ progress: { kind: "stream_delta", nodeId: "r1", streamId: "x", text: "甲乙", delta: "乙" } })
  buffer.push({ progress: { kind: "stream_delta", nodeId: "r2", streamId: "y", text: "next" } })
  expect(emit.mock.calls[1]?.[0]).toMatchObject({ progress: { text: "甲乙", delta: "甲乙" } })
  buffer.flush()
  expect(emit.mock.calls[2]?.[0]).toMatchObject({ progress: { nodeId: "r2", text: "next" } })
})

it("resets transient failure counts after a successful read and aborts on the third consecutive failure", async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const poll = vi.fn()
    .mockRejectedValueOnce(new Error("temporary"))
    .mockRejectedValueOnce(new Error("temporary"))
    .mockResolvedValueOnce(true)
    .mockRejectedValue(new Error("temporary"))
  const stop = createJobMonitor(poll, controller)
  await vi.advanceTimersByTimeAsync(2500)
  expect(controller.signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(500)
  expect(controller.signal.aborted).toBe(true)
  stop()
})

it("aborts on the first definitive cancellation", async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const stop = createJobMonitor(async () => false, controller)
  await vi.advanceTimersByTimeAsync(500)
  expect(controller.signal.aborted).toBe(true)
  stop()
})
