/*
  Warnings:

  - Made the column `content` on table `CanonicalMemoryMetadata` required. This step will fail if there are existing NULL values in that column.
  - Made the column `contentHash` on table `CanonicalMemoryMetadata` required. This step will fail if there are existing NULL values in that column.

*/
-- AlterTable
ALTER TABLE "CanonicalMemoryMetadata" ALTER COLUMN "content" SET NOT NULL,
ALTER COLUMN "contentHash" SET NOT NULL;
