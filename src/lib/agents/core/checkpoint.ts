import type { CheckpointType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

export interface WriteCheckpointInput {
  runId: string;
  sessionId: string;
  checkpointType: CheckpointType;
  summary: string;
  state: Record<string, unknown>;
}

export async function writeCheckpoint(input: WriteCheckpointInput) {
  return prisma.agentCheckpoint.create({
    data: {
      runId: input.runId,
      sessionId: input.sessionId,
      checkpointType: input.checkpointType,
      summary: input.summary,
      state: input.state as any,
    },
  });
}

/**
 * Most recent checkpoint for a run, or null when the run has none.
 *
 * Tie-broken on id: several checkpoints can share a createdAt to the
 * millisecond (compaction writes one immediately after a phase_transition), and
 * `createdAt desc` alone leaves which one is "latest" up to the planner. A
 * caller resuming from `?.state ?? {}` would then resume from an arbitrary one
 * of the tied rows without anything indicating the choice was arbitrary.
 *
 * A null return means "this run has no checkpoint", which is not the same as
 * "this run has nothing worth resuming" — callers must branch on it rather than
 * defaulting it away.
 */
export async function latestCheckpoint(runId: string) {
  return prisma.agentCheckpoint.findFirst({
    where: { runId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}
