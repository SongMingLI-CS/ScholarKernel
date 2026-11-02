import { describe, expect, it } from "vitest"
import { TaskBudgetGuard, freshBudget, type BudgetPolicy, type BudgetStore } from "@/lib/agent/task-budget"

const policy: BudgetPolicy = { currency: "CNY", maxCalls: 2, maxToolRounds: 1, maxInputTokens: 1000, maxOutputTokens: 100,
  maxCostMicroCny: 5000, models: [{ provider: "fixture", model: "model", inputMicroCnyPerToken: 2, outputMicroCnyPerToken: 8 }], externalToolsAllowed: false }
function fixture(overrides: Partial<BudgetPolicy> = {}) {
  let state = freshBudget({ ...policy, ...overrides })
  const store: BudgetStore = async mutate => { const next = structuredClone(state); const result = mutate(next); state = next; return result }
  return { guard: new TaskBudgetGuard(store, "epoch-1"), snapshot: () => state }
}
const usage = { inputTokens: { total: 100 }, outputTokens: { total: 20 } }

describe("shared task budget journal", () => {
  it("reserves worst-case cost, marks send and settles real usage once", async () => {
    const { guard, snapshot } = fixture()
    await guard.reserve("a", "fixture", "model", 200, 100)
    expect(snapshot().heldMicroCny).toBe(1200)
    await guard.sent("a"); await guard.settle("a", usage)
    expect(snapshot()).toMatchObject({ heldMicroCny: 0, spentMicroCny: 360 })
    await expect(guard.settle("a", usage)).rejects.toThrow("BudgetCallState")
    await expect(guard.reserve("a", "fixture", "model", 200, 100)).rejects.toThrow("BudgetReplayBlocked")
  })
  it("caps calls, output/input/context and whole-task reserved cost", async () => {
    const { guard } = fixture({ maxCalls: 1 })
    await expect(guard.reserve("too-long", "fixture", "model", 1001, 100)).rejects.toThrow("BudgetInputLimit")
    await expect(guard.reserve("too-much", "fixture", "model", 100, 101)).rejects.toThrow("BudgetOutputLimit")
    await guard.reserve("one", "fixture", "model", 1000, 100)
    await expect(guard.reserve("two", "fixture", "model", 1, 1)).rejects.toThrow("BudgetCallLimit")
    const small = fixture({ maxCostMicroCny: 1000 }).guard
    await expect(small.reserve("a", "fixture", "model", 1000, 100)).rejects.toThrow("BudgetCostLimit")
  })
  it("persists missing usage as uncertain and keeps reservation, blocks further calls", async () => {
    const { guard, snapshot } = fixture()
    await guard.reserve("a", "fixture", "model", 100, 100); await guard.sent("a")
    await expect(guard.settle("a", undefined)).rejects.toThrow("BudgetUsageUnknown")
    expect(snapshot().calls[0].status).toBe("uncertain")
    expect(snapshot().heldMicroCny).toBe(1000)
    await expect(guard.reserve("b", "fixture", "model", 1, 1)).rejects.toThrow("BudgetUnresolvedCall")
  })
  it("new worker epoch never resets or replays in-flight reservations", async () => {
    let state = freshBudget(policy)
    const store: BudgetStore = async mutate => mutate(state)
    const old = new TaskBudgetGuard(store, "old")
    await old.reserve("a", "fixture", "model", 200, 100); await old.sent("a")
    const recovered = new TaskBudgetGuard(store, "replacement")
    await expect(recovered.reserve("b", "fixture", "model", 1, 1)).rejects.toThrow("BudgetUnresolvedCall")
    expect(state.calls).toHaveLength(1); expect(state.heldMicroCny).toBe(1200)
    state = structuredClone(state)
  })
  it("unknown model cannot use fallback prices and tool round cap is shared", async () => {
    const { guard, snapshot } = fixture()
    await expect(guard.reserve("a", "cloud", "other", 1, 1)).rejects.toThrow("BudgetModelNotAllowed")
    await guard.toolRound("a")
    await guard.toolRound("a") // duplicate delivery is idempotent
    await expect(guard.toolRound("b")).rejects.toThrow("BudgetToolLimit")
    expect(snapshot().toolRounds).toEqual(["a"])
  })
  it("usage above reservation records known spend and blocks remaining work", async () => {
    const { guard, snapshot } = fixture()
    await guard.reserve("a", "fixture", "model", 100, 100); await guard.sent("a")
    await expect(guard.settle("a", { inputTokens: { total: 101 }, outputTokens: { total: 20 } })).rejects.toThrow("BudgetUsageExceeded")
    expect(snapshot().spentMicroCny).toBe(362)
    await expect(guard.reserve("b", "fixture", "model", 1, 1)).rejects.toThrow("BudgetStopped")
  })
})
