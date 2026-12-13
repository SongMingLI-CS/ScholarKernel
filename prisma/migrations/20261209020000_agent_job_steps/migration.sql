ALTER TABLE "AgentJob"
    ADD COLUMN "executionAttempt" INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN "attemptStartSequence" INTEGER NOT NULL DEFAULT 0;

CREATE TYPE "AgentJobStepStatus" AS ENUM ('running', 'done', 'error');

CREATE TABLE "AgentJobStep" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "stepKey" TEXT NOT NULL,
    "nodeType" TEXT NOT NULL,
    "status" "AgentJobStepStatus" NOT NULL DEFAULT 'running',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "input" JSONB,
    "output" JSONB,
    "errorMessage" TEXT,
    "durationMs" INTEGER,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AgentJobStep_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AgentJobStep_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "AgentJob"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AgentJobStep_jobId_stepKey_key" ON "AgentJobStep"("jobId", "stepKey");
CREATE INDEX "AgentJobStep_jobId_status_idx" ON "AgentJobStep"("jobId", "status");
