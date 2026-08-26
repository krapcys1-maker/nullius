-- AlterTable
ALTER TABLE "AgentTask" ADD COLUMN     "failureDiagnostics" JSONB,
ADD COLUMN     "failureFingerprint" TEXT,
ADD COLUMN     "failureKind" TEXT;
