ALTER TABLE "TokenAuditLog"
  ADD COLUMN "estimatedCostMicroUsd" BIGINT,
  ADD COLUMN "callId" TEXT,
  ADD COLUMN "priceVersion" TEXT,
  ADD COLUMN "priceSource" TEXT,
  ADD COLUMN "canonicalModel" TEXT,
  ADD COLUMN "measurement" TEXT,
  ADD COLUMN "outcome" TEXT;
CREATE UNIQUE INDEX "TokenAuditLog_callId_key" ON "TokenAuditLog"("callId");

CREATE TABLE "ProviderCall" (
  id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "jobId" TEXT, "executionAttempt" INTEGER, "workerGeneration" INTEGER, "stepKey" TEXT,
  role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ProviderCall_userId_jobId_executionAttempt_idx" ON "ProviderCall"("userId","jobId","executionAttempt");
ALTER TABLE "ProviderCall" ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_calls ON "ProviderCall" USING ("userId" = NULLIF(current_setting('app.current_org_id', true), ''));

CREATE TABLE "PaymentIntent" (
  id TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "requestKey" TEXT NOT NULL,
  "sessionId" TEXT, "amountMicroUsd" BIGINT NOT NULL CHECK ("amountMicroUsd" > 0),
  status TEXT NOT NULL CHECK (status IN ('initiated','open','paid','review','expired','quarantined')),
  "reviewAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "PaymentIntent_userId_requestKey_key" ON "PaymentIntent"("userId","requestKey");
CREATE UNIQUE INDEX "PaymentIntent_sessionId_key" ON "PaymentIntent"("sessionId");
CREATE INDEX "PaymentIntent_userId_status_reviewAt_idx" ON "PaymentIntent"("userId",status,"reviewAt");
ALTER TABLE "PaymentIntent" ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_intents ON "PaymentIntent" USING ("userId" = NULLIF(current_setting('app.current_org_id', true), ''));
