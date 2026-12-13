ALTER TYPE "AgentJobStatus" ADD VALUE IF NOT EXISTS 'cancelled';

ALTER TABLE "AgentJob"
    ADD COLUMN "idempotencyKey" TEXT,
    ADD COLUMN "requestHash" TEXT,
    ADD COLUMN "runConfig" JSONB,
    ADD COLUMN "eventSequence" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "quotaHoldTokens" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "executionDeadline" TIMESTAMP(3);

CREATE TABLE "AgentJobEvent" (
    "jobId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentJobEvent_pkey" PRIMARY KEY ("jobId", "seq"),
    CONSTRAINT "AgentJobEvent_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "AgentJob"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
