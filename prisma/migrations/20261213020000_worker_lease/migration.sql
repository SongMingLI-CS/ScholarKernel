-- A worker generation fences writes within a billing attempt.
ALTER TABLE "AgentJob" ADD COLUMN "workerGeneration" INTEGER NOT NULL DEFAULT 0,
                       ADD COLUMN "workerLeaseUntil" TIMESTAMP(3);
ALTER TABLE "AgentJobStep" ADD COLUMN "workerGeneration" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "AgentJob_status_workerLeaseUntil_idx" ON "AgentJob"("status", "workerLeaseUntil");
