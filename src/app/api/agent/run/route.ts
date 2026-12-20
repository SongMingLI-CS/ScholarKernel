import { enforceRateLimit } from "@/lib/rate-limit"
import { inlineAgentEnabled } from "@/lib/agent-queue"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { persistAgentJobError } from "@/lib/agent-jobs"
import { assertQuotaAvailable, jsonQuotaExceeded, QuotaExceededError } from "@/lib/billing/quota-gate"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import type { ActiveProviderConfig, ChatHistoryEntry } from "@/lib/agent/planner"
import type { AgentExecutorDeps } from "@/lib/agent/executor-types"

type AgentRunBody = {
  jobId?: string
  userInput?: string
  provider?: ActiveProviderConfig
  chatHistory?: ChatHistoryEntry[]
  inference?: AgentExecutorDeps["inference"]
  localOnly?: boolean
  planRetryMessage?: string
  runtimeKeys?: AgentExecutorDeps["runtimeKeys"]
}

function isValidProvider(p: unknown): p is ActiveProviderConfig {
  if (!p || typeof p !== "object") return false
  const rec = p as Record<string, unknown>
  return typeof rec.providerId === "string" && typeof rec.model === "string"
}

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  if (!inlineAgentEnabled()) return jsonError("Use /api/agent/jobs", 410)

  const body = await parseJsonBody<AgentRunBody>(req)
  if (typeof body?.userInput !== "string" || !body.userInput.trim() || !isValidProvider(body.provider)) {
    return jsonError("Invalid body: userInput and provider required", 400)
  }

  if (body.localOnly) return jsonError("Local text runs in the browser", 400)
  if (body.runtimeKeys !== undefined) return jsonError("Provider keys are managed by the server", 400)
  const provider = { providerId: body.provider.providerId, model: body.provider.model }
  if (body.provider.providerId === "ollama") {
    const baseUrl = process.env.AGENT_OLLAMA_BASE_URL
    if (body.provider.baseUrl && body.provider.baseUrl !== baseUrl && !/^http:\/\/(localhost|127\.0\.0\.1):11434\/?$/.test(body.provider.baseUrl)) {
      return jsonError("Invalid Ollama upstream", 400)
    }
  } else if (body.provider.baseUrl) {
    return jsonError("Provider upstream is managed by the server", 400)
  }

  try {
    await assertQuotaAvailable(userId)
  } catch (e) {
    if (e instanceof QuotaExceededError) return jsonQuotaExceeded(e.message)
    throw e
  }

  try {
    const { runAgentOnServer } = await import("@/lib/agent-server-run")
    const result = await runAgentOnServer({
      userId,
      userInput: body.userInput.trim(),
      activeProvider: {
        ...provider,
        ...(provider.providerId === "ollama" ? { baseUrl: process.env.AGENT_OLLAMA_BASE_URL } : {}),
      },
      chatHistory: body.chatHistory,
      inference: body.inference,
      localOnly: body.localOnly,
      planRetryMessage: body.planRetryMessage,
      signal: req.signal,
    })
    return jsonOk(result)
  } catch {
    const error = new Error("Agent run failed")
    await persistAgentJobError(userId, error, {
      jobId: body.jobId,
      userInput: body.userInput.trim(),
      provider,
    })
    console.error("[POST /api/agent/run] execution failed")
    return jsonError(error.message, 500)
  }
}
