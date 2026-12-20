-- Run in a read-only transaction with the authorized owner's personal scope.
-- Only aggregate counts leave the database. An unscoped result is not a pass.
WITH scope AS (
  SELECT nullif(current_setting('app.current_org_id', true), '') AS org,
         nullif(current_setting('app.current_actor_id', true), '') AS actor
), classified AS (
  SELECT CASE
    WHEN tip.version IS NULL THEN 'plain'
    WHEN tip.version <> d.version THEN 'version_gap'
    WHEN tip.content IS DISTINCT FROM d.content THEN 'content_mismatch'
    WHEN tip.has_state THEN 'collaborative'
    WHEN EXISTS (SELECT FROM "DocumentRevision" r WHERE r."documentId" = d.id AND r.state IS NOT NULL)
      THEN 'missing_snapshot'
    ELSE 'plain' END AS mode
  FROM scope s JOIN "Conversation" c ON c."userId" = s.actor AND s.org = s.actor
  JOIN "Document" d ON d."conversationId" = c.id
  LEFT JOIN LATERAL (
    SELECT version, content, state IS NOT NULL AS has_state
    FROM "DocumentRevision" WHERE "documentId" = d.id ORDER BY version DESC LIMIT 1
  ) tip ON true
)
SELECT (SELECT coalesce(org = actor, false) FROM scope) AS scoped,
  count(*) FILTER (WHERE mode = 'plain') AS plain,
  count(*) FILTER (WHERE mode = 'collaborative') AS collaborative,
  count(*) FILTER (WHERE mode = 'version_gap') AS version_gap,
  count(*) FILTER (WHERE mode = 'content_mismatch') AS content_mismatch,
  count(*) FILTER (WHERE mode = 'missing_snapshot') AS missing_snapshot
FROM classified;
