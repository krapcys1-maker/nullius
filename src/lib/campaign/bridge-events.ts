/**
 * Append-only event queue for the ResearchBridgeWatcher (2026-08-24).
 * data/research-bridge/events.jsonl — one JSON object per line, never
 * rewritten or reordered. This is the durable record a future AAMR-side
 * watcher (if one is ever built — see docs/RESEARCH_BRIDGE_WATCHER.md's
 * honest limitation section, none exists as of this writing) could
 * consume to learn "ResearchOS published something."
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { BridgeEvent, BridgeEventType, BridgeDirection } from "./types";

export function appendBridgeEvent(
  eventsPath: string,
  event: Omit<BridgeEvent, "eventId" | "timestamp"> & { eventId?: string; timestamp?: string },
): BridgeEvent {
  const full: BridgeEvent = {
    eventId: event.eventId ?? randomUUID(),
    timestamp: event.timestamp ?? new Date().toISOString(),
    direction: event.direction,
    eventType: event.eventType,
    messageId: event.messageId,
    path: event.path,
    contentHash: event.contentHash,
    status: event.status,
    details: event.details,
  };
  mkdirSync(dirname(eventsPath), { recursive: true });
  appendFileSync(eventsPath, JSON.stringify(full) + "\n", "utf-8");
  return full;
}

export interface BridgeEventLogRead {
  events: BridgeEvent[];
  /** True when the log file does not exist at all — distinct from an existing, empty log. */
  missing: boolean;
  /** How many non-blank lines could not be parsed. Every one is an event that happened and is now unreadable. */
  unreadableLines: number;
  /** 1-based line numbers of the unreadable lines, for repair. */
  unreadableLineNumbers: number[];
}

/**
 * Read-only replay of the whole event log, with the damage reported.
 *
 * The previous version swallowed unparseable lines and returned only what
 * survived, so a torn or truncated log was indistinguishable from a log in
 * which those events never happened — and `latestEventForPath()` over the
 * survivors then answers "this path was never published" with the same
 * confidence for "we published it and the record is corrupt". A dropped
 * line is missing evidence, not evidence of absence; it is still skipped
 * (an append-only log genuinely can be torn by an interrupted write) but it
 * is now counted and surfaced.
 */
export function readBridgeEventLog(eventsPath: string): BridgeEventLogRead {
  if (!existsSync(eventsPath)) return { events: [], missing: true, unreadableLines: 0, unreadableLineNumbers: [] };
  const raw = readFileSync(eventsPath, "utf-8");
  const events: BridgeEvent[] = [];
  const unreadableLineNumbers: number[] = [];
  const allLines = raw.split("\n");
  for (let i = 0; i < allLines.length; i++) {
    const line = allLines[i];
    if (line.trim().length === 0) continue;
    try {
      events.push(JSON.parse(line) as BridgeEvent);
    } catch {
      unreadableLineNumbers.push(i + 1);
    }
  }
  return { events, missing: false, unreadableLines: unreadableLineNumbers.length, unreadableLineNumbers };
}

/**
 * Convenience wrapper returning just the parseable events.
 *
 * THROWS when any line is unreadable. Callers that legitimately want a
 * best-effort read of a damaged log must call readBridgeEventLog() and
 * decide what to do about `unreadableLines` explicitly — silently returning
 * a partial history under a name that reads like a complete one is the
 * whole defect.
 */
export function readBridgeEvents(eventsPath: string): BridgeEvent[] {
  const read = readBridgeEventLog(eventsPath);
  if (read.unreadableLines > 0) {
    throw new Error(
      `readBridgeEvents: ${read.unreadableLines} unreadable line(s) in ${eventsPath} (line ${read.unreadableLineNumbers.slice(0, 5).join(", ")}` +
        `${read.unreadableLineNumbers.length > 5 ? ", …" : ""}) — refusing to return a partial event history as if it were complete. ` +
        `Use readBridgeEventLog() to read it anyway with the damage reported.`,
    );
  }
  return read.events;
}

export function filterEventsByType(events: BridgeEvent[], type: BridgeEventType): BridgeEvent[] {
  return events.filter((e) => e.eventType === type);
}

export function latestEventForPath(events: BridgeEvent[], path: string, direction?: BridgeDirection): BridgeEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].path === path && (!direction || events[i].direction === direction)) return events[i];
  }
  return undefined;
}
