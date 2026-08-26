-- CreateTable
CREATE TABLE "MemoryLabSessionTrace" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "turnId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "queryHash" TEXT,
    "queryPreview" TEXT,
    "canonicalStateHash" TEXT,
    "controlVersion" TEXT,
    "experimentalVersion" TEXT,
    "aRetrievedIds" JSONB,
    "aScores" JSONB,
    "aInjectedIds" JSONB,
    "aContextTokens" INTEGER,
    "aLatencyMs" INTEGER,
    "bRetrievedIds" JSONB,
    "bScores" JSONB,
    "bGraphExpandedIds" JSONB,
    "bContextTokens" INTEGER,
    "bLatencyMs" INTEGER,
    "whichMemoryProducedAnswer" TEXT,
    "newCanonicalRecordIds" JSONB,
    "attemptedCount" INTEGER,
    "retainedCount" INTEGER,
    "bMirrorStatus" TEXT,
    "laterReuseCount" INTEGER,
    "laterUsefulReuseCount" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemoryLabSessionTrace_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MemoryLabSessionTrace_sessionId_idx" ON "MemoryLabSessionTrace"("sessionId");

-- CreateIndex
CREATE INDEX "MemoryLabSessionTrace_phase_idx" ON "MemoryLabSessionTrace"("phase");

-- CreateIndex
CREATE INDEX "MemoryLabSessionTrace_timestamp_idx" ON "MemoryLabSessionTrace"("timestamp");
