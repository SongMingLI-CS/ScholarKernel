import { wrapLanguageModel } from "ai"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { TaskBudgetError, TaskBudgetGuard } from "./task-budget"

export type BudgetModelDetails = { provider: string; model: string; purpose?: string; signal?: AbortSignal }

/** UTF-8 bytes are a conservative token upper bound; the fixed overhead covers message/tool framing. */
export function estimateModelInputUpperBound(params: LanguageModelV3CallOptions): number {
  let serialized: string
  try {
    const tokenBearing = { ...params }
    Reflect.deleteProperty(tokenBearing, "abortSignal")
    Reflect.deleteProperty(tokenBearing, "headers")
    serialized = JSON.stringify(tokenBearing)
  } catch {
    throw new TaskBudgetError("BudgetInputUnmeasurable")
  }
  if (typeof serialized !== "string") throw new TaskBudgetError("BudgetInputUnmeasurable")
  const promptCount = Array.isArray(params.prompt) ? params.prompt.length : 1
  const toolCount = Array.isArray(params.tools) ? params.tools.length : 0
  return new TextEncoder().encode(serialized).byteLength + 64 + promptCount * 16 + toolCount * 32
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    const reason = signal.reason
    throw reason instanceof Error ? reason : new DOMException("Aborted", "AbortError")
  }
}

/** Wrap every provider call at the lowest AI SDK model boundary so internal nodes share one durable Job ledger. */
export function budgetLanguageModel(model: LanguageModelV3, guard: TaskBudgetGuard | undefined, details: BudgetModelDetails): LanguageModelV3 {
  if (!guard) return model
  if (model.specificationVersion !== "v3") throw new TaskBudgetError("BudgetUnsupportedModelVersion")

  const prepare = async (params: LanguageModelV3CallOptions) => {
    throwIfAborted(details.signal ?? params.abortSignal)
    const snapshot = await guard.snapshot()
    const requestedOutput = (params as LanguageModelV3CallOptions & { maxOutputTokens?: number }).maxOutputTokens
    const outputBound = typeof requestedOutput === "number" ? requestedOutput : snapshot.policy.maxOutputTokens
    const reservation = await guard.reserveNext(details.provider, details.model, estimateModelInputUpperBound(params), outputBound, details.purpose)
    try {
      throwIfAborted(details.signal ?? params.abortSignal)
      await guard.sent(reservation.id)
    } catch (error) {
      await guard.cancelUnsent(reservation.id, "cancelled-before-provider-send")
      throw error
    }
    return reservation.id
  }

  const middleware = {
    specificationVersion: "v3" as const,
    wrapGenerate: async ({ doGenerate, params }: { doGenerate: () => PromiseLike<Awaited<ReturnType<LanguageModelV3["doGenerate"]>>>; params: LanguageModelV3CallOptions }) => {
      const id = await prepare(params)
      try {
        const result = await doGenerate()
        await guard.settle(id, result.usage)
        return result
      } catch (error) {
        await guard.uncertain(id, error instanceof Error ? error.name : "provider-error")
        if (error instanceof TaskBudgetError) throw error
        throw new TaskBudgetError("BudgetProviderOutcomeUnknown", { cause: error })
      }
    },
    wrapStream: async ({ doStream, params }: { doStream: () => PromiseLike<Awaited<ReturnType<LanguageModelV3["doStream"]>>>; params: LanguageModelV3CallOptions }) => {
      const id = await prepare(params)
      let result: Awaited<ReturnType<LanguageModelV3["doStream"]>>
      try {
        result = await doStream()
      } catch (error) {
        await guard.uncertain(id, error instanceof Error ? error.name : "provider-stream-error")
        if (error instanceof TaskBudgetError) throw error
        throw new TaskBudgetError("BudgetProviderOutcomeUnknown", { cause: error })
      }

      const reader = result.stream.getReader()
      let settled = false
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        async pull(controller) {
          try {
            const next = await reader.read()
            if (next.done) {
              if (!settled) {
                settled = true
                await guard.uncertain(id, "BudgetUsageUnknown")
                controller.error(new TaskBudgetError("BudgetUsageUnknown"))
              } else controller.close()
              return
            }
            if (next.value.type === "tool-call") await guard.toolRound(id)
            if (next.value.type === "finish") {
              await guard.settle(id, next.value.usage)
              settled = true
            }
            controller.enqueue(next.value)
          } catch (error) {
            if (!settled) {
              settled = true
              await guard.uncertain(id, error instanceof Error ? error.name : "provider-stream-error")
            }
            controller.error(error)
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason) } catch { /* the provider stream may already have failed */ }
          if (!settled) {
            settled = true
            await guard.uncertain(id, "cancelled-after-provider-send")
          }
        },
      })
      return { ...result, stream }
    },
  }
  return wrapLanguageModel({ model, middleware })
}
