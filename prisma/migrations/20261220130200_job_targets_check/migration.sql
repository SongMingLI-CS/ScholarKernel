-- Validation takes a weaker lock than adding the columns.
ALTER TABLE "AgentJob" VALIDATE CONSTRAINT "AgentJob_target_matches_config";
