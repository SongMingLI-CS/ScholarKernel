import { randomUUID } from "node:crypto"
import type { Prisma } from "../../../generated/prisma/client"

import { withPersonalOrganization } from "@/lib/auth/tenant"

import { calculateTokenCost, calculateTokenCostMicroUsd, DEFAULT_FREE_TOKEN_QUOTA, quoteModel } from "./token-pricing"
import { debitLateJobUsage, lockBillingAccount } from "./ledger"
import { UsageAccountingError, measureUsage, type RecordTokenUsageInput } from "./token-usage-bridge"

export type { RecordTokenUsageInput } from "./token-usage-bridge"
export { extractUsageCounts } from "./token-usage-bridge"

export async function ensureUserBilling(userId: string) {
  return withPersonalOrganization(userId, async tx => {
    const account = await tx.userBilling.findUnique({ where: { userId } })
    if (account) return account
    await tx.userBilling.createMany({
      data: [{ userId, tokenQuota: DEFAULT_FREE_TOKEN_QUOTA }], skipDuplicates: true,
    })
    return tx.userBilling.findUniqueOrThrow({ where: { userId } })
  })
}

export async function recordTokenUsage(input: RecordTokenUsageInput): Promise<void> {
  const normalize = (count: number) => Number.isFinite(count) ? Math.min(1_000_000_000, Math.max(0, Math.floor(count))) : 0
  const inputTokens = normalize(input.inputTokens)
  const outputTokens = normalize(input.outputTokens)
  const totalTokens = inputTokens + outputTokens
  if (totalTokens <= 0 && !input.callId) return
  const measurement = input.measurement ?? measureUsage(input).measurement
  const price = quoteModel(input.modelUsed)
  const confirmed = (measurement === "reported" || measurement === "derived") && price.approved
  const estimate = calculateTokenCostMicroUsd(input.modelUsed, inputTokens, outputTokens)
  // An estimate may be displayed. It must not become a new unapproved charge in the settlement sum.
  const charge = confirmed || input.legacySettlement
  const calculatedCost = charge ? calculateTokenCost(input.modelUsed, inputTokens, outputTokens) : 0
  const calculatedCostMicroUsd = charge ? estimate : 0n
  const estimatedCostMicroUsd = confirmed || measurement === "missing" || measurement === "invalid" ? null : estimate

  await withPersonalOrganization(input.userId, async tx => {
    if (input.idempotencyKey) await lockBillingAccount(tx, input.userId)
    else await ensureUserBillingInTx(tx, input.userId)

    if (input.callId) {
      const call = await tx.providerCall.findFirst({
        where: { id: input.callId, userId: input.userId, jobId: input.jobId ?? null, executionAttempt: input.executionAttempt ?? null },
        select: { model: true },
      })
      if (!call || call.model !== input.modelUsed) throw new Error("UsageCallMismatch")
    }
    const data = {
      callId: input.callId ?? null, measurement, outcome: input.outcome ?? null,
      priceVersion: price.priceVersion, priceSource: price.source, canonicalModel: price.canonical, estimatedCostMicroUsd,
      userId: input.userId, jobId: input.jobId ?? null, executionAttempt: input.executionAttempt ?? null,
      idempotencyKey: input.idempotencyKey ?? null, modelUsed: input.modelUsed, inputTokens, outputTokens,
      calculatedCost, calculatedCostMicroUsd, ttftMs: input.ttftMs ?? null,
    }
    if (input.idempotencyKey) {
      const inserted = await tx.tokenAuditLog.createMany({ data: [data], skipDuplicates: true })
      if (!inserted.count) {
        const prior = await tx.tokenAuditLog.findUniqueOrThrow({ where: { idempotencyKey: input.idempotencyKey } })
        if (prior.userId !== data.userId || prior.jobId !== data.jobId || prior.executionAttempt !== data.executionAttempt ||
            prior.modelUsed !== data.modelUsed || (prior.callId ?? null) !== data.callId ||
            (prior.measurement != null && prior.measurement !== measurement) || (prior.outcome ?? null) !== data.outcome ||
            prior.inputTokens !== inputTokens || prior.outputTokens !== outputTokens) {
          throw new Error("UsageIdempotencyConflict")
        }
        return
      }
    } else {
      await tx.tokenAuditLog.create({ data })
    }
    if (input.jobId && input.executionAttempt !== undefined && input.idempotencyKey) {
      await debitLateJobUsage(tx, {
        userId: input.userId, jobId: input.jobId, executionAttempt: input.executionAttempt,
      }, calculatedCostMicroUsd, input.idempotencyKey)
    }
    await tx.userBilling.update({
      where: { userId: input.userId },
      data: {
        tokenUsed: { increment: totalTokens },
        totalSpent: { increment: calculatedCost },
      },
    })
  })
}

async function ensureUserBillingInTx(tx: Prisma.TransactionClient, userId: string) {
  await tx.userBilling.upsert({
    where: { userId },
    create: { userId, tokenQuota: DEFAULT_FREE_TOKEN_QUOTA, tokenUsed: 0, totalSpent: 0 },
    update: {},
  })
}

export function recordTokenUsageAsync(input: RecordTokenUsageInput): void {
  void recordTokenUsage(input).catch(() => {
    console.error("[billing] legacy token audit write failed")
  })
}

export function createTokenUsageRecorder(userId: string, jobId?: string, executionAttempt?: number) {
  let writeFailed = false
  const record = async (input: Omit<RecordTokenUsageInput, "userId" | "jobId">) => {
    const entry = { ...input, userId, jobId, executionAttempt, idempotencyKey: input.idempotencyKey ?? `audit:${randomUUID()}` }
    for (let attempt = 1; ; attempt++) {
      try {
        await recordTokenUsage(entry)
        return
      } catch {
        if (attempt >= 3) {
          writeFailed = true
          console.error("[billing] token audit write failed after retries", jobId, executionAttempt)
          throw new UsageAccountingError()
        }
        await new Promise(resolve => setTimeout(resolve, 50 * attempt))
      }
    }
  }
  return { record, assertHealthy() { if (writeFailed) throw new UsageAccountingError() } }
}
