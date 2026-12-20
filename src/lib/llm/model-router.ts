import type { CallMeter } from "@/lib/billing/call-meter"
import { wrapLanguageModel } from "ai"
import { modelRoutes } from "./route-config"
import { ModelPolicyError, buildGenModelForActiveProvider, type GenModel } from "@/lib/agent/llm-utils"
import type { AgentExecutorDeps } from "@/lib/agent/executor-types"
import { providerLabel } from "@/lib/ops/observability"
import { traced } from "@/lib/trace"

type Target = { providerId: string; model: string }
export type ModelRole = "planner" | "query_rewrite" | "reasoning" | "peer_review" | "direct_chat" | "citation_verify"

export class ModelRouter {
  private failures = new Map<string, number[]>()
  private rotations = new Map<string, number>()

  constructor(private now = Date.now) {}

  nextKey(provider: string, keys: string[]) {
    const index = (this.rotations.get(provider) ?? 0) % keys.length
    this.rotations.set(provider, index + 1)
    return keys[index]
  }

  async run<T extends Target, R>(targets: T[], invoke: (target: T) => Promise<R>): Promise<R> {
    let last: unknown = new Error("ModelCircuitOpen")
    for (const target of targets) {
      const key = target.providerId
      const recent = () => (this.failures.get(key) || []).filter(t => t > this.now() - 60000)
      if (recent().length >= 3) continue
      try {
        return await traced("llm.request", { provider: providerLabel(key) }, () => invoke(target))
      } catch (error) {
        const status = Number((error as { statusCode?: number })?.statusCode)
        if (status !== 429 && !(status >= 500 && status < 600)) throw error
        this.failures.set(key, [...recent(), this.now()].slice(-3))
        console.warn("[model router] provider failed", providerLabel(key), status)
        last = error
      }
    }
    throw last
  }
}

const router = new ModelRouter()

export function restrictModelKeys(keys: NonNullable<AgentExecutorDeps["runtimeKeys"]>, allowed: string[]) {
  if (!allowed.length) return keys
  const filtered = { ...keys }
  for (const field of ["openai", "anthropic", "google", "deepseek"] as const) {
    if (!allowed.includes(field === "deepseek" ? "deepseek_openai_compat" : field)) delete filtered[field]
  }
  return filtered
}

/** Select before the stream opens. Never replay a partially consumed answer. */
export function createModelPolicy(keys: AgentExecutorDeps["runtimeKeys"], signal?: AbortSignal, userId?: string, meter?: CallMeter) {
  const raw = process.env.LLM_MODEL_ROUTES
  const policy = raw ? modelRoutes.parse(JSON.parse(raw)) : {}
  const authorize = async (providerId?: string) => {
    signal?.throwIfAborted()
    if (!userId) return
    if (!providerId) throw new ModelPolicyError()
    try {
      await (await import("@/lib/auth/rbac")).assertProviderAllowed(userId, providerId)
    } catch {
      throw new ModelPolicyError()
    }
    signal?.throwIfAborted()
  }
  return (role: ModelRole, fallback: GenModel, providerId?: string, stepKey?: string): GenModel => {
    const targets = providerId === "ollama" ? undefined : policy[role]
    if (!targets && !userId && !meter) return fallback
    if (typeof fallback === "string") throw new ModelPolicyError()
    if (!targets) {
      // Proxy both SDK versions at invocation time. A handle may outlive an approval pause.
      const monitored = meter?.wrap(fallback, role, providerId ?? "unknown", stepKey) ?? fallback
      return new Proxy(monitored, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target)
          if (prop !== "doGenerate" && prop !== "doStream") return value
          return async (...args: unknown[]) => {
            await authorize(providerId)
            return Reflect.apply(value, target, args)
          }
        },
      })
    }
    if (fallback.specificationVersion !== "v3") throw new ModelPolicyError()
    let actual = fallback.modelId
    const select = async (target: typeof targets[number]) => {
      await authorize(target.providerId)
      const field = target.providerId === "deepseek_openai_compat" ? "deepseek" : target.providerId
      const configured = process.env[field.toUpperCase() + "_API_KEYS"]?.split(",").map(k => k.trim()).filter(Boolean)
      const apiKey = configured?.length ? router.nextKey(field, configured) : keys?.[field]
      const model = buildGenModelForActiveProvider(target, { [field]: apiKey }, target.model, signal)
      if (typeof model === "string" || model.specificationVersion !== "v3") throw new Error("UnsupportedModel")
      actual = model.modelId
      return meter?.wrap(model, role, target.providerId, stepKey) ?? model
    }
    const wrapped = wrapLanguageModel({
      model: fallback,
      middleware: {
        specificationVersion: "v3",
        wrapGenerate: ({ params }) => router.run(targets, async t => (await select(t)).doGenerate(params)),
        wrapStream: ({ params }) => router.run(targets, async t => (await select(t)).doStream(params)),
      },
    })
    return Object.defineProperty(wrapped, "modelId", { get: () => actual })
  }
}
