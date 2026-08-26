-- CreateTable
CREATE TABLE "MemoryOperation" (
    "id" TEXT NOT NULL,
    "runId" TEXT,
    "operation" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "recordsWritten" INTEGER,
    "recordsReturned" INTEGER,
    "tokensInjected" INTEGER,
    "latencyMs" INTEGER,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemoryOperation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MemoryOperation_createdAt_idx" ON "MemoryOperation"("createdAt");

-- CreateIndex
CREATE INDEX "MemoryOperation_operation_createdAt_idx" ON "MemoryOperation"("operation", "createdAt");
