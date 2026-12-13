CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE "Project" (
    "id" TEXT PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "Project_userId_name_key" ON "Project" ("userId", "name");

CREATE TABLE "LibraryDocument" (
    "id" TEXT PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT,
    "projectId" TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "title" TEXT NOT NULL,
    "objectKey" TEXT,
    "mimeType" TEXT,
    "size" INTEGER,
    "sourceKey" TEXT,
    "doi" TEXT,
    "arxivId" TEXT,
    "content" TEXT,
    "sections" JSONB,
    "formulas" JSONB,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "LibraryDocument_objectKey_key" ON "LibraryDocument" ("objectKey");
CREATE UNIQUE INDEX "LibraryDocument_projectId_sourceKey_key" ON "LibraryDocument" ("projectId", "sourceKey");
CREATE INDEX "LibraryDocument_userId_organizationId_projectId_status_idx" ON "LibraryDocument" ("userId", "organizationId", "projectId", "status");
CREATE INDEX "LibraryDocument_status_updatedAt_idx" ON "LibraryDocument" ("status", "updatedAt");

CREATE TABLE "DocumentChunk" (
    "id" TEXT PRIMARY KEY,
    "documentId" TEXT NOT NULL REFERENCES "LibraryDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "ordinal" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "page" INTEGER,
    "bbox" JSONB,
    "sectionTitle" TEXT,
    "embedding" vector(1536),
    "tsv" tsvector
);
CREATE UNIQUE INDEX "DocumentChunk_documentId_ordinal_key" ON "DocumentChunk" ("documentId", "ordinal");
CREATE INDEX "DocumentChunk_tsv_idx" ON "DocumentChunk" USING GIN ("tsv");
CREATE INDEX "DocumentChunk_embedding_idx" ON "DocumentChunk" USING hnsw ("embedding" vector_cosine_ops);
