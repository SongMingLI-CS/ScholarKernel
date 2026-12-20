-- One bounded batch. Run as the Web role in a transaction with matching
-- personal organization and actor scopes. Report only a count, never IDs.
WITH batch AS MATERIALIZED (
  SELECT j.id, c.id AS conversation, m.id AS assistant
  FROM "AgentJob" j
  -- Each lookup is unique. Keep the limit inside LATERAL so old JSON statistics
  -- cannot turn this batch into a cross product of every job and conversation.
  JOIN LATERAL (
    SELECT c.id FROM "Conversation" c WHERE c.id = j."runConfig"->>'conversationId'
      AND ((c."userId" = j."userId" AND c."organizationId" = j."userId")
        OR (j."userId" = 'default_user_id' AND c."userId" IS NULL AND c."organizationId" IS NULL))
      AND c.id ~ '^[A-Za-z0-9_-]{1,128}$'
    LIMIT 1 FOR SHARE SKIP LOCKED
  ) c ON true
  JOIN LATERAL (
    SELECT m.id FROM "Message" m WHERE m.id = j."runConfig"->>'assistantMessageId'
      AND m."conversationId" = c.id AND m.role = 'assistant'
      AND m.id ~ '^[A-Za-z0-9_-]{1,128}$'
    LIMIT 1 FOR SHARE SKIP LOCKED
  ) m ON true
  WHERE j."userId" = nullif(current_setting('app.current_org_id', true), '')
    AND j."userId" = nullif(current_setting('app.current_actor_id', true), '')
    AND j."organizationId" = j."userId"
    AND j."conversationId" IS NULL AND j."executionDeadline" IS NOT NULL
    AND jsonb_typeof(j."runConfig"->'conversationId') = 'string'
    AND jsonb_typeof(j."runConfig"->'assistantMessageId') = 'string'
  LIMIT 500 FOR NO KEY UPDATE OF j SKIP LOCKED
), changed AS (
  UPDATE "AgentJob" j
  SET "conversationId" = b.conversation, "assistantMessageId" = b.assistant
  FROM batch b WHERE b.id = j.id AND j."conversationId" IS NULL
  RETURNING 1
)
SELECT count(*)::int AS filled FROM changed;
