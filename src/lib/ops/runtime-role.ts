import type { PrismaClient } from "../../../generated/prisma/client"

type Role = "web" | "worker"
type Runtime = Role | "collaboration" | "maintenance"
type Database = Pick<PrismaClient, "$queryRaw">

/**
 * Check the actual application connection. A DSN may point to a pooler that
 * maps different usernames to one upstream login; comparing strings is insufficient.
 * The two capability sets are deliberately mutually exclusive.
 */
export async function verifyDatabaseRole(role: Role, db: Database) {
  const [result] = await db.$queryRaw<{ allowed: boolean }[]>`
    SELECT
      current_user = session_user AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members a WHERE a.member = r.oid)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relowner = r.oid)
      AND NOT has_database_privilege(r.oid, current_database(), 'CREATE')
      AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')
      AND row_security_active('public."Conversation"')
      AND row_security_active('public."Message"')
      AND row_security_active('public."AgentJob"')
      AND row_security_active('public."UserBilling"')
      AND row_security_active('public."LibraryDocument"')
      AND row_security_active('public."UserSetting"')
      AND has_table_privilege('public."AgentJob"', 'SELECT')
      AND has_table_privilege('public."AgentJob"', 'UPDATE')
      AND NOT has_table_privilege('public."AuditLog"', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('public."BillingLedger"', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('public."TokenAuditLog"', 'UPDATE,DELETE,TRUNCATE')
      AND CASE WHEN ${role}::text = 'worker' THEN
        has_table_privilege('public.sk_agent_queue', 'SELECT')
        AND has_table_privilege('public.sk_document_queue', 'SELECT')
        AND has_table_privilege('public.sk_rotation_queue', 'SELECT')
        AND has_table_privilege('public.sk_retention_queue', 'SELECT')
        AND row_security_active('public."DocumentIngestCheckpoint"')
        AND has_table_privilege('public."DocumentIngestCheckpoint"', 'SELECT')
        AND has_table_privilege('public."DocumentIngestCheckpoint"', 'INSERT')
        AND has_table_privilege('public."DocumentIngestCheckpoint"', 'DELETE')
        AND has_function_privilege('public.sk_lock_retention_policy(text)', 'EXECUTE')
        AND NOT has_function_privilege('public.sk_document_editors(text, text[])', 'EXECUTE')
        AND NOT has_table_privilege('public."User"', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public."Account"', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public."Session"', 'SELECT,INSERT,UPDATE,DELETE')
      ELSE
        has_table_privilege('public."User"', 'SELECT')
        AND has_table_privilege('public."Account"', 'SELECT')
        AND has_table_privilege('public."Session"', 'SELECT')
        AND NOT has_function_privilege('public.sk_lock_retention_policy(text)', 'EXECUTE')
        AND has_function_privilege('public.sk_document_editors(text, text[])', 'EXECUTE')
        AND NOT has_table_privilege('public."DocumentIngestCheckpoint"', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public.sk_agent_queue', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public.sk_document_queue', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public.sk_rotation_queue', 'SELECT,INSERT,UPDATE,DELETE')
        AND NOT has_table_privilege('public.sk_retention_queue', 'SELECT,INSERT,UPDATE,DELETE')
      END AS allowed
    FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`
  if (result?.allowed !== true) throw new Error("UnsafeRuntimeRole")
}

export function enforceRuntimeRoles() {
  return process.env.NODE_ENV === "production" || process.env.SK_REQUIRE_SPLIT_ROLES === "1"
}

/** Executed before listening, accepting work or modifying maintenance data. */
export async function assertRuntimeRole(runtime: Runtime) {
  if (!enforceRuntimeRoles()) return
  try {
    if (!process.env.DATABASE_URL?.trim() ||
        ["MIGRATION_DATABASE_URL", "DIRECT_URL", "WORKER_DATABASE_URL", "POSTGRES_PASSWORD"]
          .some(key => process.env[key]?.trim())) throw new Error()
    if (runtime === "web" && (!process.env.REDIS_URL?.trim() || process.env.AGENT_INLINE_EXECUTION === "1")) {
      throw new Error()
    }
    const { prisma } = await import("../prisma")
    await verifyDatabaseRole(runtime === "worker" || runtime === "maintenance" ? "worker" : "web", prisma)
  } catch {
    // Never echo the supplied database URL, actual login, raw SQL or driver diagnostics.
    throw new Error("Unsafe or unavailable " + runtime + " database configuration; check split roles and grants")
  }
}
