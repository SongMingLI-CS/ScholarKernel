import { NextResponse } from "next/server"
import { isHostedMode } from "@/lib/deployment-mode"

import { ensureUserBilling } from "./token-audit"

import { QuotaExceededError } from "./quota-error"

export { QuotaExceededError }

export async function getBillingSnapshot(userId: string) {
  return billingSnapshot(await ensureUserBilling(userId))
}

export type BillingFields = Pick<Awaited<ReturnType<typeof ensureUserBilling>>,
  "tokenQuota" | "tokenUsed" | "totalSpent" | "balanceMicroUsd" | "heldMicroUsd" | "planTier" | "billingMode" | "cycleResetAt">

export function billingSnapshot(billing: BillingFields) {
  const remaining = Math.max(0, billing.tokenQuota - billing.tokenUsed)
  const usagePercent =
    billing.tokenQuota > 0 ? Math.min(100, Math.round((billing.tokenUsed / billing.tokenQuota) * 100)) : 100
  const hosted = isHostedMode()
  const available = hosted ? billing.balanceMicroUsd - billing.heldMicroUsd : null
  const credits = available === null ? undefined : {
    balanceMicroUsd: String(billing.balanceMicroUsd),
    heldMicroUsd: String(billing.heldMicroUsd),
    availableMicroUsd: String(available),
    planTier: billing.planTier,
    billingMode: billing.billingMode,
    cycleResetAt: billing.cycleResetAt?.toISOString() ?? null,
  }
  return {
    ...(credits ? { credits } : {}),
    tokenQuota: billing.tokenQuota,
    tokenUsed: billing.tokenUsed,
    totalSpent: billing.totalSpent,
    remaining,
    usagePercent,
    quotaExceeded: available === null ? billing.tokenUsed >= billing.tokenQuota : available <= 0n,
  }
}

export async function assertQuotaAvailable(userId: string): Promise<void> {
  const snapshot = await getBillingSnapshot(userId)
  if (snapshot.quotaExceeded) {
    throw new QuotaExceededError()
  }
}

export function jsonQuotaExceeded(message?: string) {
  return NextResponse.json(
    {
      error: "Quota Exceeded",
      code: 402,
      message: message ?? "您的免费学术配额已耗尽，请升级商业套餐。",
    },
    { status: 402 }
  )
}
