/**
 * Persistent cursor/state for the ResearchBridgeWatcher (2026-08-24).
 * Lives outside both observed bridge folders (data/research-bridge/), so
 * it's recoverable after a crash without depending on the folders it's
 * tracking. Atomic write (temp file + rename) — a crash mid-write must
 * never leave a half-written, corrupt state file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BridgeItemState, BridgeState } from "./types";

const STATE_SCHEMA_VERSION = "1.0.0";

export function emptyBridgeState(): BridgeState {
  return { schemaVersion: STATE_SCHEMA_VERSION, lastScanAt: null, watcherStartedAt: null, items: {}, lastKnownContract: null };
}

export type BridgeStateSource =
  /** No state file on disk. Genuinely a first-ever start. */
  | "NO_PRIOR_STATE"
  /** A state file was read and understood. */
  | "LOADED"
  /** A state file exists and could not be read or parsed at all. */
  | "UNREADABLE"
  /** A state file parsed but does not match the schema this build understands. */
  | "SCHEMA_MISMATCH";

export interface BridgeStateLoad {
  state: BridgeState;
  source: BridgeStateSource;
  /** Present for UNREADABLE/SCHEMA_MISMATCH — what actually went wrong. */
  error?: string;
}

/**
 * Loads bridge state, saying WHY it is returning what it returns.
 *
 * Every failure path used to return emptyBridgeState() with no signal, so a
 * corrupt or unreadable state file produced a value byte-identical to "this
 * watcher has never run" — and bridge-watcher.ts then logs "first-ever
 * start — no prior state" for a watcher that has a state file it could not
 * read. Startup reconciliation does re-derive what is still on disk, which
 * is why this is recoverable; it does not re-derive anything about files
 * that have since been consumed or moved, and it cannot flag that the
 * durable cursor was lost.
 */
export function loadBridgeStateWithSource(statePath: string): BridgeStateLoad {
  if (!existsSync(statePath)) {
    return { state: emptyBridgeState(), source: "NO_PRIOR_STATE" };
  }
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf-8");
  } catch (err) {
    return { state: emptyBridgeState(), source: "UNREADABLE", error: err instanceof Error ? err.message : String(err) };
  }
  let parsed: Partial<BridgeState>;
  try {
    parsed = JSON.parse(raw) as Partial<BridgeState>;
  } catch (err) {
    return { state: emptyBridgeState(), source: "UNREADABLE", error: err instanceof Error ? err.message : String(err) };
  }
  if (parsed === null || typeof parsed !== "object") {
    return { state: emptyBridgeState(), source: "SCHEMA_MISMATCH", error: `state file parsed to ${parsed === null ? "null" : typeof parsed}, expected an object` };
  }
  if (parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    return {
      state: emptyBridgeState(),
      source: "SCHEMA_MISMATCH",
      error: `schemaVersion ${JSON.stringify(parsed.schemaVersion)} !== ${STATE_SCHEMA_VERSION}`,
    };
  }
  if (typeof parsed.items !== "object" || parsed.items === null) {
    return { state: emptyBridgeState(), source: "SCHEMA_MISMATCH", error: `"items" is ${parsed.items === null ? "null" : typeof parsed.items}, expected an object` };
  }
  return {
    state: {
      schemaVersion: parsed.schemaVersion,
      lastScanAt: parsed.lastScanAt ?? null,
      watcherStartedAt: parsed.watcherStartedAt ?? null,
      items: parsed.items as Record<string, BridgeItemState>,
      lastKnownContract: parsed.lastKnownContract ?? null,
    },
    source: "LOADED",
  };
}

/** Backwards-compatible shape. Prefer loadBridgeStateWithSource() anywhere the reason matters. */
export function loadBridgeState(statePath: string): BridgeState {
  return loadBridgeStateWithSource(statePath).state;
}

/** Atomic write: write to a temp file in the same directory, then rename — rename is atomic on the same filesystem, so a crash mid-write never corrupts the previous good state. */
export function saveBridgeState(statePath: string, state: BridgeState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = join(dirname(statePath), `.${basename(statePath)}.tmp-${process.pid}`);
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmpPath, statePath);
}

export function upsertBridgeItem(state: BridgeState, item: BridgeItemState): BridgeState {
  return { ...state, items: { ...state.items, [item.path]: item } };
}

export function getBridgeItem(state: BridgeState, path: string): BridgeItemState | undefined {
  return state.items[path];
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1];
}
