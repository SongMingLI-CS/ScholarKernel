import { beforeEach, expect, it, vi } from "vitest"
import { generateText, streamText } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import { createCallMeter, sdkUsage } from "../call-meter"
import { measureUsage, recordLlmUsageAsync, UsageAccountingError } from "../token-usage-bridge"
import { approvedModelRoute, quoteModel, calculateTokenCostMicroUsd } from "../token-pricing"
import { consumeStreamTextOutput, requireCompleteGeneration } from "@/lib/agent/llm-utils"
import { ModelRouter } from "@/lib/llm/model-router"

const { create, lease } = vi.hoisted(() => ({ create: vi.fn(), lease: vi.fn(async () => true) }))
vi.mock("@/lib/agent-job-lease", () => ({ lockWorkerLease: lease }))
vi.mock("@/lib/auth/tenant", () => ({
  withPersonalOrganization: (_user: string, fn: (db: object) => unknown) => fn({ providerCall: { create } }),
}))
const usage = {
  inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 500, text: 500, reasoning: 0 },
}
const reason = { unified: "stop" as const, raw: "stop" }
const scope = { userId: "synthetic", jobId: "job", executionAttempt: 2, workerGeneration: 3, hosted: true }
beforeEach(() => { vi.clearAllMocks() })

it("maps only explicitly supported prices, never a broad substring or wrong provider", () => {
  expect(quoteModel("gpt-4o-mini-2024-07-18")).toMatchObject({ canonical: "gpt-4o-mini", source: "alias", approved: true })
  expect(quoteModel("vendor/gpt-4o-mini-other")).toMatchObject({ source: "pattern", approved: false })
  expect(quoteModel("unknown")).toMatchObject({ source: "default", approved: false })
  expect(approvedModelRoute("google", "gpt-4o-mini")).toBe(false)
  expect(calculateTokenCostMicroUsd("gpt-4o-mini", 1000, 500)).toBe(450n)
  expect(calculateTokenCostMicroUsd("gpt-4o-mini", 1500, 0)).toBe(225n)
})

it("classifies flat, structured, missing, zero and inconsistent counts without substituting a confirmed zero", () => {
  expect(measureUsage(sdkUsage(usage))).toEqual({ inputTokens: 1000, outputTokens: 500, measurement: "reported" })
  expect(measureUsage(sdkUsage({ raw: { total_tokens: 1500 } }))).toEqual({ inputTokens: 1500, outputTokens: 0, measurement: "total_only" })
  expect(measureUsage({ inputTokens: 0, outputTokens: 0 }).measurement).toBe("reported")
  expect(measureUsage({ inputTokens: 100, totalTokens: 200 })).toMatchObject({ measurement: "derived", outputTokens: 100 })
  expect(measureUsage({ inputTokens: 100 }).measurement).toBe("partial")
  expect(measureUsage(undefined).measurement).toBe("missing")
  for (const bad of [-1, 1.5, Infinity, NaN, 1e12]) expect(measureUsage({ inputTokens: bad }).measurement).toBe("invalid")
  expect(measureUsage({ inputTokens: 2, outputTokens: 3, totalTokens: 6 }).measurement).toBe("invalid")
})

it("registers the failed and successful SDK attempts separately and ignores a duplicate high-level report", async () => {
  const record = vi.fn(async () => {})
  const meter = createCallMeter(scope, record)
  const targets = [{ providerId: "openai", model: "gpt-4o-mini" }, { providerId: "google", model: "gemini-2.0-flash" }]
  const result = await new ModelRouter().run(targets, async target => {
    const model = new MockLanguageModelV3({
      modelId: target.model, doGenerate: async () => {
        expect(create).toHaveBeenCalled()
        if (target.providerId === "openai") throw Object.assign(new Error("busy"), { statusCode: 429 })
        return { content: [{ type: "text" as const, text: "ok" }], finishReason: reason, usage, warnings: [] }
      },
    })
    return meter.wrap(model, "planner", target.providerId).doGenerate({ prompt: [] })
  })
  expect(result.usage).toEqual(usage)
  expect(create.mock.calls.map(([row]) => row.data.provider)).toEqual(["openai", "google"])
  await recordLlmUsageAsync({ ...scope, perCallMetering: true, recordTokenUsage: record }, "dup", { totalTokens: 5 })
  expect(record).toHaveBeenCalledTimes(2)
  expect(record).toHaveBeenNthCalledWith(1, expect.objectContaining({ measurement: "missing", outcome: "failed" }))
  expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelUsed: "gemini-2.0-flash", measurement: "reported", outcome: "complete" }))
  expect(create.mock.calls[0][0].data.id).not.toBe(create.mock.calls[1][0].data.id)
})

it("meters an actual SDK stream once and stores no prompt or provider content", async () => {
  const model = new MockLanguageModelV3({
    modelId: "gpt-4o-mini", doStream: async () => ({
      stream: new ReadableStream({ start(c) {
        c.enqueue({ type: "stream-start", warnings: [] })
        c.enqueue({ type: "text-start", id: "t" })
        c.enqueue({ type: "text-delta", id: "t", delta: "synthetic output" })
        c.enqueue({ type: "text-end", id: "t" })
        c.enqueue({ type: "finish", finishReason: reason, usage })
        c.close()
      } }),
    }),
  })
  const record = vi.fn(async () => {})
  const meter = createCallMeter(scope, record)
  const stream = streamText({ model: meter.wrap(model, "reasoning", "openai", "reasoning:n1"), prompt: "fixture input", maxRetries: 0 })
  expect(await consumeStreamTextOutput(stream, () => {})).toBe("synthetic output")
  expect(record).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "complete", inputTokens: 1000, outputTokens: 500, ttftMs: expect.any(Number) }))
  const serialized = JSON.stringify([create.mock.calls, record.mock.calls])
  expect(serialized).not.toMatch(/fixture input|synthetic output/)
})

it("does not dispatch on failed registration, forbidden pricing or unconfirmed accounting", async () => {
  const dispatch = vi.fn()
  const model = new MockLanguageModelV3({ modelId: "gpt-4o", doGenerate: dispatch })
  const meter = createCallMeter(scope, vi.fn())
  await expect(meter.wrap(model, "planner", "google").doGenerate({ prompt: [] })).rejects.toThrow("UnapprovedPrice")
  expect(create).not.toHaveBeenCalled()
  create.mockRejectedValueOnce(new Error("offline"))
  await expect(meter.wrap(model, "planner", "openai").doGenerate({ prompt: [] })).rejects.toThrow(UsageAccountingError)
  expect(dispatch).not.toHaveBeenCalled()
  expect(() => meter.assertHealthy()).toThrow(UsageAccountingError)
})

it("retains usage when non-streamed output is truncated and marks equivalent search costs", async () => {
  const record = vi.fn(async () => {})
  const meter = createCallMeter(scope, record)
  const model = new MockLanguageModelV3({
    modelId: "gpt-4o-mini", doGenerate: async () => ({
      content: [{ type: "text", text: "partial" }], usage, warnings: [], finishReason: { unified: "length", raw: "length" },
    }),
  })
  const result = await generateText({ model: meter.wrap(model, "planner", "openai"), prompt: "plan", maxRetries: 0 })
  expect(() => requireCompleteGeneration(result)).toThrow("IncompleteOutput:length")
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: "incomplete", outputTokens: 500 }))
  await meter.search("tavily", "query", async () => [])
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ measurement: "search_estimate", modelUsed: "tavily-search" }))
})

it("rejects a lost generation before the next call and never logs the model-supplied step key", async () => {
  const record = vi.fn(async () => {})
  const meter = createCallMeter(scope, record)
  const dispatch = vi.fn(async () => ({ content: [], finishReason: reason, usage, warnings: [] }))
  const model = meter.wrap(new MockLanguageModelV3({ modelId: "gpt-4o", doGenerate: dispatch }), "planner", "openai", "untrusted phrase")
  await model.doGenerate({ prompt: [] })
  expect(create.mock.calls[0][0].data.stepKey).toMatch(/^[a-f0-9]{64}$/)
  expect(lease).toHaveBeenCalledWith(expect.anything(), scope.jobId, 2, 3, "step")
  lease.mockResolvedValueOnce(false)
  await expect(model.doGenerate({ prompt: [] })).rejects.toThrow(UsageAccountingError)
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledTimes(1)
})

it("distinguishes cancellation from failure and retains usage on malformed trailing frames", async () => {
  for (const cancelled of [false, true]) {
    const active = new AbortController()
    const record = vi.fn(async () => {})
    const meter = createCallMeter({ ...scope, signal: active.signal }, record)
    const model = new MockLanguageModelV3({ modelId: "gpt-4o", doStream: async () => ({
      stream: new ReadableStream({ start(c) {
        c.enqueue({ type: "finish", finishReason: reason, usage })
        c.enqueue({ type: "error", error: new Error("fixture") })
        c.close()
      } }),
    }) })
    const { stream } = await meter.wrap(model, "reasoning", "openai").doStream({ prompt: [] })
    if (cancelled) active.abort()
    const reader = stream.getReader()
    while (!(await reader.read()).done) { /* consume */ }
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: cancelled ? "cancelled" : "failed", inputTokens: 1000 }))
  }
})

it.each([1, 512, 1024, 8192, 128000])("records and enforces the %i output budget at the last SDK boundary", async limit => {
  const dispatch = vi.fn(async (_options: { maxOutputTokens?: number }) => ({
    content: [], finishReason: reason, usage, warnings: [],
  }))
  const model = new MockLanguageModelV3({ modelId: "gpt-4o-mini", doGenerate: dispatch })
  const meter = createCallMeter({ ...scope, maxOutputTokens: limit }, vi.fn(async () => {}))
  const wrapped = meter.wrap(model, "reviewer", "openai")
  for (const cap of [undefined, limit + 1, 1]) {
    await wrapped.doGenerate({ prompt: [], maxOutputTokens: cap })
    const expected = Math.min(cap ?? limit, limit)
    expect(dispatch.mock.calls.at(-1)?.[0].maxOutputTokens).toBe(expected)
    expect(create.mock.calls.at(-1)?.[0].data).toMatchObject({ maxOutputTokens: expected, outputLimitPolicyVersion: 1 })
  }
})
