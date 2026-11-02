import { describe, expect, it, vi } from "vitest"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { TaskBudgetGuard, freshBudget, type BudgetPolicy, type BudgetStore } from "@/lib/agent/task-budget"
import { budgetLanguageModel } from "@/lib/agent/budgeted-model"

const policy: BudgetPolicy = { currency: "CNY", maxCalls: 2, maxToolRounds: 1, maxInputTokens: 1000, maxOutputTokens: 100,
  maxCostMicroCny: 5000, models: [{ provider: "fixture", model: "model", inputMicroCnyPerToken: 2, outputMicroCnyPerToken: 8 }], externalToolsAllowed: false }
function fixture() {
  let state = freshBudget(policy)
  const store: BudgetStore = async mutate => { const copy = structuredClone(state); const result = mutate(copy); state = copy; return result }
  return { guard: new TaskBudgetGuard(store, "epoch"), snapshot: () => state }
}
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 3, text: 3, reasoning: 0 } }
const params = (prompt: string, maxOutputTokens = 20) => ({ prompt: [{ role: "user", content: [{ type: "text", text: prompt }] }], maxOutputTokens } as unknown as LanguageModelV3CallOptions)

function model(overrides: Partial<LanguageModelV3> = {}) {
  const generate = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] }))
  const stream = new ReadableStream<LanguageModelV3StreamPart>({ start(controller) {
    controller.enqueue({ type: "finish", usage, finishReason: { unified: "stop", raw: undefined } })
    controller.close()
  } })
  const value = { specificationVersion: "v3", provider: "fixture", modelId: "model", supportedUrls: {}, doGenerate: generate, doStream: vi.fn(async () => ({ stream })), ...overrides }
  return { value: value as unknown as LanguageModelV3, generate }
}

describe("budgeted AI SDK model middleware", () => {
  it("reserves before generation and settles returned provider Usage", async () => {
    const { guard, snapshot } = fixture()
    const original = model()
    const wrapped = budgetLanguageModel(original.value, guard, { provider: "fixture", model: "model", purpose: "unit-test" })
    await wrapped.doGenerate(params("Academic evidence"))
    expect(original.generate).toHaveBeenCalledOnce()
    expect(snapshot()).toMatchObject({ heldMicroCny: 0, spentMicroCny: 44, calls: [{ purpose: "unit-test", status: "completed", inputTokens: 10, outputTokens: 3 }] })
  })
  it("rejects oversized prompt before calling the provider", async () => {
    const { guard } = fixture()
    const original = model()
    const wrapped = budgetLanguageModel(original.value, guard, { provider: "fixture", model: "model" })
    await expect(wrapped.doGenerate(params("x".repeat(2000)))).rejects.toThrow("BudgetInputLimit")
    expect(original.generate).not.toHaveBeenCalled()
  })
  it("keeps unknown-usage transport errors held and prevents automatic replay", async () => {
    const { guard, snapshot } = fixture()
    const original = model({ doGenerate: async () => { throw new Error("socket reset after send") } })
    const wrapped = budgetLanguageModel(original.value, guard, { provider: "fixture", model: "model" })
    await expect(wrapped.doGenerate(params("hello"))).rejects.toThrow("BudgetProviderOutcomeUnknown")
    expect(snapshot().heldMicroCny).toBeGreaterThan(0)
    expect(snapshot().calls[0].status).toBe("uncertain")
    await expect(wrapped.doGenerate(params("hello again"))).rejects.toThrow("BudgetUnresolvedCall")
  })
  it("settles only after the real stream finish Usage arrives", async () => {
    const { guard, snapshot } = fixture()
    const original = model()
    const wrapped = budgetLanguageModel(original.value, guard, { provider: "fixture", model: "model" })
    const result = await wrapped.doStream(params("streamed evidence"))
    const reader = result.stream.getReader()
    while (!(await reader.read()).done) { /* consume the terminal usage part */ }
    expect(snapshot()).toMatchObject({ heldMicroCny: 0, spentMicroCny: 44, calls: [{ status: "completed" }] })
  })
  it("records an interrupted stream as uncertain instead of free usage", async () => {
    const { guard, snapshot } = fixture()
    const original = model({ doStream: async () => ({ stream: new ReadableStream<LanguageModelV3StreamPart>({ start(controller) { controller.enqueue({ type: "text-delta", id: "x", delta: "partial" }); controller.close() } }) }) })
    const wrapped = budgetLanguageModel(original.value, guard, { provider: "fixture", model: "model" })
    const result = await wrapped.doStream(params("stream"))
    const reader = result.stream.getReader()
    await reader.read(); await expect(reader.read()).rejects.toThrow("BudgetUsageUnknown")
    expect(snapshot().heldMicroCny).toBeGreaterThan(0)
    expect(snapshot().calls[0].status).toBe("uncertain")
  })
})
