ALTER TYPE "AgentJobStatus" ADD VALUE 'waiting_approval' AFTER 'running';
CREATE TYPE "HumanInterventionStatus" AS ENUM ('pending', 'approved', 'redirected', 'expired');

CREATE TABLE "HumanIntervention" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "nodeId" TEXT NOT NULL,
    "stepKey" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "HumanInterventionStatus" NOT NULL DEFAULT 'pending',
    "instruction" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "HumanIntervention_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "HumanIntervention_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "AgentJob"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "HumanIntervention_jobId_attempt_nodeId_key" ON "HumanIntervention"("jobId", "attempt", "nodeId");
CREATE INDEX "HumanIntervention_userId_status_expiresAt_idx" ON "HumanIntervention"("userId", "status", "expiresAt");
CREATE INDEX "AgentJob_status_executionDeadline_idx" ON "AgentJob"("status", "executionDeadline");
