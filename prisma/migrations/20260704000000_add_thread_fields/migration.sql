-- Add thread-awareness columns for the X API v2 enrichment
ALTER TABLE "Bookmark" ADD COLUMN "conversationId" TEXT;
ALTER TABLE "Bookmark" ADD COLUMN "threadJson" TEXT;

CREATE INDEX "Bookmark_conversationId_idx" ON "Bookmark"("conversationId");
