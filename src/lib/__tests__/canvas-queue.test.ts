import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CanvasSaveQueue } from "../canvas-save-queue"
import { ApiResponseError } from "../api-fetch"
import { importEntry, backupPreview, parseConversationBackupPayload } from "../conversation-backup"
import { localTextIssue } from "../execution-capabilities"
import { readBrowserFileAsText } from "../browser-file"
import { prismaMessageToChat } from "../db-types"

const base = { conversationId: "c1", id: "doc", title: "T", content: "first", version: 5, createdAt: "", updatedAt: "" }
function setup() {
  const api = { createDocument: vi.fn(), patchDocument: vi.fn(), fetchDocument: vi.fn() }
  const notify = vi.fn()
  return { queue: new CanvasSaveQueue(notify, api), api, notify }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it("captures each document at scheduling and serializes newer edits after acknowledgement", async () => {
  const { queue, api, notify } = setup()
  let resolve!: (doc: typeof base) => void
  api.patchDocument.mockImplementationOnce(() => new Promise(accept => { resolve = accept }))
    .mockResolvedValueOnce({ ...base, conversationId: "c2", version: 6 })
    .mockResolvedValueOnce({ ...base, content: "second", version: 7 })
  queue.schedule(base)
  queue.schedule({ ...base, conversationId: "c2" })
  await vi.advanceTimersByTimeAsync(1000)
  queue.schedule({ ...base, content: "second" })
  await vi.advanceTimersByTimeAsync(1000)
  expect(api.patchDocument).toHaveBeenCalledTimes(2)
  expect(api.patchDocument.mock.calls[1][0]).toBe("c2")
  resolve({ ...base, version: 6 })
  await vi.advanceTimersByTimeAsync(0)
  expect(api.patchDocument.mock.calls[2]).toEqual(["c1", "doc", { content: "second", title: "T", baseVersion: 6 }])
  expect(notify.mock.calls.at(-1)?.[0]).toMatchObject({ phase: "saved", draft: { version: 7, content: "second" } })
  expect(queue.pending()).toHaveLength(0)
})

it("freezes a lost create request and patches the next edit exactly once", async () => {
  const { queue, api } = setup()
  const doc = { ...base, id: "local-1", version: 1 }
  api.createDocument.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ ...doc, id: "saved" })
  api.patchDocument.mockResolvedValueOnce({ ...doc, content: "second", version: 2, id: "saved" })
  queue.schedule(doc)
  await vi.runAllTimersAsync()
  queue.schedule({ ...doc, content: "second" })
  await queue.retry(doc)
  await vi.runAllTimersAsync()
  expect(api.createDocument.mock.calls[0]).toEqual(api.createDocument.mock.calls[1])
  expect(api.patchDocument).toHaveBeenCalledWith("c1", "saved", { title: "T", content: "second", baseVersion: 1 })
  expect(queue.pending()).toHaveLength(0)
})

it("reconciles ambiguous replies by content and version, never losing a conflicting draft", async () => {
  const { queue, api } = setup()
  api.patchDocument.mockRejectedValueOnce(new Error("timeout")).mockRejectedValueOnce(new ApiResponseError(409, "conflict"))
  api.fetchDocument.mockResolvedValueOnce({ ...base, version: 6 }).mockResolvedValueOnce({ ...base, version: 7, content: "theirs" })
  queue.schedule(base)
  await vi.runAllTimersAsync()
  expect(queue.pending()).toHaveLength(0)
  queue.schedule({ ...base, version: 6, content: "mine" })
  await vi.runAllTimersAsync()
  expect(queue.pending()[0]).toMatchObject({ phase: "conflict", draft: { content: "mine" }, server: { content: "theirs" } })
  queue.clear()
  expect(queue.pending()).toHaveLength(0)
})

it("keeps local text on loopback and rejects binary upload without transport", async () => {
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  expect(localTextIssue("总结这段文字", "http://localhost:11434")).toBeNull()
  expect(localTextIssue("检索文献", "http://127.0.0.1:11434")).toBe("tools")
  expect(localTextIssue("文本", "https://remote.test")).toBe("endpoint")
  expect(localTextIssue("123", undefined, 2)).toBe("context")
  await expect(readBrowserFileAsText(new File(["a"], "x.pdf"), undefined, true)).rejects.toThrow("LocalTextOnly")
  expect(fetch).not.toHaveBeenCalled()
})

it("never imports old primary keys or trusts arbitrary canvas metadata", () => {
  const raw = { v: 1, kind: "sk-conversations", conversations: [{ messages: [
    { id: "existing", role: "user", content: "original" }, { role: "other" },
  ] }] }
  const payload = parseConversationBackupPayload(raw)!
  expect(backupPreview(raw, payload)).toEqual({ conversations: 1, messages: 1, skipped: 1 })
  expect(importEntry(payload.conversations[0], "batch", 0).messages).toEqual([{ role: "user", content: "original" }])
  const msg = { id: "a", content: "", role: "assistant" }
  const canvas = { documentId: "doc-id", generatedVersion: 1 }
  expect(prismaMessageToChat({ ...msg, metadata: { canvas } }).canvas).toEqual(canvas)
  expect(prismaMessageToChat({ ...msg, metadata: { canvas: { ...canvas, documentId: "../bad" } } }).canvas).toBeUndefined()
})

it("suspends server drafts in memory mode and forgets them on logout", async () => {
  const { queue, api } = setup()
  api.patchDocument.mockResolvedValue({ ...base, version: 6 })
  queue.schedule(base)
  queue.setSuspended(true)
  await vi.advanceTimersByTimeAsync(1000)
  expect(api.patchDocument).not.toHaveBeenCalled()
  queue.setSuspended(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(api.patchDocument).toHaveBeenCalledTimes(1)
  queue.schedule({ ...base, content: "discard" })
  queue.setSuspended(true)
  queue.clear()
  queue.setSuspended(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(api.patchDocument).toHaveBeenCalledTimes(1)
})

it("starts queued writes on page hide once, never retrying an unresolved or suspended draft", async () => {
  const { queue, api } = setup()
  const wait = Promise.withResolvers<typeof base>()
  api.patchDocument.mockReturnValueOnce(wait.promise).mockRejectedValueOnce(new Error("offline"))
  api.fetchDocument.mockRejectedValueOnce(new Error("offline"))
  queue.schedule(base)
  queue.schedule({ ...base, id: "other" })
  queue.flushQueued()
  queue.flushQueued()
  await vi.advanceTimersByTimeAsync(2000)
  expect(api.patchDocument).toHaveBeenCalledTimes(2)
  wait.resolve({ ...base, version: 6 })
  await vi.advanceTimersByTimeAsync(0)
  expect(queue.pending()).toMatchObject([{ phase: "failed", draft: { id: "other" } }])
  queue.flushQueued()
  queue.schedule({ ...base, id: "paused" })
  queue.setSuspended(true)
  queue.flushQueued()
  await vi.advanceTimersByTimeAsync(2000)
  expect(api.patchDocument).toHaveBeenCalledTimes(2)
  queue.clear()
})
