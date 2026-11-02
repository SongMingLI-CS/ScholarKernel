import { prisma } from "@/lib/prisma"
import { Prisma } from "../../../generated/prisma/client"
import { freshBudget, TaskBudgetError, TaskBudgetGuard, validateBudgetPolicy, type BudgetPolicy, type BudgetStore, type TaskBudgetState } from "./task-budget"

export type TaskBudgetJobContext = {
  jobId: string
  userId: string
  leaseOwner: string | null
  initialPolicy?: BudgetPolicy
  allowInitialLegacyState?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function restoreState(value: unknown): TaskBudgetState {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.calls) || !Array.isArray(value.toolRounds) ||
    !Number.isSafeInteger(value.heldMicroCny) || !Number.isSafeInteger(value.spentMicroCny) ||
    (value.heldMicroCny as number) < 0 || (value.spentMicroCny as number) < 0 || !isRecord(value.policy)) throw new TaskBudgetError("BudgetStateCorrupt")
  const state = value as unknown as TaskBudgetState
  validateBudgetPolicy(state.policy)
  const allowedStatuses = new Set(["reserved", "sent", "completed", "uncertain", "not_sent"])
  const ids = new Set<string>()
  let held = 0
  let spent = 0
  for (const call of state.calls) {
    if (!isRecord(call) || typeof call.id !== "string" || typeof call.epoch !== "string" || typeof call.provider !== "string" || typeof call.model !== "string" ||
      ![call.inputBound, call.outputBound, call.reservedMicroCny].every(Number.isSafeInteger) || typeof call.status !== "string" || !allowedStatuses.has(call.status)) {
      throw new TaskBudgetError("BudgetStateCorrupt")
    }
    if (ids.has(call.id) || (call.inputBound as number) < 0 || (call.outputBound as number) < 1 || (call.reservedMicroCny as number) < 0) throw new TaskBudgetError("BudgetStateCorrupt")
    ids.add(call.id)
    if (call.status === "reserved" || call.status === "sent" || call.status === "uncertain") held += call.reservedMicroCny as number
    if (call.status === "completed") {
      if (!Number.isSafeInteger(call.costMicroCny) || (call.costMicroCny as number) < 0) throw new TaskBudgetError("BudgetStateCorrupt")
      spent += call.costMicroCny as number
    }
  }
  if (!state.toolRounds.every(round => typeof round === "string")) throw new TaskBudgetError("BudgetStateCorrupt")
  if (!Number.isSafeInteger(held) || !Number.isSafeInteger(spent) || held !== state.heldMicroCny || spent !== state.spentMicroCny ||
    state.calls.length > state.policy.maxCalls || state.toolRounds.length > state.policy.maxToolRounds || new Set(state.toolRounds).size !== state.toolRounds.length ||
    (state.stopped !== undefined && typeof state.stopped !== "string")) throw new TaskBudgetError("BudgetStateCorrupt")
  return structuredClone(state)
}

/** Each mutation locks its AgentJob row so concurrent model calls cannot over-reserve. */
export function createPrismaTaskBudgetGuard(context: TaskBudgetJobContext): TaskBudgetGuard {
  const store: BudgetStore = async (mutate, options) => prisma.$transaction(async tx => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "AgentJob" WHERE "id" = ${context.jobId} AND "userId" = ${context.userId} FOR UPDATE`)
    if (locked.length !== 1) throw new TaskBudgetError("BudgetJobNotFound")
    const job = await tx.agentJob.findUniqueOrThrow({ where: { id: context.jobId } })
    if (job.status !== "running") throw new TaskBudgetError("BudgetJobInactive")
    if (job.cancelRequested && !options?.allowCancellation) throw new TaskBudgetError("BudgetJobCancelled")
    if (context.leaseOwner === null) {
      if (job.executionMode === "durable" || job.leaseOwner !== null) throw new TaskBudgetError("BudgetLeaseRequired")
    } else if (job.leaseOwner !== context.leaseOwner || !job.leaseExpiresAt || job.leaseExpiresAt <= new Date()) {
      throw new TaskBudgetError("BudgetLeaseLost")
    }

    const config = isRecord(job.runConfig) ? job.runConfig : {}
    let state: TaskBudgetState
    if (config.taskBudget !== undefined) state = restoreState(config.taskBudget)
    else if (context.allowInitialLegacyState && context.initialPolicy && job.executionMode !== "durable") state = freshBudget(context.initialPolicy)
    else throw new TaskBudgetError("BudgetStateMissing")

    const result = mutate(state)
    const runConfig = { ...config, taskBudget: state }
    await tx.agentJob.update({ where: { id: context.jobId }, data: { runConfig: JSON.parse(JSON.stringify(runConfig)) as Prisma.InputJsonValue } })
    return result
  }, { maxWait: 5_000, timeout: 10_000 })

  return new TaskBudgetGuard(store, context.leaseOwner ?? `legacy-${context.jobId}`)
}
