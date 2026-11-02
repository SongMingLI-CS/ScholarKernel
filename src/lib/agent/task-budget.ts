/** Per-job accounting in integer micro-CNY. Unknown Usage never means free. */
export type BudgetPolicy = {
  currency: "CNY"; maxCalls: number; maxToolRounds: number; maxInputTokens: number; maxOutputTokens: number
  maxCostMicroCny: number; externalToolsAllowed: boolean
  models: Array<{ provider: string; model: string; inputMicroCnyPerToken: number; outputMicroCnyPerToken: number }>
}
export type BudgetCall = {
  id: string; epoch: string; provider: string; model: string; purpose?: string; inputBound: number; outputBound: number
  reservedMicroCny: number; status: "reserved" | "sent" | "completed" | "uncertain" | "not_sent"
  inputTokens?: number; outputTokens?: number; costMicroCny?: number; reason?: string
}
export type TaskBudgetState = { version: 1; policy: BudgetPolicy; heldMicroCny: number; spentMicroCny: number; calls: BudgetCall[]; toolRounds: string[]; stopped?: string }
export type BudgetStore = <T>(mutate: (state: TaskBudgetState) => T, options?: { allowCancellation?: boolean }) => Promise<T>
export class TaskBudgetError extends Error {
  constructor(message: string, options?: { cause?: unknown }) { super(message, options); this.name = "TaskBudgetError" }
}
const fail = (message: string): never => { throw new TaskBudgetError(message) }
const integer = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0

export function validateBudgetPolicy(policy: BudgetPolicy): BudgetPolicy {
  if (!policy || policy.currency !== "CNY" || typeof policy.externalToolsAllowed !== "boolean" ||
    ![policy.maxCalls, policy.maxToolRounds, policy.maxInputTokens, policy.maxOutputTokens, policy.maxCostMicroCny].every(integer) ||
    policy.maxCalls < 1 || policy.maxCalls > 128 || policy.maxToolRounds > 128 || policy.maxInputTokens < 1 || policy.maxInputTokens > 1_000_000 || policy.maxOutputTokens < 1 || policy.maxOutputTokens > 100_000 ||
    !policy.models?.length || policy.models.length > 16 || policy.models.some(m => !m.provider || !m.model || !integer(m.inputMicroCnyPerToken) || !integer(m.outputMicroCnyPerToken)) ||
    new Set(policy.models.map(m => `${m.provider}\0${m.model}`)).size !== policy.models.length) fail("BudgetPolicyInvalid")
  for (const model of policy.models) {
    if (!Number.isSafeInteger(policy.maxInputTokens * model.inputMicroCnyPerToken + policy.maxOutputTokens * model.outputMicroCnyPerToken)) fail("BudgetPolicyOverflow")
  }
  return structuredClone(policy)
}
export function freshBudget(policy: BudgetPolicy): TaskBudgetState {
  return { version: 1, policy: validateBudgetPolicy(policy), heldMicroCny: 0, spentMicroCny: 0, calls: [], toolRounds: [] }
}
export function serverBudgetPolicy(provider: string, model: string): BudgetPolicy {
  const configured = typeof process !== "undefined" ? process.env.AGENT_TASK_BUDGET_POLICY : undefined
  if (configured) {
    const policy = validateBudgetPolicy(JSON.parse(configured))
    if (!policy.models.some(m => m.provider === provider && m.model === model)) return fail("BudgetModelNotConfigured")
    return policy
  }
  // Cloud prices must be explicitly approved by the operator, never a guessed fallback tariff.
  if (provider !== "ollama") return fail("BudgetPricingNotConfigured")
  return freshBudget({ currency: "CNY", maxCalls: 12, maxToolRounds: 4, maxInputTokens: 64000, maxOutputTokens: 2048, maxCostMicroCny: 0,
    externalToolsAllowed: false, models: [{ provider, model, inputMicroCnyPerToken: 0, outputMicroCnyPerToken: 0 }] }).policy
}

export class TaskBudgetGuard {
  constructor(private store: BudgetStore, private epoch: string) {}
  private reserveInState(state: TaskBudgetState, id: string, provider: string, model: string, inputBound: number, outputBound: number, purpose?: string) {
    const p = state.policy
    if (state.stopped) fail("BudgetStopped: " + state.stopped)
    if (state.calls.some(c => c.id === id)) fail("BudgetReplayBlocked")
    if (state.calls.some(c => c.status === "uncertain" || (c.status !== "completed" && c.status !== "not_sent" && c.epoch !== this.epoch))) fail("BudgetUnresolvedCall")
    if (state.calls.length >= p.maxCalls) fail("BudgetCallLimit")
    if (!integer(inputBound) || inputBound > p.maxInputTokens) fail("BudgetInputLimit")
    if (!integer(outputBound) || outputBound < 1 || outputBound > p.maxOutputTokens) fail("BudgetOutputLimit")
    const rate = p.models.find(m => m.provider === provider && m.model === model)
    if (!rate) fail("BudgetModelNotAllowed")
    const reservedMicroCny = inputBound * rate!.inputMicroCnyPerToken + outputBound * rate!.outputMicroCnyPerToken
    if (state.spentMicroCny + state.heldMicroCny + reservedMicroCny > p.maxCostMicroCny) fail("BudgetCostLimit")
    state.calls.push({ id, epoch: this.epoch, provider, model, purpose, inputBound, outputBound, reservedMicroCny, status: "reserved" })
    state.heldMicroCny += reservedMicroCny
    return { outputBound, reservedMicroCny }
  }
  async reserve(id: string, provider: string, model: string, inputBound: number, outputBound: number, purpose?: string) {
    return this.store(state => {
      return this.reserveInState(state, id, provider, model, inputBound, outputBound, purpose)
    })
  }
  /** Allocates the id and reserves usage in one store transaction. */
  async reserveNext(provider: string, model: string, inputBound: number, outputBound: number, purpose?: string) {
    return this.store(state => {
      const id = `call-${String(state.calls.length + 1).padStart(6, "0")}`
      this.reserveInState(state, id, provider, model, inputBound, outputBound, purpose)
      return { id, outputBound }
    })
  }
  async sent(id: string) {
    await this.store(state => {
      const call = state.calls.find(c => c.id === id)
      if (!call || call.status !== "reserved" || call.epoch !== this.epoch) fail("BudgetCallState")
      call!.status = "sent"
    })
  }
  async uncertain(id: string, reason: string) {
    await this.store(state => {
      const call = state.calls.find(c => c.id === id)
      if (call && call.status !== "completed") { call.status = "uncertain"; call.reason = reason }
    }, { allowCancellation: true })
  }
  /** A request rejected before transport send has no provider charge. */
  async cancelUnsent(id: string, reason: string) {
    await this.store(state => {
      const call = state.calls.find(c => c.id === id)
      if (!call || call.status !== "reserved" || call.epoch !== this.epoch) return
      state.heldMicroCny -= call.reservedMicroCny
      call.status = "not_sent"
      call.reason = reason
    }, { allowCancellation: true })
  }
  async settle(id: string, usage: unknown) {
    const problem = await this.store(state => {
      const call = state.calls.find(c => c.id === id)
      if (!call || call.status !== "sent" || call.epoch !== this.epoch) fail("BudgetCallState")
      const u = usage as { inputTokens?: { total?: number }; outputTokens?: { total?: number } } | undefined
      const input = u?.inputTokens?.total, output = u?.outputTokens?.total
      if (!integer(input) || !integer(output)) {
        call!.status = "uncertain"; call!.reason = "BudgetUsageUnknown"; return call!.reason
      }
      const rate = state.policy.models.find(m => m.provider === call!.provider && m.model === call!.model)!
      const cost = input! * rate.inputMicroCnyPerToken + output! * rate.outputMicroCnyPerToken
      if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(state.spentMicroCny + cost)) {
        call!.status = "uncertain"; state.stopped = "BudgetCostOverflow"; return state.stopped
      }
      state.heldMicroCny -= call!.reservedMicroCny; state.spentMicroCny += cost
      Object.assign(call!, { status: "completed", inputTokens: input, outputTokens: output, costMicroCny: cost })
      if (input! > call!.inputBound || output! > call!.outputBound || state.spentMicroCny + state.heldMicroCny > state.policy.maxCostMicroCny) {
        state.stopped = "BudgetUsageExceeded"; return state.stopped
      }
      return null
    }, { allowCancellation: true })
    if (problem) fail(problem)
  }
  async toolRound(id: string, external = false) {
    await this.store(state => {
      if (state.stopped) fail("BudgetStopped")
      if (external && !state.policy.externalToolsAllowed) fail("BudgetExternalToolDisabled")
      if (state.toolRounds.includes(id)) return
      if (state.toolRounds.length >= state.policy.maxToolRounds) fail("BudgetToolLimit")
      state.toolRounds.push(id)
    })
  }
  snapshot() { return this.store(state => structuredClone(state)) }
}
