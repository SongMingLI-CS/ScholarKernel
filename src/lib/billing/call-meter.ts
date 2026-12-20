import { outputTokenLimit } from "./reservation"
import { createHash, randomUUID } from "node:crypto"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"
import type { GenModel } from "@/lib/agent/llm-utils"
import { approvedModelRoute, estimateSearchTokenUsage } from "./token-pricing"
import { measureUsage, UsageAccountingError, type CallOutcome, type RecordTokenUsageInput, type UsageCountsInput } from "./token-usage-bridge"

type Attempt = { role: string; provider: string; model: string; stepKey?: string; maxOutputTokens?: number; outputLimitPolicyVersion?: number }
type Scope = {
  userId: string; jobId?: string; executionAttempt?: number; workerGeneration?: number
  legacySettlement?: boolean; hosted: boolean; signal?: AbortSignal; maxOutputTokens?: number
}
type RecordUsage = (input: RecordTokenUsageInput) => Promise<void>
export type MeteredSearch = (
  provider: "tavily" | "serper", query: string, search: () => Promise<AcademicSearchHit[]>
) => Promise<AcademicSearchHit[]>
type Model = Exclude<GenModel, string>
type Finish = (outcome: CallOutcome, usage?: UsageCountsInput, ttftMs?: number | null) => Promise<void>

const fields = (object: unknown): Record<string, unknown> =>
  typeof object === "object" && object != null ? object as Record<string, unknown> : {}

/** AI SDK V3 wraps each total in a breakdown. V2 reports flat counts. Never persist raw provider metadata. */
export function sdkUsage(value: unknown): UsageCountsInput {
  const raw = fields(value)
  const count = (v: unknown) => {
    const n = typeof v === "object" && v != null ? fields(v).total : v
    return n == null || typeof n === "number" ? n : Number.NaN
  }
  return {
    inputTokens: count(raw.inputTokens), outputTokens: count(raw.outputTokens),
    totalTokens: count(raw.totalTokens ?? fields(raw.raw).total_tokens),
  }
}

function completion(reason: unknown): CallOutcome {
  const kind = fields(reason).unified ?? reason
  return kind === "stop" || kind === "tool-calls" ? "complete" : "incomplete"
}

function meteredStream(stream: ReadableStream<unknown>, finish: Finish, start: number, signal?: AbortSignal) {
  const reader = stream.getReader()
  let ttft: number | null = null
  let errorSeen = false
  let completed: { outcome: CallOutcome; usage: UsageCountsInput } | undefined
  const finalize = (fallback: CallOutcome) =>
    finish(signal?.aborted ? "cancelled" : errorSeen ? "failed" : fallback, completed?.usage, ttft)
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          await finalize(completed?.outcome ?? "incomplete")
          controller.close()
          return
        }
        const part = fields(value)
        if (part.type === "text-delta" && (part.delta || part.textDelta)) ttft ??= Math.round(performance.now() - start)
        if (part.type === "error" || completed) errorSeen = true
        if (part.type === "finish") {
          completed ??= { outcome: completion(part.finishReason), usage: sdkUsage(part.usage) }
        }
        controller.enqueue(value)
      } catch (error) {
        await finalize("failed")
        controller.error(error)
      }
    },
    async cancel(reason) {
      await Promise.all([reader.cancel(reason), finalize("cancelled")])
    },
  })
}

export function createCallMeter(scope: Scope, record: RecordUsage) {
  const { userId, jobId, executionAttempt, workerGeneration, signal } = scope
  let failed = false
  const begin = async (attempt: Attempt): Promise<Finish> => {
    signal?.throwIfAborted()
    if (failed) throw new UsageAccountingError()
    if (scope.hosted && !scope.legacySettlement && !approvedModelRoute(attempt.provider, attempt.model)) {
      throw new Error("UnapprovedPrice")
    }
    const callId = randomUUID()
    try {
      const { withPersonalOrganization } = await import("@/lib/auth/tenant")
      await withPersonalOrganization(userId, async tx => {
        if (jobId) {
          const { lockWorkerLease } = await import("@/lib/agent-job-lease")
          if (executionAttempt == null || workerGeneration == null ||
              !await lockWorkerLease(tx, jobId, executionAttempt, workerGeneration, "step")) {
            throw new Error("InactiveWorkerLease")
          }
        }
        // Step keys may include model-generated identifiers. Only a stable correlation value leaves the workflow.
        const stepKey = attempt.stepKey ? createHash("sha256").update(attempt.stepKey).digest("hex") : undefined
        return tx.providerCall.create({
          data: { id: callId, userId, jobId, executionAttempt, workerGeneration, ...attempt, stepKey }, select: { id: true },
        })
      })
    } catch {
      failed = true
      throw new UsageAccountingError()
    }
    let closed: Promise<void> | undefined
    return (outcome, usage, ttftMs) => {
      const counts = measureUsage(usage)
      closed ??= record({
        userId, jobId, executionAttempt, callId, idempotencyKey: "call:" + callId, modelUsed: attempt.model,
        ...counts, measurement: attempt.role === "search" && usage ? "search_estimate" : counts.measurement,
        legacySettlement: scope.legacySettlement, outcome, ttftMs,
      }).catch(() => {
        failed = true
        throw new UsageAccountingError()
      })
      return closed
    }
  }

  // Proxy only the actual invocation. A routed 429 followed by success creates two distinct attempts.
  const wrap = <T extends Model>(model: T, role: string, provider: string, stepKey?: string): T => new Proxy(model, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== "doGenerate" && prop !== "doStream") return value
      if (typeof value !== "function") throw new Error("UnsupportedModel")
      return async (...args: unknown[]) => {
        // Inspect the final SDK options, including tool steps and routed fallback models.
        const options = fields(args[0])
        const requested = typeof options.maxOutputTokens === "number" ? options.maxOutputTokens : undefined
        const ceiling = outputTokenLimit(scope.maxOutputTokens ?? requested)
        const maxOutputTokens = requested === undefined ? ceiling : Math.min(ceiling, outputTokenLimit(requested))
        args[0] = { ...options, maxOutputTokens }
        const finish = await begin({
          role, provider, stepKey, model: target.modelId, maxOutputTokens, outputLimitPolicyVersion: 1,
        })
        const started = performance.now()
        try {
          signal?.throwIfAborted()
          const result = await Reflect.apply(value, target, args) as Record<string, unknown>
          if (prop === "doStream") {
            return { ...result, stream: meteredStream(result.stream as ReadableStream<unknown>, finish, started, signal) }
          }
          await finish(completion(result.finishReason), sdkUsage(result.usage))
          return result
        } catch (error) {
          await finish(signal?.aborted ? "cancelled" : "failed")
          throw error
        }
      }
    },
  })
  const search: MeteredSearch = async (provider, query, execute) => {
    const close = await begin({ role: "search", provider, model: provider + "-search" })
    try {
      signal?.throwIfAborted()
      const hits = await execute()
      const chars = hits.reduce((sum, hit) => sum + hit.title.length + (hit.snippet?.length ?? 0), 0)
      await close("complete", { inputTokens: estimateSearchTokenUsage(query, chars), outputTokens: 0 })
      return hits
    } catch (error) {
      await close(signal?.aborted ? "cancelled" : "failed")
      throw error
    }
  }
  return { wrap, search, assertHealthy() { if (failed) throw new UsageAccountingError() } }
}
export type CallMeter = ReturnType<typeof createCallMeter>
