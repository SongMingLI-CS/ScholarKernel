-- Read-only, scoped inventory. Cleared conversations may have historical jobs.
WITH scope AS (
  SELECT nullif(current_setting('app.current_org_id', true), '') AS org,
         nullif(current_setting('app.current_actor_id', true), '') AS actor
), classified AS (
  SELECT CASE
    WHEN j."conversationId" IS NOT NULL THEN 'projected'
    WHEN NOT coalesce(j."runConfig" ?| ARRAY['conversationId','assistantMessageId'], false) THEN 'standalone'
    WHEN j."organizationId" <> j."userId" OR j."organizationId" IS NULL OR c.id IS NULL OR m.id IS NULL
      OR jsonb_typeof(j."runConfig"->'conversationId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(j."runConfig"->'assistantMessageId') IS DISTINCT FROM 'string'
      OR c.id !~ '^[A-Za-z0-9_-]{1,128}$' OR m.id !~ '^[A-Za-z0-9_-]{1,128}$' THEN 'unmatched'
    ELSE 'eligible' END AS kind
  FROM scope s JOIN "AgentJob" j ON j."userId" = s.actor AND s.org = s.actor
  LEFT JOIN "Conversation" c ON c.id = j."runConfig"->>'conversationId'
    AND ((c."userId" = j."userId" AND c."organizationId" = j."userId")
      OR (j."userId" = 'default_user_id' AND c."userId" IS NULL AND c."organizationId" IS NULL))
  LEFT JOIN "Message" m ON m.id = j."runConfig"->>'assistantMessageId'
    AND m."conversationId" = c.id AND m.role = 'assistant'
  WHERE j."executionDeadline" IS NOT NULL
)
SELECT (SELECT coalesce(org = actor, false) FROM scope) AS scoped,
  count(*) FILTER (WHERE kind = 'projected') AS projected,
  count(*) FILTER (WHERE kind = 'standalone') AS standalone,
  count(*) FILTER (WHERE kind = 'eligible') AS eligible,
  count(*) FILTER (WHERE kind = 'unmatched') AS unmatched
FROM classified;
