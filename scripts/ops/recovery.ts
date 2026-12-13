import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../../generated/prisma/client"
import { verifyDatabaseRole } from "../../src/lib/ops/runtime-role"
import { requireVectorIndex } from "../../src/lib/ops/vector"
import { migrationList, verifyLedger } from "./release-core.mjs"

// This gate never creates, overwrites or cuts over a database. It checks an
// explicitly named, isolated restore through the three real login paths.
async function checkRestore() {
  const database = process.env.SK_RESTORE_DATABASE ?? ""
  const marker = process.env.SK_RESTORE_MARKER ?? ""
  if (!/^sk_restore(?:_[a-z0-9_]{1,48})?$/.test(database) || !/^[a-zA-Z0-9_-]{16,100}$/.test(marker)) throw new Error()
  const urls = ["MIGRATION_DATABASE_URL", "DATABASE_URL", "WORKER_DATABASE_URL"].map(key => {
    const url = new URL(process.env[key] ?? "")
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.hostname ||
        url.pathname !== "/" + database || [...url.searchParams.keys()].some(k => k !== "sslmode")) throw new Error()
    return url
  })
  if (new Set(urls.map(u => u.host)).size !== 1 || new Set(urls.map(u => decodeURIComponent(u.username))).size !== 3) {
    throw new Error()
  }
  const migrations = migrationList()
  const currentUsers = new Set<string>()
  for (const [i, url] of urls.entries()) {
    const db = new PrismaClient({ adapter: new PrismaPg({
      connectionString: url.href, max: 1, connectionTimeoutMillis: 4000, statement_timeout: 5000,
    }) })
    try {
      await db.$transaction(async tx => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`
        const [actual] = await tx.$queryRaw<{ db: string; login: string }[]>`
          SELECT current_database()::text AS db, current_user::text AS login`
        if (actual?.db !== database || actual.login !== decodeURIComponent(url.username)) throw new Error()
        currentUsers.add(actual.login)
        if (i === 0) {
          const markers = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM public.sk_restore_marker LIMIT 2`
          if (markers.length !== 1 || markers[0].id !== marker) throw new Error()
          const rows = await tx.$queryRaw`
            SELECT migration_name AS name, checksum, finished_at IS NOT NULL AS finished
            FROM public._prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"`
          verifyLedger(migrations, rows)
          await requireVectorIndex(tx)
        } else {
          await verifyDatabaseRole(i === 1 ? "web" : "worker", tx)
          const [privacy] = await tx.$queryRaw<{ empty: boolean }[]>`
            SELECT NOT EXISTS(SELECT FROM public."Conversation")
              AND NOT EXISTS(SELECT FROM public."UserSetting") AS empty`
          if (privacy?.empty !== true) throw new Error()
          if (i === 2) await tx.$queryRaw`SELECT id FROM public.sk_document_queue WHERE status = 'queued' LIMIT 0`
        }
      }, { timeout: 10_000 })
    } finally {
      await db.$disconnect()
    }
  }
  if (currentUsers.size !== 3) throw new Error()
  console.log(JSON.stringify({
    schema: "scholarkernel.recovery/v1", status: "passed", migrationCount: migrations.length,
    checks: { marker: true, migrationLedger: true, vectorIndex: true, splitRoles: true, unscopedPrivacy: true },
  }))
}

checkRestore().catch(() => {
  console.error("Recovery gate failed. Check isolated target name, marker, migration checksums, vector index and restricted logins.")
  process.exitCode = 1
})
