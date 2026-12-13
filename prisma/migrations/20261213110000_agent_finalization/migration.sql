-- A successful provider response must survive failures of the separate
-- settlement / Canvas publication transaction. No prompt or result goes in
-- sk_agent_queue; the existing AgentJob tenant policies still apply.
ALTER TABLE "AgentJob" ADD COLUMN "pendingResult" JSONB;
ALTER TABLE "AgentJob" ADD CONSTRAINT "AgentJob_pendingResult_active_check"
  CHECK ("pendingResult" IS NULL OR (
    status IN ('running', 'pending') AND "executionDeadline" IS NOT NULL
    AND jsonb_typeof("pendingResult" -> 'final') = 'string'
    AND jsonb_typeof("pendingResult" -> 'nodes') = 'array'
    AND jsonb_typeof("pendingResult" -> 'sources') = 'array'
  ) IS TRUE) NOT VALID;
ALTER TABLE "AgentJob" VALIDATE CONSTRAINT "AgentJob_pendingResult_active_check";
