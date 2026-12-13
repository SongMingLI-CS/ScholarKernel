import { Prisma, type PrismaClient } from "../../../generated/prisma/client"
import { audit } from "./audit"

export type RetentionMode = "dry-run" | "apply"
type Policy = { id: string; retentionDays: number }
type Counts = { manuscripts: number; objects: number; conversations: number; jobs: number }
const pageSize = 100

/** Preview and apply deliberately share these predicates and a fixed UTC cutoff. */
function candidates(id: string, before: Date) {
  const active = Prisma.sql`a."organizationId" = ${id} AND a.status IN ('pending','running','waiting_approval')`
  return {
    manuscripts: Prisma.sql`d."organizationId" = ${id} AND d."updatedAt" < ${before}
      AND d.status IN ('ready','failed','uploading') AND d."ingestLeaseUntil" IS NULL
      AND NOT EXISTS (SELECT FROM "AgentJob" a WHERE ${active} AND a."runConfig"->>'projectId' = d."projectId")`,
    jobs: Prisma.sql`j."organizationId" = ${id} AND j."updatedAt" < ${before}
      AND j.status IN ('done','error','cancelled') AND j."workerLeaseUntil" IS NULL AND j."quotaHoldTokens" = 0`,
    conversations: Prisma.sql`c."organizationId" = ${id} AND c."updatedAt" < ${before}
      AND NOT EXISTS (SELECT FROM "Document" d WHERE d."conversationId" = c.id AND d."updatedAt" >= ${before})
      AND NOT EXISTS (SELECT FROM "Message" m WHERE m."conversationId" = c.id AND m."createdAt" >= ${before})
      AND NOT EXISTS (SELECT FROM "AgentJob" a WHERE ${active} AND a."runConfig"->>'conversationId' = c.id)`,
  }
}

type Filters = ReturnType<typeof candidates>
async function preview(tx: Prisma.TransactionClient, where: Filters) {
  const [counts] = await tx.$queryRaw<Counts[]>`
    SELECT count(*)::int AS manuscripts, count(d."objectKey")::int AS objects,
      (SELECT count(*)::int FROM "AgentJob" j WHERE ${where.jobs}) AS jobs,
      (SELECT count(*)::int FROM "Conversation" c WHERE ${where.conversations}) AS conversations
    FROM "LibraryDocument" d WHERE ${where.manuscripts}`
  return counts
}

async function applyPage(tx: Prisma.TransactionClient, id: string, where: Filters) {
  // Only committed deletions enqueue objects; never queue keys from a stale candidate list.
  // Materialize the locked IDs once: an inline LIMIT subplan can be rescanned
  // while DELETE is already changing the set visible to FOR UPDATE.
  const deleted = await tx.$queryRaw<{ objectKey: string | null }[]>`
    WITH page AS MATERIALIZED (
      SELECT d.id FROM "LibraryDocument" d WHERE ${where.manuscripts}
      ORDER BY d.id LIMIT ${pageSize} FOR UPDATE
    ) DELETE FROM "LibraryDocument" d USING page WHERE d.id = page.id RETURNING d."objectKey"`
  const keys = deleted.flatMap(row => row.objectKey ? [{ key: row.objectKey }] : [])
  if (keys.length) await tx.pendingObjectDeletion.createMany({ data: keys, skipDuplicates: true })
  const jobs = await tx.$executeRaw`
    WITH page AS MATERIALIZED (
      SELECT j.id FROM "AgentJob" j WHERE ${where.jobs}
      ORDER BY j.id LIMIT ${pageSize} FOR UPDATE
    ) DELETE FROM "AgentJob" j USING page WHERE j.id = page.id`

  // A canvas edit updates Document, not necessarily its Conversation. Lock both
  // before the final READ COMMITTED eligibility check. A new message/document
  // also needs the parent FK lock, so a completed concurrent edit wins.
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM "Conversation" c WHERE ${where.conversations}
    ORDER BY c.id LIMIT ${pageSize} FOR UPDATE`
  let conversations = 0
  if (rows.length) {
    const ids = rows.map(row => row.id)
    await tx.$queryRaw`
      SELECT count(*) FROM (
        SELECT id FROM "Document" WHERE "conversationId" = ANY(${ids}::text[]) ORDER BY id FOR SHARE
      ) AS locked`
    conversations = await tx.$executeRaw`
      DELETE FROM "Conversation" c WHERE c.id = ANY(${ids}::text[]) AND ${where.conversations}`
  }
  const counts = { manuscripts: deleted.length, objects: keys.length, conversations, jobs }
  if (deleted.length || jobs || conversations) {
    await audit(tx, {
      orgId: id, actorId: "system", action: "retention", resourceType: "Organization", resourceId: id,
      metadata: counts,
    })
  }
  return { counts, more: [deleted.length, jobs, rows.length].includes(pageSize) }
}

async function processPage(db: PrismaClient, policy: Policy, now: number, mode: RetentionMode) {
  const { id, retentionDays } = policy
  return db.$transaction(async tx => {
    if (mode === "dry-run") await tx.$executeRaw`SET TRANSACTION READ ONLY`
    await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`
    await tx.$queryRaw`SELECT set_config('app.current_org_id', ${id}, true)`
    // Re-read on every page. An administrator changing/clearing expiry since
    // enumeration must not have more rows removed using the prior policy.
    const [current] = mode === "apply"
      ? await tx.$queryRaw<{ days: number | null }[]>`SELECT sk_lock_retention_policy(${id}) AS days`
      : await tx.$queryRaw<{ days: number | null }[]>`SELECT "retentionDays" AS days FROM "Organization" WHERE id = ${id}`
    if (current?.days !== retentionDays) return null
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36500) throw new Error("InvalidRetentionPolicy")
    const where = candidates(id, new Date(now - retentionDays * 86_400_000))
    if (mode === "dry-run") return { counts: await preview(tx, where), more: false }
    return applyPage(tx, id, where)
  }, { timeout: 15_000, isolationLevel: "ReadCommitted" })
}

export async function expireScopedData(db: PrismaClient, mode: RetentionMode, now: number) {
  if (mode !== "apply" && mode !== "dry-run") throw new Error("InvalidRetentionMode")
  if (!Number.isSafeInteger(now) || now < 0 || now > Date.now()) throw new Error("InvalidRetentionTime")
  const summary = {
    mode, tenants: 0, changedPolicies: 0, failedTenants: 0, manuscripts: 0, objects: 0, jobs: 0, conversations: 0,
  }
  let cursor = ""
  for (;;) {
    const policies = await db.$queryRaw<Policy[]>`
      SELECT id, "retentionDays" FROM sk_retention_queue WHERE id > ${cursor} ORDER BY id LIMIT ${pageSize}`
    if (!policies.length) return summary
    for (const policy of policies) {
      cursor = policy.id
      summary.tenants++
      try {
        for (;;) {
          const page = await processPage(db, policy, now, mode)
          if (!page) { summary.changedPolicies++; break }
          const { counts } = page
          summary.manuscripts += counts.manuscripts
          summary.objects += counts.objects
          summary.jobs += counts.jobs
          summary.conversations += counts.conversations
          if (!page.more) break
        }
      } catch {
        // One failed policy/page cannot prevent retries of existing object intents.
        summary.failedTenants++
      }
    }
  }
}
