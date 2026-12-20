import { preparePaymentErasure } from "@/lib/billing/payment-intent"
import { prisma } from "@/lib/prisma"
import { objectStore } from "@/lib/storage/object-store"
import { audit } from "./audit"
import { withOrganization } from "./rbac"
import { expireScopedData, type RetentionMode } from "./retention"

/** Persist deletion intents atomically; an S3 failure leaves the row for the next maintenance pass. */
export async function drainObjectDeletions(keys?: string[], queue = prisma.pendingObjectDeletion) {
  const filter = keys ? { in: keys } : {}
  // Walk past failed keys instead of retrying the same first page forever. New intents
  // past the high-water mark are left to the next pass, even under continuous traffic.
  const last = await queue.findFirst({ where: { key: filter }, orderBy: { key: "desc" }, select: { key: true } })
  let cursor: string | undefined
  while (last) {
    const page = await queue.findMany({
      where: { key: { ...filter, gt: cursor, lte: last.key } }, orderBy: { key: "asc" }, take: 100,
    })
    for (const { key, createdAt } of page) {
      cursor = key
      try {
        await objectStore().delete(key)
        await queue.deleteMany({ where: { key, createdAt } })
      } catch {
        console.warn("[privacy] Object deletion deferred for retry")
      }
    }
    if (page.length < 100 || cursor === last.key) break
  }
  return queue.count({ where: { key: filter } })
}

export class PaymentReviewPending extends Error {
  constructor(readonly retryAt: Date) { super("PaymentReviewPending") }
}

export async function eraseAccount(userId: string, req: Request) {
  const keys = await withOrganization(userId, userId, "manage", async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`
    const active = await tx.agentJob.findFirst({
      where: { userId, status: { in: ["pending", "running", "waiting_approval"] } }, select: { id: true },
    })
    const team = await tx.organizationMember.findFirst({
      where: { userId, role: "owner", organizationId: { not: userId } }, select: { userId: true },
    })
    if (active || team) throw new Error("AccountInUse")
    const retryAt = await preparePaymentErasure(tx, userId)
    // Commit the review state before reporting a conflict to the caller.
    if (retryAt) return { retryAt }
    // Account removal is all-or-nothing. Persist every object intent, but
    // never materialize an unbounded key list in the web process.
    const keys = await tx.$queryRaw<{ key: string }[]>`
      WITH removed AS (
        DELETE FROM "LibraryDocument" WHERE "userId" = ${userId} AND "organizationId" = ${userId}
        RETURNING "objectKey" AS key
      ), queued AS (
        INSERT INTO "PendingObjectDeletion" (key)
        SELECT key FROM removed WHERE key IS NOT NULL ON CONFLICT DO NOTHING
      )
      SELECT key FROM removed WHERE key IS NOT NULL LIMIT 101`
    await tx.project.deleteMany({ where: { userId } })
    await audit(tx, { orgId: userId, actorId: userId, action: "erase", resourceType: "User", resourceId: userId }, req)
    // Relational cascades remove sessions, credentials, messages, revisions, jobs and settings.
    // The append-only financial and security records contain opaque IDs, never the account profile.
    await tx.user.delete({ where: { id: userId } })
    return keys.map(row => row.key)
  })
  if (!Array.isArray(keys)) throw new PaymentReviewPending(keys.retryAt)
  if (!keys.length) return 0
  // Maintenance drains larger queues. Never report that the account still
  // exists solely because an external operation failed after COMMIT.
  if (keys.length > 100) return keys.length
  try {
    return await drainObjectDeletions(keys)
  } catch {
    console.warn("[privacy] Object deletion deferred for retry")
    return keys.length
  }
}

export async function cleanupRetention(mode: RetentionMode = "dry-run", now = Date.now(), db = prisma) {
  const summary = await expireScopedData(db, mode, now)
  const pendingObjectDeletions = mode === "apply"
    ? await drainObjectDeletions(undefined, db.pendingObjectDeletion)
    : await db.pendingObjectDeletion.count()
  return { ...summary, pendingObjectDeletions }
}
