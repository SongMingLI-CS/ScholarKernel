-- Run as the migration owner against the application DB after migrate deploy:
-- psql -X -v ON_ERROR_STOP=1 -v app_role=sk_web -v worker_role=sk_worker -f scripts/provision-roles.sql
-- The DBA creates the two dedicated LOGINs out of band. No passwords in SQL.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, public;
SELECT count(*) = 2 AND bool_and(
  r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
  AND NOT EXISTS (SELECT FROM pg_auth_members a WHERE a.member = r.oid)
  AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relowner = r.oid)
  AND NOT has_database_privilege(r.oid, current_database(), 'CREATE')
  AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')
  AND r.rolname <> current_user
) AS roles_ok FROM pg_roles r WHERE r.rolname IN (:'app_role', :'worker_role') \gset
\if :roles_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'Expected two distinct, unprivileged, non-owner LOGINs with no role memberships or schema CREATE'; END $$;
\endif

GRANT USAGE ON SCHEMA public TO :"app_role", :"worker_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON "Account", "User", "Session", "VerificationToken",
  "Conversation", "Message", "OrganizationMember", "DocumentEditor", "Project", "LibraryDocument"
  TO :"app_role";
GRANT SELECT, INSERT ON "PaymentIntent" TO :"app_role";
GRANT UPDATE ("sessionId", "status", "updatedAt") ON "PaymentIntent" TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON "Organization", "UserSetting" TO :"app_role";
GRANT SELECT, INSERT ON "Workspace", "Document", "DocumentRevision", "AgentJob", "BillingWebhookEvent"
  TO :"app_role";
GRANT UPDATE ("content", "title", "version", "updatedAt") ON "Document" TO :"app_role";
-- A collaboration replica seeds the Yjs snapshot on an existing Markdown
-- revision. The historical text, author and version remain append-only.
GRANT UPDATE ("state") ON "DocumentRevision" TO :"app_role";
GRANT SELECT ON "DocumentChunk" TO :"app_role";

-- Both runtimes need the policies, job mutations, append-only events and accounting.
GRANT EXECUTE ON FUNCTION sk_can_edit_document(text, text) TO :"app_role", :"worker_role";
GRANT EXECUTE ON FUNCTION sk_document_editors(text, text[]) TO :"app_role";
GRANT EXECUTE ON FUNCTION sk_lock_retention_policy(text) TO :"worker_role";
GRANT SELECT, UPDATE ON "AgentJob" TO :"app_role", :"worker_role";
GRANT SELECT, INSERT, UPDATE ON "AgentJobStep", "HumanIntervention", "UserBilling"
  TO :"app_role", :"worker_role";
GRANT SELECT, INSERT ON "AgentJobEvent", "AuditLog", "BillingLedger", "TokenAuditLog", "ProviderCall"
  TO :"app_role", :"worker_role";
GRANT SELECT, INSERT, DELETE ON "PendingObjectDeletion" TO :"app_role", :"worker_role";

-- SELECT FOR SHARE on the membership row requires UPDATE on at least one column.
GRANT SELECT ON "OrganizationMember", "Organization", "Project", "Message", "UserSetting" TO :"worker_role";
GRANT SELECT, INSERT ON "Document" TO :"worker_role";
GRANT UPDATE ("content", "title", "version", "updatedAt") ON "Document" TO :"worker_role";
GRANT UPDATE ("content", "metadata") ON "Message" TO :"worker_role";
GRANT UPDATE ("updatedAt") ON "Conversation" TO :"worker_role";
GRANT UPDATE ("organizationId") ON "OrganizationMember" TO :"worker_role";
GRANT UPDATE ("runtimeKeys", "updatedAt") ON "UserSetting" TO :"worker_role";
GRANT SELECT, DELETE ON "Conversation", "AgentJob" TO :"worker_role";
GRANT SELECT, UPDATE, DELETE ON "LibraryDocument" TO :"worker_role";
GRANT SELECT, INSERT, DELETE ON "DocumentChunk", "DocumentIngestCheckpoint" TO :"worker_role";
GRANT SELECT ON sk_agent_queue, sk_document_queue, sk_retention_queue, sk_rotation_queue TO :"worker_role";

-- Reject broad default grants or previously privileged logins rather than
-- quietly inheriting cross-role access from the deployment environment.
SELECT NOT EXISTS (
  SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND (
    (c.relname IN ('sk_agent_queue','sk_document_queue','sk_retention_queue','sk_rotation_queue','DocumentIngestCheckpoint')
      AND has_table_privilege(:'app_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
    OR (c.relname IN ('User','Account','Session','VerificationToken','BillingWebhookEvent','PaymentIntent')
      AND has_table_privilege(:'worker_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE'))
    OR (c.relname IN ('AuditLog','BillingLedger','TokenAuditLog','ProviderCall')
      AND (has_table_privilege(:'app_role', c.oid, 'UPDATE,DELETE,TRUNCATE')
        OR has_table_privilege(:'worker_role', c.oid, 'UPDATE,DELETE,TRUNCATE')))
  )
) AS grants_ok \gset
\if :grants_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'Unexpected pre-existing grants: provision fresh logins and check PUBLIC/default privileges'; END $$;
\endif
COMMIT;
