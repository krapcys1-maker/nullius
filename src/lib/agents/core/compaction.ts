import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { latestTournamentOnly } from "./ranking-tournament";
import { writeCheckpoint } from "./checkpoint";
import { writeMemory } from "./memory";
import { emitEvent } from "./events";
import { logger } from "@/lib/utils/logger";

/**
 * Context compaction.
 *
 * When event/memory counts grow beyond `MAX_EVENTS_KEPT`, fold older events
 * (oldest first) into a single AgentMemory of type "progress" and create a
 * `compaction` checkpoint. This preserves identifiers (PMIDs, DOIs, hypothesis
 * IDs, ranking IDs, task IDs) and the rationale of past actions, without
 * dragging raw chat history forward.
 */
const MAX_EVENTS_KEPT = 200;
const FOLD_BATCH = 60;

/**
 * The last event this session has already folded, or null if none.
 *
 * Without this, `maybeCompact` counted *all* events and folded the *oldest*
 * ones every time it ran. Nothing deletes or marks an AgentEvent anywhere in
 * this codebase, so the count never came back down: once a session passed 200
 * events, every subsequent supervisor iteration re-folded the same oldest
 * events into a new AgentMemory row and wrote a fresh `compaction` checkpoint
 * saying "Folded N earlier events into durable memory".
 *
 * That is a status recording work that did not happen. The checkpoint and the
 * event are both written unconditionally after the fold, so a reader — human or
 * audit script — sees a run that compacted its context dozens of times, when in
 * fact it compacted the same 31 events dozens of times and freed nothing. Worse,
 * the compaction *emits an event of its own*, so each pass pushed the count up
 * and guaranteed the next pass would fire too: a self-sustaining loop whose only
 * output is duplicate memory rows competing for the prompt budget in
 * buildContextBlock.
 *
 * Resolved through the event id rather than a stored timestamp so that
 * `compaction` checkpoints written by the previous implementation — which
 * already recorded `foldedToId` — are honoured on a resumed run instead of
 * being treated as absent.
 */
async function lastFoldedEvent(
  runId: string,
  sessionId: string,
): Promise<{ id: string; createdAt: Date } | null> {
  const cp = await prisma.agentCheckpoint.findFirst({
    where: { runId, sessionId, checkpointType: "compaction" },
    orderBy: { createdAt: "desc" },
    select: { id: true, state: true },
  });
  if (!cp) return null;

  const foldedToId = (cp.state as { foldedToId?: unknown } | null)?.foldedToId;
  if (typeof foldedToId !== "string" || foldedToId.length === 0) {
    logger.warn(
      { runId, sessionId, checkpointId: cp.id },
      "compaction checkpoint has no usable foldedToId — folding from the start of the session",
    );
    return null;
  }

  const ev = await prisma.agentEvent.findUnique({
    where: { id: foldedToId },
    select: { id: true, createdAt: true },
  });
  if (!ev) {
    logger.warn(
      { runId, sessionId, foldedToId },
      "compaction watermark points at a missing event — folding from the start of the session",
    );
    return null;
  }
  return ev;
}

export async function maybeCompact(runId: string, sessionId: string): Promise<{ compacted: boolean }> {
  const watermark = await lastFoldedEvent(runId, sessionId);

  // Strictly-after the watermark, tie-broken on id so two events written in the
  // same millisecond cannot be skipped or folded twice.
  const pendingWhere: Prisma.AgentEventWhereInput = {
    runId,
    sessionId,
    ...(watermark
      ? {
          OR: [
            { createdAt: { gt: watermark.createdAt } },
            { createdAt: watermark.createdAt, id: { gt: watermark.id } },
          ],
        }
      : {}),
  };

  const pending = await prisma.agentEvent.count({ where: pendingWhere });
  if (pending <= MAX_EVENTS_KEPT) return { compacted: false };

  const olderEvents = await prisma.agentEvent.findMany({
    where: pendingWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: Math.min(FOLD_BATCH, pending - MAX_EVENTS_KEPT + 30),
  });
  if (olderEvents.length === 0) return { compacted: false };

  const summary = olderEvents
    .map((e) => `[${e.createdAt.toISOString()}] ${e.agentName}/${e.eventType}: ${e.title}`)
    .join("\n");

  // Preserve identifiers in the compaction payload
  const preserved = {
    sourceDocuments: await prisma.sourceDocument.findMany({
      where: { runId },
      select: { id: true, sourceType: true, pmid: true, doi: true, title: true },
    }),
    hypotheses: await prisma.hypothesis.findMany({
      where: { runId },
      select: { id: true, title: true, status: true, overallScore: true },
    }),
    // Latest tournament only. This list is folded into durable `progress`
    // memory, so an unscoped read does not merely mislead one prompt — it
    // writes a mixture of superseded tournaments into the record later runs
    // read back as fact.
    // Latest tournament only. This list is folded into durable `progress`
    // memory, so an unscoped read does not merely mislead one prompt — it
    // writes a mixture of superseded tournaments into the record later runs
    // read back as fact.
    rankings: latestTournamentOnly(
      await prisma.ranking.findMany({
        where: { runId },
        select: { hypothesisId: true, rank: true, eloScore: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      }),
    ).sort((a, b) => a.rank - b.rank),
  };

  await writeMemory({
    runId,
    sessionId,
    memoryType: "progress",
    title: `Compaction (${olderEvents.length} events folded)`,
    content: summary,
    payload: preserved,
    importanceScore: 0.4,
  });

  // Written before the "compacted" event below, so the watermark this
  // checkpoint carries already covers everything that was actually folded.
  await writeCheckpoint({
    runId,
    sessionId,
    checkpointType: "compaction",
    summary: `Folded ${olderEvents.length} earlier events into memory.`,
    state: {
      foldedFromId: olderEvents[0].id,
      foldedToId: olderEvents[olderEvents.length - 1].id,
      foldedThroughAt: olderEvents[olderEvents.length - 1].createdAt.toISOString(),
      foldedCount: olderEvents.length,
      pendingBeforeFold: pending,
      preserved: {
        sourceCount: preserved.sourceDocuments.length,
        hypothesisCount: preserved.hypotheses.length,
        rankingCount: preserved.rankings.length,
      },
    },
  });

  await emitEvent({
    runId,
    sessionId,
    agentName: "SupervisorAgent",
    eventType: "checkpoint",
    title: "Compaction checkpoint",
    message: `Folded ${olderEvents.length} earlier events into durable memory.`,
  });

  return { compacted: true };
}
