import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResearchBridgeWatcher } from "@/lib/campaign/bridge-watcher";
import { evaluateIntakeGates, type IntakeGateInput } from "@/lib/campaign/bridge-intake";
import { AAMR_TO_RESEARCHOS_BRIDGE_PATH, RESEARCHOS_TO_AAMR_BRIDGE_PATH } from "@/lib/campaign/aamr-contract-reader";
import type { AamrContract, BridgeEvent } from "@/lib/campaign/types";

// Real filesystem, temp directories per test (never the real production
// bridge folders — see the dedicated read-only describe block at the
// bottom for the one test that touches the real paths, and even that one
// only ever reads). The watcher's whole job is observing real files, so a
// filesystem mock would not actually exercise the code under test.

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Raw wire-format fixture, matching AAMR's REAL published
// researchos_contract_v1.json shape (confirmed 2026-08-25) — see the same
// note in tests/aamr-contract-reader.test.ts. researchRequests here uses
// AAMR's real embedded-request shape ({id, linked_gap, requires_capabilities,
// ...}), distinct from validRequest() below, which builds ResearchOS's own
// hypothetical STANDALONE-file shape (still supported as a fallback, but
// not how AAMR actually publishes requests today).
function validContract(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1",
    generatedAt: new Date().toISOString(),
    aamrCommit: "abc123",
    testability: [
      { capability: "retrieval", status: "CAN_TEST_NOW", reason: "dominant tested category" },
      { capability: "embeddings", status: "CAN_TEST_NOW", reason: "local, free" },
      { capability: "model-fine-tuning", status: "CANNOT_TEST_NOW", reason: "scope.md: out of scope during research phase" },
    ],
    openGaps: [{ gap_id: "gap-1", title: "context-sufficiency gate", status: "OPEN", priority: "high", blocked_by: [] }],
    doNotRediscover: [{ canonical_name: "Raw Provenance Expansion", aliases: ["verbatim fallback", "raw recovery"], status: "DROP_UNSUPPORTED", ledger_entry: "H" }],
    researchRequests: [],
    ...overrides,
  };
}

// ResearchOS's own hypothetical standalone-file shape — parsed by
// parseResearchRequestFile() for a JSON file under RESEARCH_REQUESTS/, kept
// as a supported fallback even though AAMR's real requests arrive embedded
// in the contract instead (see embeddedRequest() further below and the
// dedicated "embedded research requests" describe block).
function validRequest(overrides: Record<string, unknown> = {}) {
  return {
    requestId: "req-1",
    status: "OPEN",
    description: "a standalone test request with no gap/precondition entanglement",
    ...overrides,
  };
}

// AAMR's real embedded-request shape (confirmed 2026-08-25) — goes inside
// validContract()'s researchRequests array, not a standalone file.
function embeddedRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    status: "OPEN",
    priority: "MEDIUM",
    standalone: true,
    source: "RESEARCH_REQUESTS/req-1.md",
    ...overrides,
  };
}

function snapshotDir(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { recursive: true } as any) as string[]) {
    const full = join(dir, entry);
    try {
      out[entry] = statSync(full).mtimeMs;
    } catch {
      // transient entry (e.g. a directory placeholder) — ignore
    }
  }
  return out;
}

describe("ResearchBridgeWatcher", () => {
  let dirs: string[] = [];
  let activeWatcher: ResearchBridgeWatcher | null = null;

  function freshDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    activeWatcher?.stop();
    activeWatcher = null;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function makeWatcher(opts: {
    aamrDir: string;
    outboxDir: string;
    stateDir: string;
    onEvent?: (e: BridgeEvent) => void;
    getActiveRunCount?: () => Promise<number>;
    getTodaySpendUsd?: () => Promise<number>;
    budgetCapUsd?: number;
    reconciliationIntervalMs?: number;
    stabilityDebounceMs?: number;
  }): ResearchBridgeWatcher {
    return new ResearchBridgeWatcher({
      aamrToResearchOsPath: opts.aamrDir,
      researchOsToAamrPath: opts.outboxDir,
      statePath: join(opts.stateDir, "state.json"),
      eventsPath: join(opts.stateDir, "events.jsonl"),
      reconciliationIntervalMs: opts.reconciliationIntervalMs ?? 100,
      stabilityDebounceMs: opts.stabilityDebounceMs ?? 30,
      budgetCapUsd: opts.budgetCapUsd ?? 2.0,
      getActiveRunCount: opts.getActiveRunCount ?? (async () => 0),
      getTodaySpendUsd: opts.getTodaySpendUsd ?? (async () => 0),
      onEvent: opts.onEvent,
    });
  }

  it("[1] a new AAMR research request is detected", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-1.json"), JSON.stringify(validRequest()));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_NEW" && e.messageId === "req-1")).toBe(true);
    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-1")).toBe(true);
  });

  it("[audit-2026-08-25] a CLOSED standalone-file request never reaches the gates, mirroring the embedded path's own CLOSED handling", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-closed.json"), JSON.stringify(validRequest({ requestId: "req-closed", status: "CLOSED" })));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(events.some((e) => e.messageId === "req-closed")).toBe(false);
  });

  it("[2] the same unchanged file is never processed twice across reconciliation passes", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-1.json"), JSON.stringify(validRequest()));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e), reconciliationIntervalMs: 60 });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(700); // several reconciliation ticks over an unchanged file

    expect(events.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-1")).toHaveLength(1);
  });

  it("[3] a file written before the watcher ever started is still recovered by startup reconciliation, not just fs.watch", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    // Written before start() — fs.watch was never attached when this file
    // appeared, so only startup reconciliation (never trusting prior state,
    // per the "no fresh-start assumption" requirement) can discover it.
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-early.json"), JSON.stringify(validRequest({ requestId: "req-early" })));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_NEW" && e.messageId === "req-early")).toBe(true);
  });

  it("[4] a partial/still-writing file is ignored until it is genuinely stable", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    const reqPath = join(aamrDir, "RESEARCH_REQUESTS", "req-slow.json");

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e), reconciliationIntervalMs: 80, stabilityDebounceMs: 40 });
    activeWatcher = watcher;
    await watcher.start();

    // Simulate a writer still appending — rewrite every 20ms, well inside
    // the 40ms stability window, for 200ms straight.
    for (let i = 0; i < 10; i++) {
      writeFileSync(reqPath, JSON.stringify(validRequest({ requestId: "req-slow", description: `partial write #${i}` })));
      await sleep(20);
    }
    expect(events.some((e) => e.path === reqPath)).toBe(false); // never stable long enough to be read

    writeFileSync(reqPath, JSON.stringify(validRequest({ requestId: "req-slow", description: "final content" })));
    await sleep(500); // now let it settle
    expect(events.some((e) => e.path === reqPath)).toBe(true); // eventually processed once genuinely stable
  });

  it("[5] the same requestId mutated after publication produces a conflict, never silently treated as new", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    const reqPath = join(aamrDir, "RESEARCH_REQUESTS", "req-1.json");
    writeFileSync(reqPath, JSON.stringify(validRequest({ description: "version 1" })));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);
    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-1")).toBe(true);

    // Same requestId, different content — mutation after publication, not a fresh request.
    writeFileSync(reqPath, JSON.stringify(validRequest({ description: "version 2 — mutated after the first was already processed" })));
    await sleep(500);

    expect(
      events.some(
        (e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "req-1" && e.status === "CONFLICT" && e.details.blockedBy === "NOT_DUPLICATE_ID",
      ),
    ).toBe(true);
  });

  it("[6] invalid schema is safely blocked, never crashes the watcher", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-bad.json"), "{ this is not valid json at all");

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await expect(watcher.start()).resolves.toBeUndefined(); // never throws
    await sleep(500);

    expect(events.some((e) => e.eventType === "BRIDGE_ERROR" && e.status === "INVALID_SCHEMA")).toBe(true);
  });

  it("[7] a request requiring an explicitly excluded capability is blocked (CANNOT_TEST_NOW-equivalent)", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(
      join(aamrDir, "researchos_contract_v1.json"),
      JSON.stringify(
        validContract({ testability: [{ capability: "retrieval", status: "CAN_TEST_NOW", reason: "ok" }, { capability: "model-fine-tuning", status: "CANNOT_TEST_NOW", reason: "scope.md" }] }),
      ),
    );
    writeFileSync(
      join(aamrDir, "RESEARCH_REQUESTS", "req-precond.json"),
      JSON.stringify(validRequest({ requestId: "req-precond", atomicMechanism: "gradient-based consolidation", requiredCapabilities: ["model-fine-tuning"] })),
    );

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(
      events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "req-precond" && e.details.blockedBy === "TESTABILITY_COMPATIBLE"),
    ).toBe(true);
    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-precond")).toBe(false);
  });

  it("[8] a request whose gap depends on an unresolved experiment is blocked (WAITING_FOR_EXPERIMENT-equivalent)", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(
      join(aamrDir, "researchos_contract_v1.json"),
      JSON.stringify(validContract({ openGaps: [{ gap_id: "gap-1", title: "needs experiment #3 first", status: "BLOCKED", blocked_by: ["experiment-3"] }] })),
    );
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-dep.json"), JSON.stringify(validRequest({ requestId: "req-dep", gapId: "gap-1" })));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(
      events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "req-dep" && e.details.blockedBy === "DEPENDENCY_READY"),
    ).toBe(true);
  });

  it("[9] a request matching a DO_NOT_REDISCOVER alias is blocked, never silently treated as novel", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    // "verbatim fallback" is a registered alias of the DO_NOT_REDISCOVER
    // entry "Raw Provenance Expansion" in validContract()'s default fixture.
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-dnr.json"), JSON.stringify(validRequest({ requestId: "req-dnr", atomicMechanism: "verbatim fallback" })));

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(
      events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "req-dnr" && e.details.blockedBy === "NOT_DO_NOT_REDISCOVER"),
    ).toBe(true);
  });

  it("[10] a valid, unblocked request correctly reaches Campaign Supervisor intake (the onEvent hook)", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-clean.json"), JSON.stringify(validRequest({ requestId: "req-clean" })));

    const readyEvents: BridgeEvent[] = [];
    const watcher = makeWatcher({
      aamrDir,
      outboxDir,
      stateDir,
      onEvent: (e) => {
        if (e.eventType === "AAMR_RESEARCH_REQUEST_READY") readyEvents.push(e);
      },
    });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(readyEvents).toHaveLength(1);
    expect(readyEvents[0].messageId).toBe("req-clean");
  });

  it("[11] an active run causes a new request to queue (stay PENDING) rather than being interrupted or hard-rejected, and it is re-evaluated once the run ends", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-queued.json"), JSON.stringify(validRequest({ requestId: "req-queued" })));

    let activeRuns = 1; // an active run "in progress" for the first half of this test
    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({
      aamrDir,
      outboxDir,
      stateDir,
      onEvent: (e) => events.push(e),
      getActiveRunCount: async () => activeRuns,
      reconciliationIntervalMs: 100,
    });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(400);

    expect(
      events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "req-queued" && e.details.blockedBy === "NO_ACTIVE_CONFLICTING_RUN"),
    ).toBe(true);
    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-queued")).toBe(false);

    activeRuns = 0; // the active run reaches its terminal state
    await sleep(500); // next reconciliation pass re-evaluates the still-PENDING item automatically

    expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-queued")).toBe(true);
  });

  it("[12] multiple simultaneous requests are all detected independently and never spawn uncontrolled parallel runs", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    for (const id of ["req-a", "req-b", "req-c"]) {
      writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", `${id}.json`), JSON.stringify(validRequest({ requestId: id })));
    }

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    const readyIds = events.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY").map((e) => e.messageId);
    expect(new Set(readyIds)).toEqual(new Set(["req-a", "req-b", "req-c"]));
    // The watcher only ever emits typed events — it has no vocabulary for
    // "launch a run" at all (confirmed statically below), so three
    // simultaneously-ready requests cannot, even in principle, spawn three
    // parallel paid runs from inside this class.
    expect(events.some((e) => e.eventType === "RESEARCHOS_RUN_STARTED" || e.eventType === "RESEARCHOS_RUN_QUEUED")).toBe(false);
  });

  it("[13] a ResearchOS handoff publication in the outbox is correctly detected", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(outboxDir, "candidates"), { recursive: true });

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(200);

    const handoffPath = join(outboxDir, "candidates", "2026-08-24_test_candidate.md");
    writeFileSync(handoffPath, "---\nstatus: PENDING_AAMR_REVIEW\nresearchos_label: INTERESTING\n---\n# test candidate\n");
    await sleep(500);

    expect(events.some((e) => e.eventType === "RESEARCH_HANDOFF_PUBLISHED" && e.path === handoffPath)).toBe(true);
    expect(events.some((e) => e.eventType === "AAMR_RESULT_AVAILABLE" && e.path === handoffPath)).toBe(true);
  });

  it("[14] the watcher's own state/event files never trigger a bridge event — no self-triggering loop", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-"); // deliberately outside both watched dirs, mirroring data/research-bridge/ vs the two real Dokumenty folders
    mkdirSync(join(outboxDir, "candidates"), { recursive: true });
    writeFileSync(join(outboxDir, "README.md"), "# outbox readme, not a message");
    writeFileSync(join(outboxDir, "candidates", "_TEMPLATE_candidate.md"), "template, not a real message");

    const events: BridgeEvent[] = [];
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);

    expect(events.every((e) => e.path === null || !e.path.startsWith(stateDir))).toBe(true);
    expect(events).toHaveLength(0); // README + template are both correctly ignored, not treated as messages
  });

  it("[15] a watcher restart preserves cursor state — the same file is never reprocessed", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-1.json"), JSON.stringify(validRequest()));

    const events1: BridgeEvent[] = [];
    const watcher1 = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events1.push(e) });
    activeWatcher = watcher1;
    await watcher1.start();
    await sleep(500);
    expect(events1.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY")).toHaveLength(1);
    watcher1.stop();

    const events2: BridgeEvent[] = [];
    const watcher2 = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events2.push(e) });
    activeWatcher = watcher2;
    await watcher2.start(); // runs its own fresh startup reconciliation against the SAME persisted state
    await sleep(500);

    expect(events2.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY")).toHaveLength(0);
  });

  it("[16] static: the watcher's source contains zero model-calling capability — it cannot cause a single ModelCall row", () => {
    const src = readFileSync(join(__dirname, "..", "src", "lib", "campaign", "bridge-watcher.ts"), "utf-8");
    const modelMarkers = ["ModelProvider", "ModelRouter", "anthropic", "Anthropic", "deepseek", "DeepSeek", ".complete(", "generateText", "chat.completions", "harness"];
    const found = modelMarkers.filter((m) => src.includes(m));
    expect(found).toEqual([]);
  });

  it("[12b] static: the watcher's source contains zero run-launching capability — no path can ever spawn a run, controlled or not", () => {
    const src = readFileSync(join(__dirname, "..", "src", "lib", "campaign", "bridge-watcher.ts"), "utf-8");
    const launchMarkers = ["createRun(", "enqueueRun(", "runSession(", "queue.add(", "resumeRun(", "cancelRun(", "BullMQ", "bullConnection"];
    const found = launchMarkers.filter((m) => src.includes(m));
    expect(found).toEqual([]);
  });

  it("[17] the watcher never writes anything into the AAMR-owned read-only folder", async () => {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    mkdirSync(join(outboxDir, "candidates"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-1.json"), JSON.stringify(validRequest()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-bad.json"), "not json");

    const before = snapshotDir(aamrDir);
    const watcher = makeWatcher({ aamrDir, outboxDir, stateDir });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);
    writeFileSync(join(outboxDir, "candidates", "handoff.md"), "---\nstatus: PENDING_AAMR_REVIEW\n---\n");
    await sleep(500);
    const after = snapshotDir(aamrDir);

    expect(after).toEqual(before); // identical file list and mtimes — the read-only folder was never touched
  });

  describe("embedded research requests (AAMR's real shape — confirmed 2026-08-25)", () => {
    it("an OPEN request embedded in the contract's own researchRequests array reaches READY without any standalone file", async () => {
      const aamrDir = freshDir("bridge-aamr-");
      const outboxDir = freshDir("bridge-outbox-");
      const stateDir = freshDir("bridge-state-");
      writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract({ researchRequests: [embeddedRequest({ id: "arr-1" })] })));

      const events: BridgeEvent[] = [];
      const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
      activeWatcher = watcher;
      await watcher.start();
      await sleep(500);

      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_NEW" && e.messageId === "arr-1" && e.details.embeddedInContract === true)).toBe(true);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "arr-1")).toBe(true);
    });

    it("a CLOSED embedded request produces no gate events and is never retried", async () => {
      const aamrDir = freshDir("bridge-aamr-");
      const outboxDir = freshDir("bridge-outbox-");
      const stateDir = freshDir("bridge-state-");
      writeFileSync(
        join(aamrDir, "researchos_contract_v1.json"),
        JSON.stringify(validContract({ researchRequests: [embeddedRequest({ id: "arr-closed", status: "CLOSED" })] })),
      );

      const events: BridgeEvent[] = [];
      const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e), reconciliationIntervalMs: 80 });
      activeWatcher = watcher;
      await watcher.start();
      await sleep(500);

      expect(events.some((e) => e.messageId === "arr-closed")).toBe(false);
    });

    it("an embedded request blocked on an active run is re-gated on the next reconciliation without the contract file itself changing", async () => {
      const aamrDir = freshDir("bridge-aamr-");
      const outboxDir = freshDir("bridge-outbox-");
      const stateDir = freshDir("bridge-state-");
      writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract({ researchRequests: [embeddedRequest({ id: "arr-queued" })] })));

      let activeRuns = 1;
      const events: BridgeEvent[] = [];
      const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e), getActiveRunCount: async () => activeRuns, reconciliationIntervalMs: 90 });
      activeWatcher = watcher;
      await watcher.start();
      await sleep(400);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_BLOCKED" && e.messageId === "arr-queued")).toBe(true);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "arr-queued")).toBe(false);

      activeRuns = 0; // the contract file on disk never changes — only the injected run count does
      await sleep(500);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "arr-queued")).toBe(true);
    });

    it("an embedded request's idempotency survives a watcher restart", async () => {
      const aamrDir = freshDir("bridge-aamr-");
      const outboxDir = freshDir("bridge-outbox-");
      const stateDir = freshDir("bridge-state-");
      writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract({ researchRequests: [embeddedRequest({ id: "arr-restart" })] })));

      const events1: BridgeEvent[] = [];
      const watcher1 = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events1.push(e) });
      activeWatcher = watcher1;
      await watcher1.start();
      await sleep(500);
      expect(events1.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "arr-restart")).toHaveLength(1);
      watcher1.stop();

      const events2: BridgeEvent[] = [];
      const watcher2 = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events2.push(e) });
      activeWatcher = watcher2;
      await watcher2.start();
      await sleep(500);
      expect(events2.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "arr-restart")).toHaveLength(0);
    });
  });

  describe("smoke test (full lifecycle, §23 — temp fixtures only, never the real production outbox)", () => {
    it("write -> detect -> validate -> emit -> cursor-advance, then restart -> never reprocessed", async () => {
      const aamrDir = freshDir("smoke-aamr-");
      const outboxDir = freshDir("smoke-outbox-");
      const stateDir = freshDir("smoke-state-");
      mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
      mkdirSync(join(outboxDir, "candidates"), { recursive: true });

      writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
      writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-smoke.json"), JSON.stringify(validRequest({ requestId: "req-smoke" })));

      const events: BridgeEvent[] = [];
      const watcher = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events.push(e) });
      activeWatcher = watcher;
      await watcher.start();
      await sleep(500);

      expect(events.some((e) => e.eventType === "AAMR_CONTRACT_UPDATED")).toBe(true);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_NEW" && e.messageId === "req-smoke")).toBe(true);
      expect(events.some((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY" && e.messageId === "req-smoke")).toBe(true);

      writeFileSync(join(outboxDir, "candidates", "2026-08-24_smoke_candidate.md"), "---\nstatus: PENDING_AAMR_REVIEW\n---\n# smoke candidate\n");
      await sleep(500);
      expect(events.some((e) => e.eventType === "RESEARCH_HANDOFF_PUBLISHED")).toBe(true);
      expect(events.some((e) => e.eventType === "AAMR_RESULT_AVAILABLE")).toBe(true);

      const readyCountBeforeRestart = events.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY").length;
      expect(readyCountBeforeRestart).toBe(1);
      watcher.stop();

      const events2: BridgeEvent[] = [];
      const watcher2 = makeWatcher({ aamrDir, outboxDir, stateDir, onEvent: (e) => events2.push(e) });
      activeWatcher = watcher2;
      await watcher2.start();
      await sleep(500);

      expect(events2.filter((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY")).toHaveLength(0);
      expect(events2.filter((e) => e.eventType === "RESEARCH_HANDOFF_PUBLISHED")).toHaveLength(0);
    });
  });
});

/**
 * Found 2026-08-30. A gate that could not be evaluated was recorded as
 * `passed: true`, with the honesty confined to the prose `reason`, and
 * evaluateIntakeGates then returned `ready: true`. Both gates that need
 * fields AAMR's real published requests do not carry — atomicMechanism and
 * requiredCapabilities — took that branch, so the request shape ResearchOS
 * actually receives could be declared ready with the DO_NOT_REDISCOVER check
 * never run: a full paid run launchable against a mechanism already sitting in
 * the do-not-repeat ledger, above an audit trail saying every gate passed.
 */
describe("an unevaluated intake gate is not a passed gate", () => {
  const contract: AamrContract = {
    schemaVersion: "1",
    generatedAt: new Date().toISOString(),
    testabilityEnvelope: { entries: [{ capability: "retrieval", status: "CAN_TEST_NOW", reason: "tested category" }] },
    openTestableGaps: [],
    doNotRediscover: [{ mechanismId: "H", canonicalName: "Raw Provenance Expansion", aliases: ["verbatim fallback"], status: "DROP" }],
    researchRequests: [],
  };

  const gateInput = (overrides: Partial<IntakeGateInput["request"]> = {}): IntakeGateInput => ({
    request: { requestId: "req-1", status: "OPEN", description: "d", ...overrides },
    contract,
    contractStatus: "OK",
    alreadyProcessedThisVersion: false,
    mutatedAfterPublication: false,
    activeRunCount: 0,
    todaySpendUsd: 0,
    budgetCapUsd: 2,
  });

  it("records UNCHECKED (not PASS) for the DO_NOT_REDISCOVER gate when the request carries no atomicMechanism", () => {
    const result = evaluateIntakeGates(gateInput());

    const dnr = result.gates.find((g) => g.gate === "NOT_DO_NOT_REDISCOVER")!;
    expect(dnr.status).toBe("UNCHECKED");
    expect(result.uncheckedGates).toContain("NOT_DO_NOT_REDISCOVER");
    expect(result.uncheckedGates).toContain("TESTABILITY_COMPATIBLE");
  });

  it("downgrades the whole result to READY_NEEDS_REVIEW, and ready stays false", () => {
    const result = evaluateIntakeGates(gateInput());

    expect(result.readiness).toBe("READY_NEEDS_REVIEW");
    expect(result.ready).toBe(false); // this was true, with nothing in the audit trail saying why it should not be
    expect(result.blockedBy).toBeNull(); // nothing FAILED — this is not a block, it is an unfinished check
  });

  it("reaches plain READY only when every gate was actually evaluated", () => {
    const result = evaluateIntakeGates(
      gateInput({ atomicMechanism: "something entirely unrelated", requiredCapabilities: ["retrieval"] }),
    );

    expect(result.readiness).toBe("READY");
    expect(result.ready).toBe(true);
    expect(result.uncheckedGates).toEqual([]);
    expect(result.gates.every((g) => g.status === "PASS")).toBe(true);
  });

  it("a real DO_NOT_REDISCOVER match still FAILS — the third state does not soften a genuine block", () => {
    const result = evaluateIntakeGates(gateInput({ atomicMechanism: "verbatim fallback", requiredCapabilities: ["retrieval"] }));

    expect(result.readiness).toBe("BLOCKED");
    expect(result.blockedBy).toBe("NOT_DO_NOT_REDISCOVER");
    expect(result.gates.find((g) => g.gate === "NOT_DO_NOT_REDISCOVER")!.status).toBe("FAIL");
  });
});

describe("the watcher tells the Campaign Supervisor which kind of ready it is", () => {
  let dirs: string[] = [];
  let activeWatcher: ResearchBridgeWatcher | null = null;

  afterEach(() => {
    activeWatcher?.stop();
    activeWatcher = null;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs = [];
  });

  function freshDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  async function readyEventFor(request: Record<string, unknown>): Promise<BridgeEvent | undefined> {
    const aamrDir = freshDir("bridge-aamr-");
    const outboxDir = freshDir("bridge-outbox-");
    const stateDir = freshDir("bridge-state-");
    mkdirSync(join(aamrDir, "RESEARCH_REQUESTS"), { recursive: true });
    writeFileSync(join(aamrDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    writeFileSync(join(aamrDir, "RESEARCH_REQUESTS", "req-x.json"), JSON.stringify(request));

    const events: BridgeEvent[] = [];
    const watcher = new ResearchBridgeWatcher({
      aamrToResearchOsPath: aamrDir,
      researchOsToAamrPath: outboxDir,
      statePath: join(stateDir, "state.json"),
      eventsPath: join(stateDir, "events.jsonl"),
      reconciliationIntervalMs: 100,
      stabilityDebounceMs: 30,
      budgetCapUsd: 2,
      getActiveRunCount: async () => 0,
      getTodaySpendUsd: async () => 0,
      onEvent: (e) => events.push(e),
    });
    activeWatcher = watcher;
    await watcher.start();
    await sleep(500);
    return events.find((e) => e.eventType === "AAMR_RESEARCH_REQUEST_READY");
  }

  it("emits status READY_NEEDS_REVIEW, and names the gates it could not run", async () => {
    const ready = await readyEventFor(validRequest({ requestId: "req-x" }));

    expect(ready).toBeDefined();
    expect(ready!.status).toBe("READY_NEEDS_REVIEW");
    expect(ready!.details.uncheckedGates).toContain("NOT_DO_NOT_REDISCOVER");
  });

  it("emits status READY when the request carries enough to run every gate", async () => {
    const ready = await readyEventFor(
      validRequest({ requestId: "req-x", atomicMechanism: "an unrelated mechanism", requiredCapabilities: ["retrieval"] }),
    );

    expect(ready!.status).toBe("READY");
    expect(ready!.details.uncheckedGates).toEqual([]);
  });
});

describe("production bridge paths (read-only validation, §24)", () => {
  it("bridge paths come from configuration, and checking them touches nothing", () => {
    // [2026-08-26] These were absolute developer-machine paths, and this test
    // pinned them. That made the project unrunnable for anyone else and made
    // the check silently machine-dependent. They now come from
    // RESEARCH_BRIDGE_INBOX / RESEARCH_BRIDGE_OUTBOX, and are empty when the
    // bridge is not configured — the standalone case.
    const configured = AAMR_TO_RESEARCHOS_BRIDGE_PATH !== "" || RESEARCHOS_TO_AAMR_BRIDGE_PATH !== "";

    // Whether configured or not, presence must be *checkable* without throwing.
    expect(typeof existsSync(AAMR_TO_RESEARCHOS_BRIDGE_PATH || ".")).toBe("boolean");
    expect(typeof existsSync(RESEARCHOS_TO_AAMR_BRIDGE_PATH || ".")).toBe("boolean");

    if (!configured) return; // nothing further to assert on a standalone install

    const before = snapshotDir(RESEARCHOS_TO_AAMR_BRIDGE_PATH);
    existsSync(AAMR_TO_RESEARCHOS_BRIDGE_PATH);
    existsSync(RESEARCHOS_TO_AAMR_BRIDGE_PATH);
    const after = snapshotDir(RESEARCHOS_TO_AAMR_BRIDGE_PATH);
    expect(after).toEqual(before); // confirms this check never modifies any real, immutable handoff file
  });
});
