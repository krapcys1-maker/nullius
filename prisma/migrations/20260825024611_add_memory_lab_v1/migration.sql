-- CreateTable
CREATE TABLE "MemoryLabSnapshot" (
    "snapshotId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceCommit" TEXT,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "canonicalRecordCount" INTEGER NOT NULL,
    "aggregateHash" TEXT NOT NULL,
    "memoryTypeCounts" JSONB NOT NULL,
    "epistemicStatusCounts" JSONB NOT NULL,
    "sourceRunCounts" JSONB NOT NULL,
    "provenanceCoverage" INTEGER NOT NULL,
    "label" TEXT,

    CONSTRAINT "MemoryLabSnapshot_pkey" PRIMARY KEY ("snapshotId")
);

-- CreateTable
CREATE TABLE "MemoryLabSnapshotRecord" (
    "snapshotId" TEXT NOT NULL,
    "dedupHash" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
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
    "originalCreatedAt" TIMESTAMP(3) NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemoryLabSnapshotRecord_pkey" PRIMARY KEY ("snapshotId","dedupHash")
);

-- CreateTable
CREATE TABLE "MemoryLabExperimentalRecord" (
    "bankId" TEXT NOT NULL,
    "dedupHash" TEXT NOT NULL,
    "variant" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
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
    "sourceSnapshotId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MemoryLabExperimentalRecord_pkey" PRIMARY KEY ("bankId","dedupHash")
);

-- CreateTable
CREATE TABLE "MemoryLabGraphEdge" (
    "edgeId" TEXT NOT NULL,
    "bankId" TEXT NOT NULL,
    "sourceNode" TEXT NOT NULL,
    "targetNode" TEXT NOT NULL,
    "edgeType" TEXT NOT NULL,
    "creationMethod" TEXT NOT NULL,
    "semanticStrength" DOUBLE PRECISION,
    "cooccurrenceStrength" DOUBLE PRECISION,
    "causalConfidence" DOUBLE PRECISION,
    "utilityStrength" DOUBLE PRECISION,
    "sourceRecordIds" JSONB NOT NULL,
    "provenance" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MemoryLabGraphEdge_pkey" PRIMARY KEY ("edgeId")
);

-- CreateTable
CREATE TABLE "MemoryLabShadowLog" (
    "id" TEXT NOT NULL,
    "runId" TEXT,
    "queryHash" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "aRecordIds" JSONB NOT NULL,
    "bRecordIds" JSONB NOT NULL,
    "overlapCount" INTEGER NOT NULL,
    "aContextTokens" INTEGER,
    "bContextTokens" INTEGER,
    "aLatencyMs" INTEGER,
    "bLatencyMs" INTEGER,
    "candidateCountA" INTEGER,
    "candidateCountB" INTEGER,
    "graphExpansions" INTEGER,
    "errorB" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemoryLabShadowLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MemoryLabExperiment" (
    "id" TEXT NOT NULL,
    "memoryLabVersion" TEXT NOT NULL,
    "controlProvider" TEXT NOT NULL,
    "experimentalProvider" TEXT NOT NULL,
    "snapshotId" TEXT,
    "snapshotHash" TEXT,
    "recordCount" INTEGER,
    "bVariant" TEXT,
    "shadowEnabled" BOOLEAN NOT NULL DEFAULT false,
    "benchmarkStatus" TEXT NOT NULL,
    "lastReadinessCheck" JSONB,
    "event" JSONB,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "knownIssues" JSONB,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemoryLabExperiment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MemoryLabSnapshot_createdAt_idx" ON "MemoryLabSnapshot"("createdAt");

-- CreateIndex
CREATE INDEX "MemoryLabSnapshotRecord_snapshotId_idx" ON "MemoryLabSnapshotRecord"("snapshotId");

-- CreateIndex
CREATE INDEX "MemoryLabExperimentalRecord_bankId_idx" ON "MemoryLabExperimentalRecord"("bankId");

-- CreateIndex
CREATE INDEX "MemoryLabExperimentalRecord_memoryType_idx" ON "MemoryLabExperimentalRecord"("memoryType");

-- CreateIndex
CREATE INDEX "MemoryLabGraphEdge_bankId_idx" ON "MemoryLabGraphEdge"("bankId");

-- CreateIndex
CREATE INDEX "MemoryLabGraphEdge_sourceNode_idx" ON "MemoryLabGraphEdge"("sourceNode");

-- CreateIndex
CREATE INDEX "MemoryLabGraphEdge_targetNode_idx" ON "MemoryLabGraphEdge"("targetNode");

-- CreateIndex
CREATE UNIQUE INDEX "MemoryLabGraphEdge_bankId_sourceNode_targetNode_edgeType_key" ON "MemoryLabGraphEdge"("bankId", "sourceNode", "targetNode", "edgeType");

-- CreateIndex
CREATE INDEX "MemoryLabShadowLog_runId_idx" ON "MemoryLabShadowLog"("runId");

-- CreateIndex
CREATE INDEX "MemoryLabShadowLog_timestamp_idx" ON "MemoryLabShadowLog"("timestamp");

-- CreateIndex
CREATE INDEX "MemoryLabExperiment_createdAt_idx" ON "MemoryLabExperiment"("createdAt");

-- AddForeignKey
ALTER TABLE "MemoryLabSnapshotRecord" ADD CONSTRAINT "MemoryLabSnapshotRecord_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "MemoryLabSnapshot"("snapshotId") ON DELETE CASCADE ON UPDATE CASCADE;
