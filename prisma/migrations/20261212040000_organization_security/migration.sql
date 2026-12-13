-- CreateEnum
CREATE TYPE "OrganizationRole" AS ENUM ('owner', 'admin', 'researcher', 'viewer');

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "organizationId" TEXT;

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "organizationId" TEXT;

-- AlterTable
ALTER TABLE "AgentJob" ADD COLUMN     "organizationId" TEXT;

-- AlterTable
ALTER TABLE "UserBilling" ADD COLUMN     "organizationId" TEXT;

-- CreateTable
CREATE TABLE "Organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "personalUserId" TEXT,
    "allowedProviders" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "retentionDays" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationMember" (
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "OrganizationRole" NOT NULL,

    CONSTRAINT "OrganizationMember_pkey" PRIMARY KEY ("organizationId","userId")
);

-- CreateTable
CREATE TABLE "Workspace" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Workspace_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PendingObjectDeletion" (
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingObjectDeletion_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "Organization_personalUserId_key" ON "Organization"("personalUserId");

-- CreateIndex
CREATE INDEX "OrganizationMember_userId_idx" ON "OrganizationMember"("userId");

-- CreateIndex
CREATE INDEX "Workspace_organizationId_idx" ON "Workspace"("organizationId");

-- CreateIndex
CREATE INDEX "AuditLog_orgId_createdAt_idx" ON "AuditLog"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "Conversation_organizationId_idx" ON "Conversation"("organizationId");

-- CreateIndex
CREATE INDEX "Document_organizationId_idx" ON "Document"("organizationId");

-- CreateIndex
CREATE INDEX "AgentJob_organizationId_idx" ON "AgentJob"("organizationId");

-- CreateIndex
CREATE INDEX "UserBilling_organizationId_idx" ON "UserBilling"("organizationId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentJob" ADD CONSTRAINT "AgentJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserBilling" ADD CONSTRAINT "UserBilling_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_personalUserId_fkey" FOREIGN KEY ("personalUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationMember" ADD CONSTRAINT "OrganizationMember_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationMember" ADD CONSTRAINT "OrganizationMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Workspace" ADD CONSTRAINT "Workspace_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Personal organization identifiers intentionally match User.id. Seed both
-- old and new users, including users created by older application replicas.
CREATE FUNCTION sk_create_personal_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "Organization" ("id", "name", "personalUserId") VALUES (NEW.id, 'Personal', NEW.id);
  INSERT INTO "OrganizationMember" ("organizationId", "userId", role) VALUES (NEW.id, NEW.id, 'owner');
  INSERT INTO "Workspace" (id, "organizationId", name) VALUES (NEW.id, NEW.id, 'Personal');
  RETURN NEW;
END;
$$;
CREATE TRIGGER create_personal_org AFTER INSERT ON "User"
  FOR EACH ROW EXECUTE FUNCTION sk_create_personal_org();

INSERT INTO "Organization" (id, name, "personalUserId") SELECT id, 'Personal', id FROM "User" ON CONFLICT DO NOTHING;
INSERT INTO "OrganizationMember" ("organizationId", "userId", role) SELECT id, id, 'owner' FROM "User" ON CONFLICT DO NOTHING;
INSERT INTO "Workspace" (id, "organizationId", name) SELECT id, id, 'Personal' FROM "User" ON CONFLICT DO NOTHING;

CREATE FUNCTION sk_set_personal_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."organizationId" := COALESCE(NEW."organizationId", NEW."userId");
  RETURN NEW;
END;
$$;
CREATE FUNCTION sk_set_document_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT "organizationId" INTO NEW."organizationId" FROM "Conversation" WHERE id = NEW."conversationId";
  RETURN NEW;
END;
$$;
CREATE TRIGGER document_org BEFORE INSERT OR UPDATE OF "conversationId" ON "Document"
  FOR EACH ROW EXECUTE FUNCTION sk_set_document_org();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Conversation','AgentJob','UserBilling','LibraryDocument','Project'] LOOP
    EXECUTE format('CREATE TRIGGER inherit_personal_org BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION sk_set_personal_org()', t);
    EXECUTE format('UPDATE %I SET "organizationId" = "userId" WHERE "organizationId" IS NULL AND "userId" IS NOT NULL', t);
  END LOOP;
END;
$$;
UPDATE "Document" d SET "organizationId" = c."organizationId"
  FROM "Conversation" c WHERE c.id = d."conversationId" AND d."organizationId" IS NULL;

-- Normal application roles have no access without a transaction-local tenant.
-- The migration owner handles maintenance and trusted background workers.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Conversation','Document','AgentJob','UserBilling','LibraryDocument','Project','Workspace'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I
      USING ("organizationId" = NULLIF(current_setting(''app.current_org_id'', true), ''''))
      WITH CHECK ("organizationId" = NULLIF(current_setting(''app.current_org_id'', true), ''''))', t);
  END LOOP;
END;
$$;
CREATE POLICY tenant_audit ON "AuditLog"
  USING ("orgId" = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK ("orgId" = NULLIF(current_setting('app.current_org_id', true), ''));
ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION sk_prevent_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'AuditLog is append-only';
END;
$$;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION sk_prevent_audit_mutation();
