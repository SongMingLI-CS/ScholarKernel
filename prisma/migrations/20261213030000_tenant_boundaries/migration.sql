-- The owner only deploys migrations. Both runtime roles are non-owners with
-- NOBYPASSRLS; provision them separately (scripts/provision-roles.sql).
-- Keep signup atomic even for Auth.js adapter inserts before session setup.
-- SET on a function restores the previous LOCAL value when the function exits.
CREATE OR REPLACE FUNCTION sk_create_personal_org() RETURNS trigger
LANGUAGE plpgsql SET app.current_org_id = '' AS $$
BEGIN
  PERFORM set_config('app.current_org_id', NEW.id, true);
  INSERT INTO "Organization" ("id", "name", "personalUserId") VALUES (NEW.id, 'Personal', NEW.id);
  INSERT INTO "OrganizationMember" ("organizationId", "userId", role) VALUES (NEW.id, NEW.id, 'owner');
  INSERT INTO "Workspace" (id, "organizationId", name) VALUES (NEW.id, NEW.id, 'Personal');
  RETURN NEW;
END;
$$;

ALTER TABLE "OrganizationMember" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_members ON "OrganizationMember"
  USING ("organizationId" = NULLIF(current_setting('app.current_org_id', true), ''));
-- Listing one's own memberships must not enumerate other teams' members.
CREATE POLICY my_memberships ON "OrganizationMember" FOR SELECT
  USING ("userId" = NULLIF(current_setting('app.current_actor_id', true), ''));
ALTER TABLE "Organization" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_organizations ON "Organization"
  USING (id = NULLIF(current_setting('app.current_org_id', true), ''));
CREATE POLICY my_teams ON "Organization" FOR SELECT
  USING (EXISTS (SELECT 1 FROM "OrganizationMember" m
    WHERE m."organizationId" = "Organization".id
    AND m."userId" = NULLIF(current_setting('app.current_actor_id', true), '')));

-- Preserve historical open-mode conversations without exposing unassigned
-- rows that still carry a user ID.
CREATE POLICY legacy_personal ON "Conversation"
  USING ("organizationId" IS NULL AND "userId" IS NULL
     AND current_setting('app.current_org_id', true) = 'default_user_id')
  WITH CHECK ("organizationId" IS NULL AND "userId" IS NULL
     AND current_setting('app.current_org_id', true) = 'default_user_id');
CREATE POLICY legacy_personal ON "Document"
  USING ("organizationId" IS NULL AND current_setting('app.current_org_id', true) = 'default_user_id'
    AND EXISTS (SELECT 1 FROM "Conversation" c WHERE c.id = "Document"."conversationId"
      AND c."userId" IS NULL AND c."organizationId" IS NULL));

-- Keep account data personal even when the actor belongs to several teams.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['UserSetting','TokenAuditLog','BillingLedger'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY personal_only ON %I
      USING ("userId" = NULLIF(current_setting(''app.current_org_id'', true), ''''))', t);
  END LOOP;
END;
$$;

CREATE POLICY personal_account ON "UserBilling" AS RESTRICTIVE
  USING ("userId" = NULLIF(current_setting('app.current_org_id', true), ''));
CREATE POLICY tenant_project ON "LibraryDocument" AS RESTRICTIVE
  USING (EXISTS (SELECT 1 FROM "Project" p WHERE p.id = "LibraryDocument"."projectId"
    AND p."userId" = "LibraryDocument"."userId" AND p."organizationId" = "LibraryDocument"."organizationId"));

-- Child tables inherit the same visibility via the protected parent. PostgreSQL
-- applies USING to WITH CHECK as well when no separate check is supplied.
DO $$
DECLARE rel record;
BEGIN
  FOR rel IN SELECT * FROM (VALUES
    ('Message', 'Conversation', 'conversationId'),
    ('DocumentChunk', 'LibraryDocument', 'documentId'),
    ('DocumentRevision', 'Document', 'documentId'),
    ('AgentJobStep', 'AgentJob', 'jobId'),
    ('AgentJobEvent', 'AgentJob', 'jobId'),
    ('HumanIntervention', 'AgentJob', 'jobId')
  ) AS relations(child, parent, fk)
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', rel.child);
    EXECUTE format('CREATE POLICY tenant_parent ON %I
      USING (EXISTS (SELECT 1 FROM %I p WHERE p.id = %I.%I))',
      rel.child, rel.parent, rel.child, rel.fk);
  END LOOP;
END;
$$;
ALTER TABLE "DocumentEditor" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_editor ON "DocumentEditor"
  USING (EXISTS (SELECT 1 FROM "Document" d WHERE d.id = "DocumentEditor"."documentId"
    AND d."organizationId" = NULLIF(current_setting('app.current_org_id', true), '')));

-- The only cross-organization collaboration lookup returns a boolean. The
-- definer reads the underlying tables without recursively invoking their RLS.
CREATE FUNCTION sk_can_edit_document(doc text, actor text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."Document" d
    JOIN public."Conversation" c ON c.id = d."conversationId"
    WHERE d.id = doc AND (
      c."userId" = actor
      OR EXISTS (SELECT 1 FROM public."DocumentEditor" e
        WHERE e."documentId" = d.id AND e."userId" = actor)
      OR EXISTS (SELECT 1 FROM public."Organization" o JOIN public."OrganizationMember" m
        ON m."organizationId" = o.id WHERE o.id = d."organizationId"
        AND o."personalUserId" IS NULL AND m."userId" = actor
        AND m.role IN ('owner', 'admin', 'researcher'))
    )
  )
$$;
REVOKE ALL ON FUNCTION sk_can_edit_document(text, text) FROM PUBLIC;
CREATE POLICY shared_document_read ON "Document" FOR SELECT
  USING (id = NULLIF(current_setting('app.current_document_id', true), '')
    AND sk_can_edit_document(id, NULLIF(current_setting('app.current_actor_id', true), '')));
CREATE POLICY shared_document_update ON "Document" FOR UPDATE
  USING (id = NULLIF(current_setting('app.current_document_id', true), '')
    AND sk_can_edit_document(id, NULLIF(current_setting('app.current_actor_id', true), '')));

-- Workers discover durable work by metadata only. Never expose inputs, keys,
-- checkpoints, object paths, or content; materialize each item in a scoped tx.
CREATE VIEW sk_agent_queue WITH (security_barrier=true) AS
  SELECT id, "userId", "organizationId", status, "executionAttempt", "eventSequence",
    "executionDeadline", "workerGeneration", "workerLeaseUntil", "updatedAt", "createdAt"
    FROM "AgentJob";
CREATE VIEW sk_document_queue WITH (security_barrier=true) AS
  SELECT id, "userId", "updatedAt" FROM "LibraryDocument" WHERE status = 'queued';
CREATE VIEW sk_retention_queue WITH (security_barrier=true) AS
  SELECT id, "retentionDays" FROM "Organization" WHERE "retentionDays" > 0;
CREATE VIEW sk_rotation_queue WITH (security_barrier=true) AS
  SELECT "userId" FROM "UserSetting" WHERE "runtimeKeys" IS NOT NULL;
REVOKE ALL ON sk_agent_queue, sk_document_queue, sk_retention_queue, sk_rotation_queue FROM PUBLIC;
