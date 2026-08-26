/**
 * Persistent Memory Lab state (contract §31/§32) — append-only. Every call
 * to recordExperimentEvent() INSERTs a new MemoryLabExperiment row; nothing
 * here ever UPDATEs or DELETEs one, so no historical experiment record can
 * be silently overwritten. "Current" state is simply the most recent row.
 */
import { prisma } from "@/lib/db/prisma";
import { MEMORY_LAB_VERSION } from "./config";

export interface ExperimentEventInput {
  controlProvider: string;
  experimentalProvider: string;
  snapshotId?: string;
  snapshotHash?: string;
  recordCount?: number;
  bVariant?: string;
  shadowEnabled?: boolean;
  benchmarkStatus: string;
  lastReadinessCheck?: unknown;
  event?: unknown;
  costUsd?: number;
  knownIssues?: unknown;
  note?: string;
}

export async function recordExperimentEvent(input: ExperimentEventInput) {
  return prisma.memoryLabExperiment.create({
    data: {
      memoryLabVersion: MEMORY_LAB_VERSION,
      controlProvider: input.controlProvider,
      experimentalProvider: input.experimentalProvider,
      snapshotId: input.snapshotId ?? null,
      snapshotHash: input.snapshotHash ?? null,
      recordCount: input.recordCount ?? null,
      bVariant: input.bVariant ?? null,
      shadowEnabled: input.shadowEnabled ?? false,
      benchmarkStatus: input.benchmarkStatus,
      lastReadinessCheck: (input.lastReadinessCheck as object) ?? undefined,
      event: (input.event as object) ?? undefined,
      costUsd: input.costUsd ?? 0,
      knownIssues: (input.knownIssues as object) ?? undefined,
      note: input.note ?? null,
    },
  });
}

export async function getLatestExperimentState() {
  return prisma.memoryLabExperiment.findFirst({ orderBy: { createdAt: "desc" } });
}

export async function listExperimentHistory() {
  return prisma.memoryLabExperiment.findMany({ orderBy: { createdAt: "desc" } });
}
