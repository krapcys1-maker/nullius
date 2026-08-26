-- CreateTable
CREATE TABLE "CanonicalMemoryMetadata" (
    "dedupHash" TEXT NOT NULL,
    "memoryId" TEXT NOT NULL,
    "memoryType" TEXT NOT NULL,
    "epistemicStatus" TEXT,
    "sourceType" TEXT,
    "sourceId" TEXT,
    "sourceUrl" TEXT,
    "runId" TEXT,
    "mechanism" TEXT,
    "regime" TEXT,
    "failureMode" TEXT,
    "evidenceStatus" TEXT,
    "verificationStatus" TEXT,
    "provenance" TEXT,
    "confidence" DOUBLE PRECISION,
    "supersedes" TEXT,
    "supersededBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CanonicalMemoryMetadata_pkey" PRIMARY KEY ("dedupHash")
);

-- CreateTable
CREATE TABLE "ResearchRunMemoryContext" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "recordIds" JSONB NOT NULL,
    "contextText" TEXT NOT NULL,
    "contextHash" TEXT NOT NULL,
    "tokenEstimate" INTEGER NOT NULL,
    "recalledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResearchRunMemoryContext_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CanonicalMemoryMetadata_runId_idx" ON "CanonicalMemoryMetadata"("runId");

-- CreateIndex
CREATE INDEX "CanonicalMemoryMetadata_memoryType_idx" ON "CanonicalMemoryMetadata"("memoryType");

-- CreateIndex
CREATE UNIQUE INDEX "ResearchRunMemoryContext_runId_key" ON "ResearchRunMemoryContext"("runId");
