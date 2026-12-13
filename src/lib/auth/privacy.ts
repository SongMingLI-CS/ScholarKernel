import type { Prisma } from "../../../generated/prisma/client"
import { prisma } from "@/lib/prisma"
import { objectStore } from "@/lib/storage/object-store"
import { audit } from "./audit"
import { withOrganization } from "./rbac"

async function deleteManuscripts(tx: Prisma.TransactionClient, where: Prisma.LibraryDocumentWhereInput) {
  const documents = await tx.libraryDocument.findMany({ where, select: { objectKey: true, id: true } })
  const keys = documents.flatMap(doc => doc.objectKey ? [doc.objectKey] : [])
  if (keys.length) await tx.pendingObjectDeletion.createMany({ data: keys.map(key => ({ key })), skipDuplicates: true })
  if (documents.length) await tx.libraryDocument.deleteMany({ where: { id: { in: documents.map(doc => doc.id) } } })
  return keys
}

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
    const keys = await deleteManuscripts(tx, { userId })
    await tx.project.deleteMany({ where: { userId } })
    await audit(tx, { orgId: userId, actorId: userId, action: "erase", resourceType: "User", resourceId: userId }, req)
    // Relational cascades remove sessions, credentials, messages, revisions, jobs and settings.
    // The append-only financial and security records contain opaque IDs, never the account profile.
    await tx.user.delete({ where: { id: userId } })
    return keys
  })
  return keys.length ? drainObjectDeletions(keys) : 0
}

export async function cleanupRetention(now = Date.now()) {
  const tenants = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM sk_retention_queue ORDER BY id`
  for (const { id } of tenants) {
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.current_org_id', ${id}, true)`
      // An administrator may have disabled expiry since the queue was enumerated.
      const policy = await tx.organization.findUnique({ where: { id }, select: { retentionDays: true } })
      if (!policy?.retentionDays || policy.retentionDays <= 0) return
      const before = new Date(now - policy.retentionDays * 86_400_000)
      const keys = await deleteManuscripts(tx, {
        organizationId: id, updatedAt: { lt: before }, status: { notIn: ["processing", "queued"] },
      })
      const jobs = await tx.agentJob.deleteMany({
        where: { organizationId: id, updatedAt: { lt: before }, status: { in: ["done","error","cancelled"] } },
      })
      const conversations = await tx.conversation.deleteMany({ where: {
        organizationId: id, updatedAt: { lt: before },
        documents: { none: { updatedAt: { gte: before } } },
        messages: { none: { createdAt: { gte: before } } },
      } })
      await audit(tx, {
        orgId: id, actorId: "system", action: "retention", resourceType: "Organization", resourceId: id,
        metadata: { objects: keys.length, conversations: conversations.count, jobs: jobs.count },
      })
    })
  }
  return drainObjectDeletions()
}
