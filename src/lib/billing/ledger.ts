import { lockPayee } from "./payment-intent"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import type { BillingLedgerType, Prisma } from "../../../generated/prisma/client"
import { QuotaExceededError } from "./quota-error"
import { DEFAULT_FREE_TOKEN_QUOTA } from "./token-pricing"

type Tx = Prisma.TransactionClient
type Balance = {
  balanceMicroUsd: bigint
  heldMicroUsd: bigint
}
type LockedAccount = Balance & {
  tokenQuota: number
  tokenUsed: number
  billingMode: string
}

export type JobCreditRef = { userId: string; jobId: string; executionAttempt: number }
type LedgerInput = Omit<Prisma.BillingLedgerUncheckedCreateInput, "balanceAfterMicroUsd" | "heldAfterMicroUsd" | "id" | "createdAt">
type CreditInput = {
  userId: string; amountMicroUsd: bigint; idempotencyKey: string; type: "topup" | "grant"; metadata?: Prisma.InputJsonValue
}

export { estimateJobCredits } from "./reservation"

export async function lockBillingAccount(tx: Tx, userId: string): Promise<LockedAccount> {
  await tx.userBilling.createMany({
    data: [{ userId, tokenQuota: DEFAULT_FREE_TOKEN_QUOTA }],
    skipDuplicates: true,
  })
  const [account] = await tx.$queryRaw<LockedAccount[]>`
    SELECT "balanceMicroUsd", "heldMicroUsd", "tokenQuota", "tokenUsed", "billingMode"
    FROM "UserBilling" WHERE "userId" = ${userId} FOR UPDATE
  `
  if (!account) throw new Error("BillingAccountUnavailable")
  return account
}

function withinTransaction<T>(userId: string, tx: Tx | undefined, fn: (tx: Tx) => Promise<T>) {
  return tx ? fn(tx) : withPersonalOrganization(userId, fn)
}

async function append(tx: Tx, entry: LedgerInput, balance: Balance) {
  return tx.billingLedger.create({ data: {
    ...entry, balanceAfterMicroUsd: balance.balanceMicroUsd, heldAfterMicroUsd: balance.heldMicroUsd,
  } })
}

async function findReserve(tx: Tx, ref: JobCreditRef) {
  return tx.billingLedger.findFirst({ where: { ...ref, type: "reserve" } })
}

async function findClose(tx: Tx, ref: JobCreditRef) {
  return tx.billingLedger.findFirst({ where: { ...ref, heldDeltaMicroUsd: { lt: 0n } } })
}

function checkIdempotent(entry: { userId: string; type: BillingLedgerType; amountMicroUsd: bigint }, input: CreditInput) {
  if (entry.userId !== input.userId || entry.type !== input.type || entry.amountMicroUsd !== input.amountMicroUsd) {
    throw new Error("BillingIdempotencyConflict")
  }
}

export function creditBalance(input: CreditInput, tx?: Tx) {
  if (input.amountMicroUsd <= 0n) throw new Error("InvalidCreditAmount")
  return withinTransaction(input.userId, tx, async db => {
    await lockBillingAccount(db, input.userId)
    const existing = await db.billingLedger.findUnique({ where: { idempotencyKey: input.idempotencyKey } })
    if (existing) {
      checkIdempotent(existing, input)
      return existing
    }
    const updated = await db.userBilling.update({
      where: { userId: input.userId }, data: { balanceMicroUsd: { increment: input.amountMicroUsd } },
    })
    return append(db, { ...input, heldDeltaMicroUsd: 0n }, updated)
  })
}

export function reserveJobCredits(input: JobCreditRef & { estimatedMicroUsd: bigint; idempotencyKey: string }, tx?: Tx) {
  if (input.estimatedMicroUsd <= 0n) throw new Error("InvalidReservationAmount")
  return withinTransaction(input.userId, tx, async db => {
    const { estimatedMicroUsd, idempotencyKey, ...ref } = input
    await lockBillingAccount(db, ref.userId)
    const existing = await findReserve(db, ref)
    if (existing) {
      if (existing.idempotencyKey !== idempotencyKey || existing.heldDeltaMicroUsd !== estimatedMicroUsd) {
        throw new Error("BillingReservationConflict")
      }
      return existing
    }
    const [updated] = await db.$queryRaw<Balance[]>`
      UPDATE "UserBilling"
      SET "heldMicroUsd" = "heldMicroUsd" + ${estimatedMicroUsd}, "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      WHERE "userId" = ${ref.userId} AND "balanceMicroUsd" - "heldMicroUsd" >= ${estimatedMicroUsd}
      RETURNING "balanceMicroUsd", "heldMicroUsd"
    `
    if (!updated) throw new QuotaExceededError("Hosted 余额不足，请充值后重试。")
    return append(db, { ...ref, idempotencyKey, type: "reserve", amountMicroUsd: 0n, heldDeltaMicroUsd: estimatedMicroUsd }, updated)
  })
}

async function closeHold(db: Tx, ref: JobCreditRef, idempotencyKey: string, actualMicroUsd: bigint, type: "settle" | "refund" | "expire") {
  if (actualMicroUsd < 0n) throw new Error("InvalidSettlementAmount")
  const reserved = await findReserve(db, ref)
  if (!reserved) return null
  const closed = await findClose(db, ref)
  if (closed) return closed

  const held = reserved.heldDeltaMicroUsd
  const [updated] = await db.$queryRaw<Balance[]>`
    UPDATE "UserBilling"
    SET "heldMicroUsd" = "heldMicroUsd" - ${held}, "balanceMicroUsd" = "balanceMicroUsd" - ${actualMicroUsd},
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE "userId" = ${ref.userId} AND "heldMicroUsd" >= ${held}
    RETURNING "balanceMicroUsd", "heldMicroUsd"
  `
  if (!updated) throw new Error("BillingHoldInvariant")
  if (actualMicroUsd > held) console.warn("[billing] usage exceeded the reservation", ref.jobId, ref.executionAttempt)
  return append(db, { ...ref, idempotencyKey, type, amountMicroUsd: -actualMicroUsd, heldDeltaMicroUsd: -held }, updated)
}

export function settleJobCredits(input: JobCreditRef & { actualMicroUsd: bigint; idempotencyKey: string }, tx?: Tx) {
  return withinTransaction(input.userId, tx, async db => {
    const { actualMicroUsd, idempotencyKey, ...ref } = input
    await lockBillingAccount(db, ref.userId)
    return closeHold(db, ref, idempotencyKey, actualMicroUsd, "settle")
  })
}

export function releaseJobHold(input: JobCreditRef & { idempotencyKey: string; expired?: boolean }, tx?: Tx) {
  return withinTransaction(input.userId, tx, async db => {
    const { idempotencyKey, expired, ...ref } = input
    await lockBillingAccount(db, ref.userId)
    return closeHold(db, ref, idempotencyKey, 0n, expired ? "expire" : "refund")
  })
}

/** Caller holds the billing-row lock before updating the corresponding job. */
export async function settleRecordedJobUsage(tx: Tx, ref: JobCreditRef, terminal: "done" | "error" | "cancelled" | "expired") {
  if (!await findReserve(tx, ref)) return null
  const { _sum } = await tx.tokenAuditLog.aggregate({ where: ref, _sum: { calculatedCostMicroUsd: true } })
  const actual = _sum.calculatedCostMicroUsd ?? 0n
  const type = actual > 0n || terminal === "done" ? "settle" : terminal === "expired" ? "expire" : "refund"
  return closeHold(tx, ref, `job:${ref.jobId}:${ref.executionAttempt}:close`, actual, type)
}

/** Called for a newly inserted audit row with the same user lock. */
export async function debitLateJobUsage(tx: Tx, ref: JobCreditRef, amount: bigint, usageKey: string) {
  if (amount <= 0n || !await findClose(tx, ref)) return
  const updated = await tx.userBilling.update({
    where: { userId: ref.userId }, data: { balanceMicroUsd: { decrement: amount } },
  })
  await append(tx, {
    ...ref, idempotencyKey: `late:${usageKey}`, type: "settle", amountMicroUsd: -amount, heldDeltaMicroUsd: 0n,
  }, updated)
}

export type PaymentTopup = { intentId?: string; provider: "stripe"; eventId: string; sessionId: string; userId: string; amountMicroUsd: bigint }

export function recordPaymentTopup(payment: PaymentTopup) {
  return withPersonalOrganization(payment.userId, async tx => {
    const event = await tx.billingWebhookEvent.createMany({
      data: [{ provider: payment.provider, eventId: payment.eventId }], skipDuplicates: true,
    })
    if (!event.count) return
    const exists = await lockPayee(tx, payment.userId)
    const intent = await tx.paymentIntent.findFirst({
      where: { userId: payment.userId, ...(payment.intentId ? { id: payment.intentId } : { sessionId: payment.sessionId }) },
    })
    if ((payment.intentId && !intent) || (intent && (intent.amountMicroUsd !== payment.amountMicroUsd ||
        (intent.sessionId && intent.sessionId !== payment.sessionId)))) throw new Error("PaymentIntentMismatch")
    if (!exists || intent?.status === "quarantined") {
      // Late paid event for an erased account. Keep a single minimal item for reconciliation.
      if (intent) {
        if (intent.status !== "paid") await tx.paymentIntent.update({
          where: { id: intent.id }, data: { status: "quarantined", sessionId: payment.sessionId },
        })
      } else if (!await tx.billingLedger.findUnique({ where: { idempotencyKey: "checkout:stripe:" + payment.sessionId } })) {
        await tx.paymentIntent.createMany({ data: [{
          userId: payment.userId, sessionId: payment.sessionId, requestKey: "legacy:" + payment.sessionId,
          amountMicroUsd: payment.amountMicroUsd, status: "quarantined", reviewAt: new Date(),
        }], skipDuplicates: true })
      }
      return
    }
    if (intent) await tx.paymentIntent.update({
      where: { id: intent.id }, data: { status: "paid", sessionId: payment.sessionId },
    })
    await creditBalance({
      userId: payment.userId, amountMicroUsd: payment.amountMicroUsd, type: "topup",
      idempotencyKey: `checkout:${payment.provider}:${payment.sessionId}`,
      metadata: { provider: payment.provider, sessionId: payment.sessionId, eventId: payment.eventId },
    }, tx)
  })
}
