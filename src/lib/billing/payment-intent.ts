import { createHash } from "node:crypto"
import type { Prisma } from "../../../generated/prisma/client"
import { withPersonalOrganization } from "@/lib/auth/tenant"

// A missing response is ambiguous. Use the same provider key only within its guaranteed retention window.
const RETRY_WINDOW = 23 * 60 * 60 * 1000
const REVIEW_WINDOW = 24 * 60 * 60 * 1000

export async function lockPayee(tx: Prisma.TransactionClient, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`
  return !!rows.length
}

export function beginPayment(userId: string, key: string, amountMicroUsd: bigint) {
  // The supplied key is untrusted and may contain personal information. Only retain its digest.
  const requestKey = createHash("sha256").update(key).digest("hex")
  return withPersonalOrganization(userId, async tx => {
    if (!await lockPayee(tx, userId)) return null
    const billing = await tx.userBilling.findUnique({ where: { userId }, select: { billingMode: true } })
    if (billing?.billingMode !== "hosted") return null
    if (await tx.paymentIntent.findFirst({ where: { userId, status: "review" }, select: { id: true } })) return null
    const prior = await tx.paymentIntent.findUnique({ where: { userId_requestKey: { userId, requestKey } } })
    if (prior) {
      if (!["initiated", "open"].includes(prior.status) || prior.amountMicroUsd !== amountMicroUsd ||
          (!prior.sessionId && Date.now() - prior.createdAt.getTime() >= RETRY_WINDOW)) return null
      return prior
    }
    return tx.paymentIntent.create({ data: {
      userId, requestKey, amountMicroUsd, status: "initiated", reviewAt: new Date(Date.now() + REVIEW_WINDOW),
    } })
  })
}

export function bindPayment(userId: string, id: string, sessionId: string) {
  if (!sessionId?.startsWith("cs_")) throw new Error("MissingPaymentSession")
  return withPersonalOrganization(userId, async tx => {
    if (!await lockPayee(tx, userId)) return false
    const { count } = await tx.paymentIntent.updateMany({
      where: { userId, id, status: { in: ["initiated", "open"] }, OR: [{ sessionId: null }, { sessionId }] },
      data: { sessionId, status: "open" },
    })
    return count === 1
  })
}

/** Caller already holds the user lock. A privacy request prevents any new checkout during review. */
export async function preparePaymentErasure(tx: Prisma.TransactionClient, userId: string) {
  const now = new Date()
  await tx.paymentIntent.updateMany({
    where: { userId, status: { in: ["initiated", "open"] } }, data: { status: "review" },
  })
  const pending = await tx.paymentIntent.findFirst({
    where: { userId, status: "review", reviewAt: { gt: now } },
    orderBy: { reviewAt: "desc" }, select: { reviewAt: true },
  })
  if (pending) return pending.reviewAt
  await tx.paymentIntent.updateMany({ where: { userId, status: "review" }, data: { status: "quarantined" } })
  return null
}
