import { beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "../route"

const state = vi.hoisted(() => ({
  auth: vi.fn(),
  enqueue: vi.fn(),
  run: vi.fn(),
  submit: vi.fn(),
  after: vi.fn(),
  owned: vi.fn(),
  read: vi.fn(),
  status: vi.fn(),
  cancel: vi.fn(),
  resume: vi.fn(),
}))
vi.mock("next/server", async (original) => ({ ...await original<typeof import("next/server")>(), after: state.after }))
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: state.auth }))
vi.mock("@/lib/agent-server-run", () => ({ runAgentOnServer: state.run }))
vi.mock("@/lib/agent-queue", () => ({ dispatchAgentJob: state.enqueue, canDispatchAgentJobs: () => true }))
vi.mock("@/lib/agent-job-store", () => ({
  submitAgentJob: state.submit,
  getStreamJobForUser: state.owned,
  readJobEvents: state.read,
  getStreamJobStatus: state.status,
  cancelAgentJob: state.cancel,
  resumeAgentJob: state.resume,
}))
// The legacy route is exercised during Red without touching a live database.
vi.mock("@/lib/agent-jobs", () => ({
  createAgentJob: vi.fn(async () => ({ id: "job-one", status: "pending" })),
  markAgentJobRunning: vi.fn(),
  completeAgentJob: vi.fn(async () => ({ id: "job-one", status: "done" })),
}))
vi.mock("@/lib/prisma", () => ({ prisma: { userBilling: { upsert: vi.fn(async () => ({ tokenQuota: 500000, tokenUsed: 0 })) } } }))

const base = "http://localhost/scholar/api/agent/jobs"
const context = { params: Promise.resolve({ id: "job-one" }) }
const body = { userInput: "Summarize the paper", provider: { providerId: "openai", model: "gpt-4.1" } }
const submit = (data: unknown, headers: HeadersInit = { "Idempotency-Key": "abc" }) =>
  POST(new Request(base, { method: "POST", headers, body: JSON.stringify(data) }))

describe("agent jobs HTTP workflow", () => {
  beforeEach(() => {
    state.auth.mockResolvedValue("user-a")
    state.submit.mockResolvedValue({ id: "job-one", executionAttempt: 1, eventSequence: 0, status: "pending" })
    state.read.mockResolvedValue([])
    state.run.mockResolvedValue({ final: "hi", nodes: [], sources: [] })
    state.owned.mockResolvedValue({ status: "running", eventSequence: 0 })
    state.status.mockResolvedValue({ status: "running", eventSequence: 0 })
  })

  it("returns 202 before execution and schedules an independent runner", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
    try {
      const response = await submit(body)
      expect(response.status).toBe(202)
      await expect(response.json()).resolves.toEqual({
        jobId: "job-one", status: "pending", streamUrl: "/scholar/api/agent/jobs/job-one/stream",
      })
      expect(state.submit).toHaveBeenCalledWith("user-a", expect.objectContaining({ userInput: body.userInput }), "abc", null)
      expect(state.run).not.toHaveBeenCalled()
      await state.after.mock.calls[0]?.[0]()
      expect(state.enqueue).toHaveBeenCalledWith({ id: "job-one", executionAttempt: 1, eventSequence: 0 }, "run_job")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("authenticates before reading the body and rejects credentials and custom upstream destinations", async () => {
    state.auth.mockResolvedValueOnce(null)
    expect((await submit(body, { "content-length": "999999999" })).status).toBe(401)
    expect((await submit(body, { "content-length": "999999999" })).status).toBe(413)
    expect((await submit({ ...body, runtimeKeys: {} })).status).toBe(400)
    expect((await submit({ ...body, provider: { ...body.provider, baseUrl: "https://invalid.example/v1" } })).status).toBe(400)
    expect(state.submit).not.toHaveBeenCalled()
  })

  it("replays a disconnect without duplicates or losing the final Scholar Canvas content", async () => {
    const { GET } = await import("../[id]/stream/route")
    const final = 'Summary<scholar-canvas><h2>Methods</h2></scholar-canvas>'
    const now = new Date().toISOString()
    state.read.mockResolvedValueOnce([
      { id: "1", seq: 1, type: "plan", ts: now, payload: [] },
      { id: "2", seq: 2, type: "stream_delta", ts: now, payload: { directDelta: "Summary" } },
    ])
    const first = await GET(new Request(base + "/job-one/stream"), context)
    const reader = first.body!.getReader()
    const decoder = new TextDecoder()
    expect(decoder.decode((await reader.read()).value)).toContain("id: 1")
    expect(decoder.decode((await reader.read()).value)).toContain("id: 2")
    await reader.cancel()

    state.read.mockResolvedValueOnce([
      { id: "3", seq: 3, type: "stream_complete", ts: now, payload: { direct: true } },
      { id: "4", seq: 4, type: "done", ts: now, payload: { final, nodes: [], sources: [] } },
    ])
    state.owned.mockResolvedValueOnce({ status: "done", eventSequence: 4 })
    const second = await GET(new Request(base + "/job-one/stream", { headers: { "Last-Event-ID": "2" } }), context)
    expect(second.headers.get("content-type")).toMatch(/text\/event-stream/)
    const replay = await second.text()
    expect(replay.match(/^id: \d+$/gm)).toEqual(["id: 3", "id: 4"])
    expect(replay).toContain(final)
    expect(state.read).toHaveBeenLastCalledWith("job-one", 2, "user-a")
  })

  it("uses a 15-second heartbeat without consuming an event ID", async () => {
    vi.useFakeTimers()
    try {
      const { GET } = await import("../[id]/stream/route")
      const response = await GET(new Request(base + "/job-one/stream"), context)
      const reader = response.body!.getReader()
      const frame = reader.read()
      await vi.advanceTimersByTimeAsync(15_300)
      const text = new TextDecoder().decode((await frame).value)
      expect(text).toContain("event: heartbeat")
      expect(text).not.toMatch(/^id:/m)
      expect(text).toContain('"seq":0')
      await reader.cancel()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not expose or cancel a job belonging to another user", async () => {
    const { GET } = await import("../[id]/stream/route")
    const { POST: cancel } = await import("../[id]/cancel/route")
    state.owned.mockResolvedValueOnce(null)
    state.cancel.mockResolvedValueOnce(null)
    expect((await GET(new Request(base + "/job-one/stream"), context)).status).toBe(404)
    expect((await cancel(new Request(base + "/job-one/cancel", { method: "POST" }), context)).status).toBe(404)
    expect(state.read).not.toHaveBeenCalled()
    expect(state.cancel).toHaveBeenCalledWith("job-one", "user-a")
  })

  it("queues one resumed attempt and returns a cursor on the original job", async () => {
    const { POST: resume } = await import("../[id]/resume/route")
    state.resume.mockResolvedValueOnce({ id: "job-one", executionAttempt: 2, eventSequence: 8, attemptStartSequence: 8 })
    const req = new Request(base + "/job-one/resume", { method: "POST" })
    state.auth.mockResolvedValueOnce(null)
    expect((await resume(req, context)).status).toBe(401)
    expect(state.resume).not.toHaveBeenCalled()
    const result = await resume(req, context)
    expect(result.status).toBe(202)
    expect(await result.json()).toMatchObject({ jobId: "job-one", status: "pending", attempt: 2, afterSeq: 8 })
    expect(state.resume).toHaveBeenCalledWith("job-one", "user-a", undefined, null)
    await state.after.mock.calls[0]?.[0]()
    expect(state.enqueue).toHaveBeenCalledWith({ id: "job-one", executionAttempt: 2, eventSequence: 8 }, "resume_job")
  })

  it("resumes SSE from the latest attempt rather than stopping at an old error", async () => {
    const { GET } = await import("../[id]/stream/route")
    state.owned.mockResolvedValueOnce({ status: "done", eventSequence: 9, attemptStartSequence: 8 })
    state.read.mockResolvedValueOnce([{ seq: 9, id: "9", type: "done", ts: "", payload: { final: "restored" } }])
    const res = await GET(new Request(base + "/job-one/stream"), context)
    expect(res.headers.get("X-Agent-Start-After")).toBe("8")
    expect(await res.text()).toContain("restored")
    expect(state.read).toHaveBeenCalledWith("job-one", 8, "user-a")
  })

  it("returns an idempotent cancellation response", async () => {
    const { POST: cancel } = await import("../[id]/cancel/route")
    state.cancel.mockResolvedValue({ status: "cancelled", event: null })
    const response = await cancel(new Request(base + "/job-one/cancel", { method: "POST" }), context)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ jobId: "job-one", status: "cancelled" })
  })
})
