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

export function loadBridgeState(statePath: string): BridgeState {
  if (!existsSync(statePath)) {
    return emptyBridgeState();
  }
  try {
    const raw = readFileSync(statePath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<BridgeState>;
    if (parsed.schemaVersion !== STATE_SCHEMA_VERSION || typeof parsed.items !== "object" || parsed.items === null) {
      // Unknown/corrupt state shape — fail safe by starting fresh rather
      // than trusting a shape we don't recognize. Reconciliation on
      // startup (see bridge-watcher.ts) re-derives what it can from the
      // actual files, so this is recoverable, not silent data loss of
      // anything still on disk.
      return emptyBridgeState();
    }
    return {
      schemaVersion: parsed.schemaVersion,
      lastScanAt: parsed.lastScanAt ?? null,
      watcherStartedAt: parsed.watcherStartedAt ?? null,
      items: parsed.items as Record<string, BridgeItemState>,
      lastKnownContract: parsed.lastKnownContract ?? null,
    };
  } catch {
    return emptyBridgeState();
  }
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
