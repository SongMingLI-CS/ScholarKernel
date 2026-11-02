import { prisma } from "@/lib/prisma"
import { createFileTool } from "@/lib/tools/file-tool"
import { createOwnedDocumentReader } from "@/lib/document-service"
import { AgentExecutor } from "@/lib/agent-executor"
import { normalizeModelId, runtimeKeysFromEnv } from "@/lib/agent/llm-utils"
import type { AgentExecutorDeps, AgentExecutorHooks } from "@/lib/agent/executor-types"
import type { PeerReviewCheckpointData } from "@/lib/agent/peer-review-checkpoint"
import type { ActiveProviderConfig, ChatHistoryEntry } from "@/lib/agent/planner"
import { createTokenUsageRecorder } from "@/lib/billing/token-audit"
import { searchConversationDocumentChunks } from "@/lib/document/search-conversation-chunks"
import { createAgentJob, markAgentJobRunning, completeAgentJob, failAgentJob, cancelAgentJob } from "@/lib/agent-jobs"
import { createPrismaTaskBudgetGuard } from "@/lib/agent/task-budget-store"
import { serverBudgetPolicy, type BudgetPolicy, type TaskBudgetGuard } from "@/lib/agent/task-budget"

export type AgentRunInput = {
  userId?: string
  userInput: string
  activeProvider: ActiveProviderConfig
  jobId?: string
  leaseOwner?: string
  /** Internal injection point for deterministic Fake Provider tests. */
  taskBudgetGuard?: TaskBudgetGuard
  retrieveLocalEvidence?: AgentExecutorDeps["retrieveLocalEvidence"]
  conversationId?: string
  interventionSessionId?: string
  peerReviewCheckpoint?: PeerReviewCheckpointData | null
  onPeerReviewCheckpoint?: AgentExecutorDeps["onPeerReviewCheckpoint"]
  chatHistory?: ChatHistoryEntry[]
  inference?: AgentExecutorDeps["inference"]
  localOnly?: boolean
  planRetryMessage?: string
  runtimeKeys?: AgentExecutorDeps["runtimeKeys"]
  sourceApiBase?: string
  signal?: AbortSignal
  resumeCheckpoint?: AgentExecutorDeps["resumeCheckpoint"]
  suspendForIntervention?: boolean
  flushCheckpoint?: AgentExecutorDeps["flushCheckpoint"]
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
  const envKeys = runtimeKeysFromEnv()
  const runtimeKeys = mergeRuntimeKeysForServer(input.runtimeKeys, envKeys)
  let jobId = input.jobId
  let createdHere = false
  let budgetGuard = input.taskBudgetGuard
  let externalToolsAllowed = true
  if (input.userId) {
    const provider = input.activeProvider.providerId
    const model = normalizeModelId(provider, input.activeProvider.model)
    let initialPolicy: BudgetPolicy | undefined
    if (!jobId) initialPolicy = serverBudgetPolicy(provider, model)
    if (!jobId) {
      const job = await createAgentJob(input.userId, { userInput: input.userInput, provider: input.activeProvider })
      await markAgentJobRunning(job.id)
      jobId = job.id
      createdHere = true
    }
    if (!budgetGuard) {
      const job = await prisma.agentJob.findFirst({ where: { id: jobId, userId: input.userId } })
      if (!job) throw new Error("BudgetJobNotFound")
      const config = job.runConfig && typeof job.runConfig === "object" && !Array.isArray(job.runConfig)
        ? job.runConfig as Record<string, unknown>
        : {}
      const hasBudget = config.taskBudget !== undefined
      const allowInitialLegacyState = job.executionMode !== "durable" && !hasBudget && job.checkpoint == null && job.attempt === 0
      if (allowInitialLegacyState && !initialPolicy) initialPolicy = serverBudgetPolicy(provider, model)
      budgetGuard = createPrismaTaskBudgetGuard({
        jobId, userId: input.userId, leaseOwner: job.executionMode === "durable" ? (input.leaseOwner ?? job.leaseOwner) : null,
        initialPolicy, allowInitialLegacyState,
      })
      externalToolsAllowed = (await budgetGuard.snapshot()).policy.externalToolsAllowed
    }
    if (input.taskBudgetGuard) externalToolsAllowed = (await budgetGuard!.snapshot()).policy.externalToolsAllowed
  }
  const billingRecorder = input.userId ? createTokenUsageRecorder(input.userId, jobId) : null

  const usageWrites: Promise<unknown>[] = []
  const executor = new AgentExecutor(
    {
      localFileTool: createFileTool(createOwnedDocumentReader(input.userId)),
      readDocument: createOwnedDocumentReader(input.userId),
      userId: input.userId,
      conversationId: input.conversationId,
      activeProvider: input.activeProvider,
      jobId,
      taskBudgetGuard: budgetGuard,
      externalToolsAllowed,
      trackUsageWrite: write => { usageWrites.push(write) },
      recordTokenUsage: billingRecorder
        ? (payload) => billingRecorder.record(payload)
        : undefined,
      interventionSessionId: input.interventionSessionId ?? jobId,
      getInterventionDecision: input.userId && jobId ? async (nodeId) => {
        const saved = await prisma.agentIntervention.findFirst({ where: { jobId, userId: input.userId, nodeId } })
        if (!saved) return null
        return saved.action === "redirect" ? { action: "redirect", instruction: saved.instruction ?? "" } : { action: "approve" }
      } : undefined,
      peerReviewCheckpoint: input.peerReviewCheckpoint,
      onPeerReviewCheckpoint: input.onPeerReviewCheckpoint,
      inference: input.inference,
      runtimeKeys,
      getRuntimeKeys: () => runtimeKeys,
      search: { tavilyApiKey: runtimeKeys.tavily, serperApiKey: runtimeKeys.serper },
      retrieveLocalEvidence: input.retrieveLocalEvidence ?? (input.userId && input.conversationId
        ? (query) => searchConversationDocumentChunks(input.userId!, input.conversationId!, query)
        : undefined),
      getChatHistory: () => input.chatHistory ?? [],
      sourceApiBase: input.sourceApiBase,
      signal: input.signal,
      localOnly: input.localOnly || !externalToolsAllowed,
      resumeCheckpoint: input.resumeCheckpoint,
      suspendForIntervention: input.suspendForIntervention,
      flushCheckpoint: input.flushCheckpoint,
    },
    hooks
  )

  try {
    const result = await executor.run(input.userInput, input.planRetryMessage ? { planRetryMessage: input.planRetryMessage } : undefined)
    if (createdHere && jobId) await completeAgentJob(jobId, result, { phase: result.status, nodes: result.nodes, sources: result.sources })
    return result
  } catch (error) {
    if (createdHere && jobId) {
      if (input.signal?.aborted) await cancelAgentJob(jobId, { phase: "cancelled" })
      else await failAgentJob(jobId, error, { phase: "error" })
    }
    throw error
  } finally {
    await Promise.all(usageWrites)
    await billingRecorder?.flush()
  }
}
