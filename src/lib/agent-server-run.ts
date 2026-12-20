import { createModelPolicy, restrictModelKeys } from "@/lib/llm/model-router"
import { searchScholarlySources } from "@/lib/tools/scholarly-sources"
import { traced } from "@/lib/trace"
import { prepareProjectEvidence } from "@/lib/retrieval/evidence-checkpoint"
import { projectLookupLimit } from "@/lib/retrieval/project-context"
import { calculateTokenCostMicroUsd } from "@/lib/billing/token-pricing"
import { createFileTool } from "@/lib/tools/file-tool"
import { AgentExecutor } from "@/lib/agent-executor"
import { IncompleteOutputError, ModelPolicyError, runtimeKeysFromEnv } from "@/lib/agent/llm-utils"
import type { AgentExecutorDeps, AgentExecutorHooks } from "@/lib/agent/executor-types"
import type { PeerReviewCheckpointData } from "@/lib/agent/peer-review-checkpoint"
import type { ActiveProviderConfig, ChatHistoryEntry } from "@/lib/agent/planner"
import { createCallMeter } from "@/lib/billing/call-meter"
import { isHostedMode } from "@/lib/deployment-mode"
import { createTokenUsageRecorder } from "@/lib/billing/token-audit"

export type AgentRunInput = {
  userId?: string
  projectId?: string
  organizationId?: string
  allowedProviders?: string[]
  userInput: string
  activeProvider: ActiveProviderConfig
  jobId?: string
  executionAttempt?: number
  workerGeneration?: number
  legacySettlement?: boolean
  interventionSessionId?: string
  checkpoint?: AgentExecutorDeps["checkpoint"]
  peerReviewCheckpoint?: PeerReviewCheckpointData | null
  onPeerReviewCheckpoint?: AgentExecutorDeps["onPeerReviewCheckpoint"]
  chatHistory?: ChatHistoryEntry[]
  inference?: AgentExecutorDeps["inference"]
  localOnly?: boolean
  planRetryMessage?: string
  runtimeKeys?: AgentExecutorDeps["runtimeKeys"]
  sourceApiBase?: string
  signal?: AbortSignal
}

export function mergeRuntimeKeysForServer(
  bodyKeys: AgentExecutorDeps["runtimeKeys"] | undefined,
  envKeys: NonNullable<AgentExecutorDeps["runtimeKeys"]>
): NonNullable<AgentExecutorDeps["runtimeKeys"]> {
  return {
    openai: bodyKeys?.openai?.trim() || envKeys.openai,
    anthropic: bodyKeys?.anthropic?.trim() || envKeys.anthropic,
    google: bodyKeys?.google?.trim() || envKeys.google,
    deepseek: bodyKeys?.deepseek?.trim() || envKeys.deepseek,
    tavily: bodyKeys?.tavily?.trim() || envKeys.tavily,
    serper: bodyKeys?.serper?.trim() || envKeys.serper,
  }
}

export async function runAgentOnServer(
  input: AgentRunInput,
  hooks?: AgentExecutorHooks
) {
  // One span per execution attempt, including retrieval, stream consumption
  // and billing. Queue wait and client transport are outside this boundary.
  input.signal?.throwIfAborted()
  const limit = !input.localOnly && input.userId && input.projectId ? projectLookupLimit(input.userInput) : 0
  return traced("agent.run", {
    queued: !!input.jobId, resumed: !!(input.checkpoint?.nodes?.length || input.checkpoint?.completed.size || input.peerReviewCheckpoint),
    projectRetrieval: limit > 0,
  }, () => executeAgent(input, limit, hooks))
}

async function executeAgent(input: AgentRunInput, limit: number, hooks?: AgentExecutorHooks) {
  const envKeys = runtimeKeysFromEnv()
  const runtimeKeys = restrictModelKeys(mergeRuntimeKeysForServer(input.runtimeKeys, envKeys), input.allowedProviders ?? [])
  const billingRecorder = input.userId ? createTokenUsageRecorder(input.userId, input.jobId, input.executionAttempt) : null

  const projectSources = !input.localOnly && input.userId && input.projectId
    ? await prepareProjectEvidence({
        userId: input.userId, projectId: input.projectId, query: input.userInput, limit, signal: input.signal,
        checkpoint: input.checkpoint, legacyReview: !!input.peerReviewCheckpoint,
      }) : undefined
  input.signal?.throwIfAborted()
  const meter = input.userId && billingRecorder ? createCallMeter({
    userId: input.userId, jobId: input.jobId, executionAttempt: input.executionAttempt,
    workerGeneration: input.workerGeneration, hosted: isHostedMode(), legacySettlement: input.legacySettlement,
    maxOutputTokens: input.inference?.maxTokens ?? 1024,
    signal: input.signal,
  }, payload => traced("llm.usage", {
    model: payload.modelUsed, inputTokens: payload.inputTokens, outputTokens: payload.outputTokens,
    measurement: payload.measurement ?? "missing", ttftMs: payload.ttftMs ?? undefined,
  }, async () => billingRecorder.record(payload))) : undefined
  const executor = new AgentExecutor(
    {
      localFileTool: createFileTool(),
      projectSources,
      scholarlySearch: process.env.SCHOLARLY_SEARCH === "0" ? undefined : searchScholarlySources,
      routeModel: createModelPolicy(runtimeKeys, input.signal, input.organizationId ?? input.userId, meter),
      perCallMetering: !!meter,
      meteredSearch: meter?.search,
      userId: input.userId,
      activeProvider: input.activeProvider,
      jobId: input.jobId,
      recordTokenUsage: billingRecorder
        ? payload => traced("llm.usage", {
            model: payload.modelUsed, inputTokens: payload.inputTokens, outputTokens: payload.outputTokens,
            ttftMs: payload.ttftMs ?? undefined,
            costMicroUsd: calculateTokenCostMicroUsd(payload.modelUsed, payload.inputTokens, payload.outputTokens).toString(),
          }, async () => billingRecorder.record(payload))
        : undefined,
      interventionSessionId: input.interventionSessionId ?? input.jobId,
      checkpoint: input.checkpoint,
      peerReviewCheckpoint: input.peerReviewCheckpoint,
      onPeerReviewCheckpoint: input.onPeerReviewCheckpoint,
      inference: input.inference,
      runtimeKeys,
      getRuntimeKeys: () => runtimeKeys,
      search: { tavilyApiKey: runtimeKeys.tavily, serperApiKey: runtimeKeys.serper },
      getChatHistory: () => input.chatHistory ?? [],
      sourceApiBase: input.sourceApiBase,
      signal: input.signal,
      localOnly: input.localOnly,
    },
    hooks
  )

  const assertAccounting = () => {
    meter?.assertHealthy()
    billingRecorder?.assertHealthy()
  }
  const result = await executor.run(input.userInput, input.planRetryMessage ? { planRetryMessage: input.planRetryMessage } : undefined)
    .catch((error: unknown) => {
      // Preserve an explicit generation failure. Never allow approval or automatic re-planning on a lost receipt.
      if (!(error instanceof IncompleteOutputError || error instanceof ModelPolicyError || input.signal?.aborted)) {
        assertAccounting()
      }
      throw error
    })
  assertAccounting()
  return result
}
