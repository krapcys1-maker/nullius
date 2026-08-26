-- AlterTable
ALTER TABLE "MemoryLabExperimentalRecord" ADD COLUMN     "origin" TEXT NOT NULL DEFAULT 'SNAPSHOT_SEED';

-- CreateIndex
CREATE INDEX "MemoryLabExperimentalRecord_origin_idx" ON "MemoryLabExperimentalRecord"("origin");
