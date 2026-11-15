import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AgentExecutorHooks } from "@/lib/agent/executor-types"
import type { WorkflowNode } from "@/lib/agent/planner"

const mockState = vi.hoisted(() => ({
  createAgentJob: vi.fn(),
  markAgentJobRunning: vi.fn(),
  updateAgentJobCheckpoint: vi.fn(),
  updateAgentJobPeerReviewCheckpoint: vi.fn(),
  updateAgentJobWorkflowTopology: vi.fn(),
  completeAgentJob: vi.fn(),
  failAgentJob: vi.fn(),
  runAgentOnServer: vi.fn(),
  assertQuotaAvailable: vi.fn(),
  findOwnedConversation: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: vi.fn(async () => "user-alice") }))
vi.mock("@/lib/conversation-access", () => ({ findOwnedConversation: mockState.findOwnedConversation }))
vi.mock("@/lib/agent-jobs", () => mockState)
vi.mock("@/lib/agent-server-run", () => ({ runAgentOnServer: mockState.runAgentOnServer }))
vi.mock("@/lib/billing/quota-gate", () => ({
  assertQuotaAvailable: mockState.assertQuotaAvailable,
  jsonQuotaExceeded: vi.fn(),
  QuotaExceededError: class QuotaExceededError extends Error {},
}))

import { POST } from "@/app/api/agent/jobs/route"
import { runAgentOnServer } from "@/lib/agent-server-run"

const runMock = vi.mocked(runAgentOnServer)

function plannedNodes(): WorkflowNode[] {
  return [
    { id: "node-a", type: "reasoning", provider: "cloud", title: "A", status: "pending", input: {}, logs: [], metadata: {} },
    { id: "node-b", type: "reasoning", provider: "cloud", title: "B", status: "pending", input: {}, logs: [], metadata: {} },
  ]
}

function request() {
  return new Request("http://localhost/api/agent/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      userInput: "Review a paper",
      provider: { providerId: "openai", model: "gpt-test" },
    }),
  })
}

function wireRun(hooks: AgentExecutorHooks | undefined) {
  const plan = plannedNodes()
  hooks?.onWorkflowPlanned?.(plan)
  hooks?.onNodePatch?.("node-a", { status: "done", output: { text: "first completed" } })
  hooks?.onNodePatch?.("node-b", { status: "running" })
}

describe("POST /api/agent/jobs checkpoint persistence", () => {
  beforeEach(() => {
    for (const mock of Object.values(mockState)) mock.mockReset()
    mockState.createAgentJob.mockResolvedValue({ id: "job-1", checkpoint: null })
    mockState.markAgentJobRunning.mockResolvedValue(undefined)
    mockState.updateAgentJobCheckpoint.mockResolvedValue(undefined)
    mockState.updateAgentJobPeerReviewCheckpoint.mockResolvedValue(undefined)
    mockState.updateAgentJobWorkflowTopology.mockResolvedValue(undefined)
    mockState.completeAgentJob.mockImplementation(async (_id, result) => ({ status: "done", result }))
    mockState.failAgentJob.mockResolvedValue({ status: "error" })
    mockState.assertQuotaAvailable.mockResolvedValue(undefined)
    mockState.findOwnedConversation.mockResolvedValue({ id: "conv-a" })
    runMock.mockImplementation(async (_input, hooks) => {
      wireRun(hooks)
      return { final: "done", nodes: plannedNodes(), sources: [] }
    })
  })

  it("merges node patches into the full planned workflow snapshot", async () => {
    const response = await POST(request())
    expect(response.status).toBe(200)

    const snapshots = mockState.updateAgentJobCheckpoint.mock.calls.map(([, value]) =>
      value as { nodes?: Array<Record<string, unknown>> }
    )
    const last = snapshots.at(-1)?.nodes ?? []

    expect(last.map((node) => [node.id, node.status])).toEqual([
      ["node-a", "done"],
      ["node-b", "running"],
    ])
    expect(last[0]?.output).toEqual({ text: "first completed" })
  })

  it("rejects a conversation the caller does not own before creating a durable job", async () => {
    mockState.findOwnedConversation.mockResolvedValueOnce(null)
    const req = new Request("http://localhost/api/agent/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userInput: "Review a paper",
        provider: { providerId: "openai", model: "gpt-test" },
        conversationId: "conv-other-user",
      }),
    })

    expect((await POST(req)).status).toBe(404)
    expect(mockState.createAgentJob).not.toHaveBeenCalled()
  })

  it("persists the owned conversation ID and passes it into Agent execution", async () => {
    const req = new Request("http://localhost/api/agent/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userInput: "Review my uploaded paper",
        provider: { providerId: "openai", model: "gpt-test" },
        conversationId: "conv-a",
      }),
    })

    expect((await POST(req)).status).toBe(200)
    expect(mockState.createAgentJob).toHaveBeenCalledWith("user-alice", expect.objectContaining({ conversationId: "conv-a" }))
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-a" }), expect.any(Object))
  })

  it("waits for queued checkpoint writes before marking the job done", async () => {
    let releaseWrite!: () => void
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    mockState.updateAgentJobCheckpoint.mockImplementation(() => writeGate)

    const responsePromise = POST(request())
    await vi.waitFor(() => expect(mockState.updateAgentJobCheckpoint).toHaveBeenCalled())
    expect(mockState.completeAgentJob).not.toHaveBeenCalled()

    let responseSettled = false
    void responsePromise.then(() => {
      responseSettled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(responseSettled).toBe(false)

    releaseWrite()
    expect((await responsePromise).status).toBe(200)
    expect(mockState.completeAgentJob).toHaveBeenCalledTimes(1)
  })
})
