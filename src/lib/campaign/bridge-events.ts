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

/** Read-only replay of the whole event log — used by tests and by anything reconstructing state from history, never by the append path itself. */
export function readBridgeEvents(eventsPath: string): BridgeEvent[] {
  if (!existsSync(eventsPath)) return [];
  const raw = readFileSync(eventsPath, "utf-8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const events: BridgeEvent[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as BridgeEvent);
    } catch {
      // A malformed line must never crash the reader — append-only logs
      // can in principle be torn by an interrupted write; skip and move on.
      continue;
    }
  }
  return events;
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
