ALTER TABLE "LibraryDocument"
  ADD COLUMN "ingestGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ingestFailures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ingestLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "ingestRetryAt" TIMESTAMP(3),
  ADD COLUMN "ingestError" TEXT,
  ADD COLUMN "embeddingVersion" TEXT;

CREATE INDEX "LibraryDocument_status_ingestLeaseUntil_idx"
  ON "LibraryDocument"("status", "ingestLeaseUntil");

-- Do not put partially indexed passages in the collection searched by Web.
CREATE TABLE "DocumentIngestCheckpoint" (
  "documentId" TEXT NOT NULL REFERENCES "LibraryDocument"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "inputHash" TEXT NOT NULL,
  "embeddingVersion" TEXT NOT NULL,
  embedding vector(1536) NOT NULL,
  PRIMARY KEY ("documentId", "inputHash")
);
ALTER TABLE "DocumentIngestCheckpoint" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_parent ON "DocumentIngestCheckpoint"
  USING (EXISTS (SELECT 1 FROM "LibraryDocument" d WHERE d.id = "DocumentIngestCheckpoint"."documentId"));
REVOKE ALL ON "DocumentIngestCheckpoint" FROM PUBLIC;

-- Retain the existing view's first columns, grants and metadata-only boundary.
CREATE OR REPLACE VIEW sk_document_queue WITH (security_barrier=true) AS
  SELECT id, "userId", "updatedAt", status, "ingestGeneration", "ingestLeaseUntil", "ingestRetryAt"
  FROM "LibraryDocument" WHERE status IN ('queued', 'processing');
