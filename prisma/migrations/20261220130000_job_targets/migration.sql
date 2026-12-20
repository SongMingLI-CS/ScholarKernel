-- The pair is a lookup projection, not a foreign key. Jobs, usage and settlements
-- outlive cleared messages. Older workers may still write JSON-only jobs.
ALTER TABLE "AgentJob"
  ADD COLUMN "conversationId" TEXT,
  ADD COLUMN "assistantMessageId" TEXT,
  ADD CONSTRAINT "AgentJob_target_matches_config" CHECK (
    ("conversationId" IS NULL AND "assistantMessageId" IS NULL) OR
    ("conversationId" IS NOT NULL AND "assistantMessageId" IS NOT NULL
      AND "conversationId" ~ '^[A-Za-z0-9_-]{1,128}$'
      AND "assistantMessageId" ~ '^[A-Za-z0-9_-]{1,128}$'
      AND to_jsonb("conversationId") IS NOT DISTINCT FROM ("runConfig" -> 'conversationId')
      AND to_jsonb("assistantMessageId") IS NOT DISTINCT FROM ("runConfig" -> 'assistantMessageId'))
  ) NOT VALID;
