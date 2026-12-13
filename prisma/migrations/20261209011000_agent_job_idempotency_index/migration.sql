-- Build the unique index without taking a write lock on existing jobs.
CREATE UNIQUE INDEX CONCURRENTLY "AgentJob_userId_idempotencyKey_key" ON "AgentJob"("userId", "idempotencyKey");
