import { beforeEach, expect, it, vi } from "vitest"
import { runAgentOnServer } from "../agent-server-run"

const { calls, run, bill, trace, search } = vi.hoisted(() => {
  const calls: string[] = []
  return {
    calls,
    run: vi.fn(async () => {
      await Promise.resolve()
      calls.push("stream-finished")
      return { final: "ok" }
    }),
    bill: vi.fn(() => { calls.push("billing") }),
    trace: vi.fn(async (_name: string, _attrs: object, work: () => Promise<unknown>) => {
      calls.push("start")
      try { return await work() } finally { calls.push("end") }
    }),
    search: vi.fn(async () => { calls.push("retrieve"); return [] }),
  }
})
vi.mock("../trace", () => ({ traced: trace }))
vi.mock("../billing/token-audit", () => ({ createTokenUsageRecorder: () => ({ assertHealthy: bill }) }))
vi.mock("../agent-executor", () => ({ AgentExecutor: class { run = run } }))
vi.mock("../agent/llm-utils", async importOriginal => ({
  ...await importOriginal<typeof import("../agent/llm-utils")>(), runtimeKeysFromEnv: () => ({}),
}))
vi.mock("../retrieval/hybrid-search", () => ({ hybridSearch: search }))
vi.mock("../llm/model-router", () => ({ createModelPolicy: vi.fn(), restrictModelKeys: () => ({}) }))
vi.mock("../tools/file-tool", () => ({ createFileTool: vi.fn() }))
vi.mock("../tools/scholarly-sources", () => ({ searchScholarlySources: vi.fn() }))

const input = {
  userInput: "private question", userId: "private-id", projectId: "private-project",
  activeProvider: { providerId: "ollama", model: "private-model" },
} as const
beforeEach(() => { calls.length = 0 })

it("spans retrieval through billing without user identifiers, prompts or keys", async () => {
  expect(await runAgentOnServer(input)).toEqual({ final: "ok" })
  expect(calls).toEqual(["start", "retrieve", "stream-finished", "billing", "end"])
  expect(trace).toHaveBeenCalledWith("agent.run", {
    queued: false, resumed: false, projectRetrieval: true,
  }, expect.any(Function))
})

it("includes failed attempts without swallowing a billing error", async () => {
  bill.mockImplementationOnce(() => { throw new Error("billing failed") })
  await expect(runAgentOnServer(input)).rejects.toThrow("billing failed")
  expect(calls.at(-1)).toBe("end")
})

it("does not retrieve or allocate a project budget for a greeting", async () => {
  await runAgentOnServer({ ...input, userInput: "你好！" })
  expect(search).not.toHaveBeenCalled()
  expect(trace).toHaveBeenCalledWith("agent.run", expect.objectContaining({ projectRetrieval: false }), expect.any(Function))
})

it("passes the actual caller signal and a smaller ordinary-answer candidate budget", async () => {
  const controller = new AbortController()
  await runAgentOnServer({ ...input, signal: controller.signal })
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ limit: 8, signal: controller.signal }))
  await runAgentOnServer({ ...input, userInput: "对比这两篇论文" })
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 16 }))
})

it("keeps a terminal generation failure and never replans after a lost accounting receipt", async () => {
  const { IncompleteOutputError } = await import("../agent/llm-utils")
  const first = new IncompleteOutputError("length")
  const lost = new Error("billing failed")
  bill.mockImplementation(() => { throw lost })
  try {
    run.mockRejectedValueOnce(first)
    await expect(runAgentOnServer(input)).rejects.toBe(first)
    run.mockRejectedValueOnce(new Error("plan failed"))
    await expect(runAgentOnServer(input)).rejects.toBe(lost)
  } finally {
    bill.mockReset()
  }
})
