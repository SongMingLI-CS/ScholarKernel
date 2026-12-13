-- The web/Collab role may only bootstrap the first Yjs snapshot of a
-- Markdown-only revision. Keep the parent-document visibility policy in force.
CREATE POLICY seed_revision_state ON "DocumentRevision" AS RESTRICTIVE
  FOR UPDATE USING ("state" IS NULL) WITH CHECK ("state" IS NOT NULL);
