-- AlterTable
ALTER TABLE "CanonicalMemoryMetadata" ADD COLUMN     "rejectionReason" TEXT,
ADD COLUMN     "reopenCondition" TEXT;

-- AlterTable
ALTER TABLE "MemoryLabExperimentalRecord" ADD COLUMN     "rejectionReason" TEXT,
ADD COLUMN     "reopenCondition" TEXT;
