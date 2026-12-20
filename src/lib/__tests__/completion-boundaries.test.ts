import { afterEach, expect, it, vi } from "vitest"
import { consumeStreamTextOutput, buildReasoningOutputTokenBudget } from "../agent/llm-utils"
import { AgentExecutor } from "../agent-executor"
import { createModelPolicy, restrictModelKeys } from "../llm/model-router"
import type { GenModel } from "../agent/llm-utils"

const { allowed } = vi.hoisted(() => ({ allowed: vi.fn() }))
vi.mock("../auth/rbac", () => ({ assertProviderAllowed: allowed }))

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

it("does not restore global providers after an empty policy result", () => {
  vi.stubEnv("DEEPSEEK_API_KEY", "test-only-sentinel")
  const keys = restrictModelKeys({deepseek: "test-only-sentinel"}, ["ollama"])
  const executor = new AgentExecutor({ runtimeKeys: keys, activeProvider: { providerId: "ollama", model: "tiny" } })
  expect(executor["effectiveRuntimeKeys"]()).toEqual({})
})

it("checks the actual routed model again after a failed primary, before any fallback dispatch", async () => {
  vi.stubEnv("LLM_MODEL_ROUTES", JSON.stringify({
    planner: [{ providerId: "openai", model: "gpt-4o-mini" }, { providerId: "google", model: "gemini-2.0-flash" }],
  }))
  vi.stubEnv("OPENAI_API_KEYS", "")
  vi.stubEnv("GOOGLE_API_KEYS", "")
  const transport = vi.fn(async () => new Response("fixture", { status: 429 }))
  vi.stubGlobal("fetch", transport)
  try {
    allowed.mockReset().mockResolvedValueOnce(["openai"]).mockRejectedValueOnce(new Error("lookup failed"))
    const select = createModelPolicy({ openai: "fixture", google: "fixture" }, undefined, "org")
    const { MockLanguageModelV3 } = await import("ai/test")
    const model = select("planner", new MockLanguageModelV3(), "openai")
    if (typeof model === "string" || model.specificationVersion !== "v3") throw new Error("Unexpected model")
    await expect(Promise.resolve(model.doGenerate({ prompt: [] }))).rejects.toThrow("ProviderNotAllowed")
    expect(allowed.mock.calls.map(args => args[1])).toEqual(["openai", "google"])
    expect(transport).toHaveBeenCalledTimes(1)
  } finally { vi.unstubAllGlobals() }
})

it("will not promote a legacy unverified direct string to a completed response", async () => {
  const start = vi.fn()
  for (const body of ["", "  ", "legacy text"]) {
    const executor = new AgentExecutor({
      activeProvider: { providerId: "ollama", model: "fixture" }, runtimeKeys: {},
      checkpoint: { completed: new Map([["direct_chat", body]]), save: vi.fn() },
    }, { onDirectChatStart: start })
    await expect(executor.run("你好")).rejects.toThrow("EvidenceChanged")
  }
  expect(start).not.toHaveBeenCalled()
})

it("checks default as well as explicitly routed model calls before each use", async () => {
  vi.stubEnv("LLM_MODEL_ROUTES", "")
  const invoke = vi.fn(async () => ({ content: [] }))
  const base = { specificationVersion: "v3", provider: "test", modelId: "fixture", doGenerate: invoke } as unknown as GenModel
  const select = createModelPolicy({}, undefined, "org")
  allowed.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("ProviderNotAllowed"))
  const model = select("planner", base, "openai") as unknown as { doGenerate: (args: object) => Promise<unknown> }
  await model.doGenerate({})
  await expect(model.doGenerate({})).rejects.toThrow()
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(allowed).toHaveBeenCalledWith("org","openai")
})

function stream(parts: object[]) {
  return {
    fullStream: (async function* () { for (const part of parts) yield part })(),
    consumeStream: vi.fn(), text: "untrusted fallback", totalUsage: undefined,
  } as unknown as Parameters<typeof consumeStreamTextOutput>[0]
}

const text = {type:"text-delta",text:"answer"}
const finish = {type:"finish",finishReason:"stop",totalUsage:{inputTokens:5,outputTokens:3}}

it("keeps process tokens out of generated documents", async () => {
  const callback = vi.fn()
  const record = vi.fn()
  const answer = await consumeStreamTextOutput(stream([{type:"reasoning-delta",text:"scratch"},text,finish]),callback,undefined,{onStreamComplete:record})
  expect(answer).toBe("answer")
  expect(callback.mock.calls).toEqual([["answer"]])
  expect(record).toHaveBeenCalledOnce()
})

it.each([
  [text,{type:"error",error:new Error("upstream")},finish],
  [text,{...finish,finishReason:"length"}],
  [text,{type:"abort"}],
  [text],
  [{type:"reasoning-delta",text:"scratch"},finish],
  [finish],
])("never publishes incomplete output %#", async (...parts) => {
  const record = vi.fn()
  await expect(consumeStreamTextOutput(stream(parts),vi.fn(),undefined,{onStreamComplete:record})).rejects.toThrow()
  expect(record).toHaveBeenCalledOnce()
})
it.each([1,512,1024,8192])("respects output limit %i", limit => {
  expect(buildReasoningOutputTokenBudget(limit)).toBe(limit)
})

it("only publishes the final tool step and rejects empty final text", async () => {
  const parts = [{ type: "start-step" }, text, { type: "finish-step" }, { type: "start-step" }]
  await expect(consumeStreamTextOutput(stream([...parts, { ...text, text: "final" }, finish]), vi.fn())).resolves.toBe("final")
  await expect(consumeStreamTextOutput(stream([...parts, finish]), vi.fn())).rejects.toThrow("IncompleteOutput:empty")
})

it.each([
  { parts: [text, finish, finish], reason: "invalid_finish" },
  { parts: [text, finish, text], reason: "invalid_finish" },
  { parts: [text, { ...finish, finishReason: "length" }, finish], reason: "length" },
  { parts: [text, { type: "error", error: new Error("fixture") }, finish], reason: "provider" },
])("retains the first failure ($reason) even if metering also fails", async ({ parts, reason }) => {
  const record = vi.fn(async () => { throw new Error("secondary") })
  const partial = vi.fn()
  await expect(consumeStreamTextOutput(stream(parts), partial, undefined, { onStreamComplete: record }))
    .rejects.toThrow("IncompleteOutput:" + reason)
  expect(partial.mock.calls).toEqual([["answer"]])
  expect(record).toHaveBeenCalledExactlyOnceWith({ ttftMs: expect.any(Number), usage: finish.totalUsage })
})

it("rejects successful text if the final accounting callback fails", async () => {
  const record = vi.fn(() => { throw new Error("private storage failure") })
  await expect(consumeStreamTextOutput(stream([text, finish]), vi.fn(), undefined, { onStreamComplete: record }))
    .rejects.toThrow("UsageAccountingUnavailable")
  expect(record).toHaveBeenCalledOnce()
})

it("retains the first error on a transport interruption and still records observed usage", async () => {
  const record = vi.fn()
  const result = stream([])
  Object.defineProperty(result, "fullStream", { value: (async function* () {
    yield { type: "finish-step", usage: { inputTokens: 1, outputTokens: 2 } }
    yield { type: "error", error: new Error("fixture") }
    throw new Error("late transport failure")
  })() })
  await expect(consumeStreamTextOutput(result, vi.fn(), undefined, { onStreamComplete: record }))
    .rejects.toThrow("IncompleteOutput:provider")
  expect(record).toHaveBeenCalledExactlyOnceWith({ ttftMs: null, usage: { inputTokens: 1, outputTokens: 2 } })
})

it("preserves checkpoint errors from the progress callback and stops accumulating", async () => {
  const record = vi.fn(async () => { throw new Error("secondary") })
  const partial = vi.fn(() => { throw new Error("CheckpointFailed") })
  await expect(consumeStreamTextOutput(stream([text, text, finish]), partial, undefined, { onStreamComplete: record }))
    .rejects.toThrow("CheckpointFailed")
  expect(partial).toHaveBeenCalledOnce()
  expect(record).toHaveBeenCalledOnce()
})

it("recovers a completed direct response without another model call", async () => {
  const start = vi.fn()
  const save = vi.fn()
  const completed = new Map([["direct_chat", { version: 1, kind: "direct_chat", finish: "stop", text: "reply" }]])
  const executor = new AgentExecutor({
    activeProvider: { providerId: "ollama", model: "fixture" }, runtimeKeys: {}, checkpoint: { completed, save },
  }, { onDirectChatStart: start })
  await expect(executor.run("你好")).resolves.toMatchObject({ final: "reply" })
  expect(start).toHaveBeenCalledOnce()
  expect(save).not.toHaveBeenCalled()
})
