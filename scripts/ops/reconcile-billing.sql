-- Read-only, one snapshot. Run inside an authorized personal-organization
-- transaction. Empty scope or a missing account is not a successful check.
WITH scope AS (
  SELECT NULLIF(current_setting('app.current_org_id', true), '') AS uid
), account AS (
  SELECT "balanceMicroUsd", "heldMicroUsd" FROM "UserBilling", scope WHERE "userId" = uid
), ledger AS (
  SELECT "jobId", "executionAttempt", type, "amountMicroUsd", "heldDeltaMicroUsd"
  FROM "BillingLedger", scope WHERE "userId" = uid
), totals AS (
  SELECT coalesce(sum("amountMicroUsd"),0) AS balance,
         coalesce(sum("heldDeltaMicroUsd"),0) AS held FROM ledger
), attempts AS (
  SELECT "jobId", "executionAttempt",
         count(*) FILTER (WHERE type = 'reserve' AND "heldDeltaMicroUsd" > 0) AS opens,
         count(*) FILTER (WHERE "heldDeltaMicroUsd" < 0) AS releases,
         sum("heldDeltaMicroUsd") AS held,
         -sum("amountMicroUsd") AS charged
  FROM ledger WHERE type IN ('reserve','settle','expire','refund')
  GROUP BY "jobId", "executionAttempt"
), usage AS (
  SELECT "jobId", "executionAttempt", sum("calculatedCostMicroUsd") AS billable,
         count(*) FILTER (WHERE measurement IS NULL OR measurement NOT IN ('reported','derived')
                           OR "estimatedCostMicroUsd" IS NOT NULL OR "priceVersion" IS NULL) AS review
  FROM "TokenAuditLog", scope WHERE "userId" = uid GROUP BY "jobId", "executionAttempt"
), classified AS (
  SELECT a.*, coalesce(u.billable,0) AS billable, j.status, j."executionAttempt" AS current_attempt
  FROM attempts a LEFT JOIN usage u USING ("jobId", "executionAttempt")
  LEFT JOIN "AgentJob" j ON j.id = a."jobId" AND j."userId" = (SELECT uid FROM scope)
)
SELECT EXISTS (SELECT FROM account) AS account_present,
       (SELECT "balanceMicroUsd" - balance FROM account) AS balance_difference,
       (SELECT "heldMicroUsd" - held FROM account) AS hold_difference,
       (SELECT count(*) FROM classified WHERE opens <> 1 OR releases > 1 OR
          (releases = 1 AND held <> 0) OR (releases = 0 AND held <= 0)) AS invalid_holds,
       (SELECT count(*) FROM classified WHERE releases = 0 AND
          (current_attempt IS DISTINCT FROM "executionAttempt" OR status NOT IN ('pending','running','waiting_approval'))) AS orphan_holds,
       (SELECT count(*) FROM classified WHERE releases = 1 AND charged <> billable) AS charge_mismatches,
       (SELECT coalesce(sum(review),0) FROM usage) AS review_rows,
       (SELECT count(*) FROM (
    SELECT id, "jobId", "executionAttempt", model FROM "ProviderCall", scope WHERE "userId" = uid
    EXCEPT
    SELECT "callId", "jobId", "executionAttempt", "modelUsed" FROM "TokenAuditLog", scope
    WHERE "userId" = uid AND "callId" IS NOT NULL
  ) pending) AS unconfirmed_calls,
       (SELECT count(*) FROM "PaymentIntent" p, scope WHERE p."userId" = uid AND
          (p.status IN ('review','quarantined') OR
           (p.status IN ('initiated','open') AND p."reviewAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')))) AS payments_to_review
FROM totals;
