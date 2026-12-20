-- Keep this command out of a transaction and separate from ALTER TABLE.
CREATE INDEX CONCURRENTLY "AgentJob_conversation_page_idx"
ON "AgentJob" ("userId", "conversationId", "createdAt" DESC, "id" DESC);
