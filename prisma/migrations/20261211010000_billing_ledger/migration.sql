ALTER TABLE "UserBilling"
    ADD COLUMN "balanceMicroUsd" BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN "heldMicroUsd" BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN "planTier" TEXT NOT NULL DEFAULT 'free',
    ADD COLUMN "billingMode" TEXT NOT NULL DEFAULT 'hosted',
    ADD COLUMN "cycleResetAt" TIMESTAMP(3);

ALTER TABLE "TokenAuditLog"
    ADD COLUMN "calculatedCostMicroUsd" BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN "idempotencyKey" TEXT,
    ADD COLUMN "executionAttempt" INTEGER;

CREATE TYPE "BillingLedgerType" AS ENUM ('grant', 'topup', 'reserve', 'settle', 'refund', 'expire');

CREATE TABLE "BillingLedger" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "jobId" TEXT,
    "executionAttempt" INTEGER,
    "idempotencyKey" TEXT NOT NULL,
    "type" "BillingLedgerType" NOT NULL,
    "amountMicroUsd" BIGINT NOT NULL,
    "heldDeltaMicroUsd" BIGINT NOT NULL,
    "balanceAfterMicroUsd" BIGINT NOT NULL,
    "heldAfterMicroUsd" BIGINT NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BillingLedger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BillingLedger_idempotencyKey_key" ON "BillingLedger"("idempotencyKey");
CREATE INDEX "BillingLedger_userId_createdAt_idx" ON "BillingLedger"("userId", "createdAt");
CREATE INDEX "BillingLedger_jobId_executionAttempt_idx" ON "BillingLedger"("jobId", "executionAttempt");

CREATE TABLE "BillingWebhookEvent" (
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BillingWebhookEvent_pkey" PRIMARY KEY ("provider", "eventId")
);

CREATE FUNCTION prevent_billing_ledger_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'BillingLedger is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER billing_ledger_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON "BillingLedger"
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_billing_ledger_mutation();
