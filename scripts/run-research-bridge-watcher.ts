/**
 * Entrypoint for the ResearchBridgeWatcher (2026-08-24). A plain, long-running
 * $0 filesystem daemon — no UI dependency, started the same way as the
 * research worker (`pnpm worker`).
 *
 * Usage: pnpm research:bridge
 *
 * This process issues zero model calls itself. getActiveRunCount/
 * getTodaySpendUsd below are read-only Postgres queries used only to
 * populate the BUDGET_AVAILABLE / NO_ACTIVE_CONFLICTING_RUN intake gates —
 * they never write anything and never launch a run. See
 * docs/RESEARCH_BRIDGE_WATCHER.md for the full picture, including which
 * half of the bridge is genuinely autonomous today and which is not.
 */
import "dotenv/config";

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prisma } from "../src/lib/db/prisma";
import { logger } from "../src/lib/utils/logger";
import { ResearchBridgeWatcher } from "../src/lib/campaign/bridge-watcher";
import type { BridgeEvent } from "../src/lib/campaign/types";

const DATA_DIR = join(__dirname, "..", "data", "research-bridge");
const STATE_PATH = join(DATA_DIR, "state.json");
const EVENTS_PATH = join(DATA_DIR, "events.jsonl");
const LOCK_PATH = join(DATA_DIR, "watcher.pid");
const ACTIVE_RUN_STATUSES = ["queued", "running", "paused"] as const;
const DEFAULT_BUDGET_CAP_USD = 2.0;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** PID-file single-instance lock (§25) — a stale lock from a crashed process is safely reclaimed once its PID is confirmed dead, never assumed dead just because the file exists. */
function acquireSingleInstanceLock(lockPath: string): { acquired: true } | { acquired: false; heldByPid: number } {
  mkdirSync(dirname(lockPath), { recursive: true });
  if (existsSync(lockPath)) {
    const raw = readFileSync(lockPath, "utf-8").trim();
    const existingPid = Number(raw);
    if (Number.isFinite(existingPid) && existingPid > 0 && isProcessAlive(existingPid)) {
      return { acquired: false, heldByPid: existingPid };
    }
  }
  writeFileSync(lockPath, String(process.pid), "utf-8");
  return { acquired: true };
}

function releaseSingleInstanceLock(lockPath: string): void {
  try {
    if (existsSync(lockPath) && Number(readFileSync(lockPath, "utf-8").trim()) === process.pid) {
      unlinkSync(lockPath);
    }
  } catch (err) {
    logger.warn({ err }, "failed to release bridge watcher lock file (non-fatal)");
  }
}

async function getActiveRunCount(): Promise<number> {
  return prisma.researchRun.count({ where: { status: { in: [...ACTIVE_RUN_STATUSES] } } });
}

async function getTodaySpendUsd(): Promise<number> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const result = await prisma.modelCall.aggregate({
    _sum: { estimatedCostUsd: true },
    where: { createdAt: { gte: startOfDay } },
  });
  return result._sum.estimatedCostUsd ?? 0;
}

function onBridgeEvent(event: BridgeEvent): void {
  logger.info(
    { eventType: event.eventType, direction: event.direction, messageId: event.messageId, path: event.path, status: event.status },
    "bridge event",
  );
  // Deliberately does NOT auto-launch a run on AAMR_RESEARCH_REQUEST_READY.
  // Per the brief's own §12/§14, deciding whether/what/when to actually
  // spend money is the Campaign Supervisor's job — today that is a human-
  // or-agent-in-the-loop decision process (as it was throughout the Night
  // Campaign), not autonomous code. This handler's job stops at making the
  // signal visible; see docs/RESEARCH_BRIDGE_WATCHER.md for why that
  // boundary is deliberate, not an oversight.
}

async function main() {
  const lock = acquireSingleInstanceLock(LOCK_PATH);
  if (!lock.acquired) {
    logger.error({ heldByPid: lock.heldByPid }, "another research-bridge watcher instance is already running — exiting");
    process.exit(1);
  }

  const budgetCapUsd = Number(process.env.RESEARCH_BRIDGE_BUDGET_CAP_USD ?? DEFAULT_BUDGET_CAP_USD);

  const watcher = new ResearchBridgeWatcher({
    statePath: STATE_PATH,
    eventsPath: EVENTS_PATH,
    budgetCapUsd,
    getActiveRunCount,
    getTodaySpendUsd,
    onEvent: onBridgeEvent,
    log: (line) => logger.info(line),
  });

  await watcher.start();
  logger.info({ budgetCapUsd, statePath: STATE_PATH, eventsPath: EVENTS_PATH }, "research-bridge watcher running");

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "research-bridge watcher shutdown");
    watcher.stop();
    releaseSingleInstanceLock(LOCK_PATH);
    try {
      await prisma.$disconnect();
    } catch {
      // best-effort
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error({ err }, "research-bridge watcher bootstrap failed");
  releaseSingleInstanceLock(LOCK_PATH);
  process.exit(1);
});
