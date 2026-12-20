ALTER TABLE "Document" ADD COLUMN "clientDraftId" TEXT;
CREATE UNIQUE INDEX "Document_conversationId_clientDraftId_key" ON "Document"("conversationId","clientDraftId");
ALTER TABLE "Conversation" ADD COLUMN "importReceipt" TEXT, ADD COLUMN "importDigest" TEXT;
CREATE UNIQUE INDEX "Conversation_userId_importReceipt_key" ON "Conversation"("userId","importReceipt");
