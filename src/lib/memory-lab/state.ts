/**
 * Persistent Memory Lab state (contract §31/§32) — append-only. Every call
 * to recordExperimentEvent() INSERTs a new MemoryLabExperiment row; nothing
 * here ever UPDATEs or DELETEs one, so no historical experiment record can
 * be silently overwritten. "Current" state is simply the most recent row.
 */
import { prisma } from "@/lib/db/prisma";
import { MEMORY_LAB_VERSION } from "./config";

/**
 * Why the `costUsd` on this row is the number it is.
 *
 * `costUsd` was optional and defaulted to 0. Not one of the seven call
 * sites passed it, so every MemoryLabExperiment row ever written records
 * $0.00 — including memory-lab-seed-b.ts, whose whole job is issuing real
 * billed Hindsight retain() calls (the 2026-08-24 S0 reseed cost $0.1440
 * and is in the ledger as zero). An unmeasured cost is not a zero cost.
 *
 * The column is a non-nullable Float, so "unmeasured" cannot be expressed
 * as null without a migration; it is carried alongside the number instead,
 * and merged into the row's own `event` JSON so no reader can see the 0
 * without also seeing why it is 0.
 */
export type MemoryLabCostBasis =
  /** A real figure, derived from actual token/billing accounting for this event. */
  | "MEASURED"
  /** Structurally free: Postgres reads, tag lookups, bank create/delete — no LLM call is reachable from this code path. */
  | "ZERO_BY_CONSTRUCTION"
  /** This event DID spend money and the amount was not captured. costUsd is a floor, not the cost. */
  | "UNMEASURED";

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
  /** Required — see MemoryLabCostBasis. There is no default, deliberately. */
  costUsd: number;
  /** Required — states whether `costUsd` is a measurement, a structural zero, or a placeholder. */
  costBasis: MemoryLabCostBasis;
  knownIssues?: unknown;
  note?: string;
}

export async function recordExperimentEvent(input: ExperimentEventInput) {
  if (!Number.isFinite(input.costUsd) || input.costUsd < 0) {
    throw new Error(`recordExperimentEvent: costUsd must be a finite, non-negative number (got ${String(input.costUsd)})`);
  }
  if (input.costBasis === "ZERO_BY_CONSTRUCTION" && input.costUsd !== 0) {
    throw new Error(`recordExperimentEvent: costBasis ZERO_BY_CONSTRUCTION contradicts costUsd=${input.costUsd}`);
  }

  const baseEvent = input.event && typeof input.event === "object" && !Array.isArray(input.event) ? (input.event as Record<string, unknown>) : undefined;
  const event: Record<string, unknown> = { ...(baseEvent ?? {}), costBasis: input.costBasis };
  if (input.event !== undefined && baseEvent === undefined) event.event = input.event;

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
      event: event as object,
      costUsd: input.costUsd,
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
