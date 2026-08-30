/**
 * ResearchBridgeWatcher (2026-08-24) — a $0 filesystem daemon that observes
 * both bridge folders and turns raw file changes into typed BridgeEvents.
 * It NEVER calls a model and NEVER decides to spend money: it only detects,
 * validates, deduplicates, and — for AAMR research requests — runs the
 * deterministic intake gates from bridge-intake.ts, emitting
 * AAMR_RESEARCH_REQUEST_READY for the Campaign Supervisor to act on with
 * its own separate budget/duplicate/priority logic. See
 * docs/RESEARCH_BRIDGE_WATCHER.md for the full architecture writeup.
 *
 * Two-layer detection: live fs.watch (fast, but can miss events under load
 * or silently degrade on some filesystems) plus periodic reconciliation
 * (slower, exhaustive, the actual source of truth). Every fs.watch callback
 * only schedules a stability-gated re-check of the affected path;
 * reconciliation is a full directory diff against persisted state and
 * always runs first on startup, so a watcher that was offline while files
 * changed catches up correctly instead of trusting its last-known state.
 *
 * No event loop: data/research-bridge/ (state + event log) lives entirely
 * outside both watched directories, so nothing this class writes can ever
 * itself be observed by fs.watch on those two directories. The one
 * exception is the RESEARCHOS_TO_AAMR direction, where ResearchOS's own
 * handoff writer (a separate, write-only module — see
 * aamr-contract-reader.ts's own header comment) writes real files into
 * that folder. Those ARE meant to be detected (RESEARCH_HANDOFF_PUBLISHED /
 * AAMR_RESULT_AVAILABLE), and detecting them is a terminal action — an
 * event is appended, nothing is written back into either watched folder —
 * so it cannot recurse.
 */
import { existsSync, readFileSync, readdirSync, statSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AAMR_TO_RESEARCHOS_BRIDGE_PATH, RESEARCHOS_TO_AAMR_BRIDGE_PATH, loadAamrContract } from "./aamr-contract-reader";
import { classifyAamrDocument, diffAamrContract, evaluateIntakeGates, parseResearchRequestFile } from "./bridge-intake";
import { emptyBridgeState, getBridgeItem, loadBridgeStateWithSource, saveBridgeState, upsertBridgeItem } from "./bridge-state";
import { appendBridgeEvent } from "./bridge-events";
import type { AamrContract, BridgeDirection, BridgeEvent, BridgeItemState, BridgeItemStatus, BridgeState, IntakeGateName, ResearchRequest } from "./types";

const OUTBOX_MESSAGE_DIRS = ["candidates", "notes", "questions"];

export interface ResearchBridgeWatcherOptions {
  aamrToResearchOsPath?: string;
  researchOsToAamrPath?: string;
  statePath: string;
  eventsPath: string;
  reconciliationIntervalMs?: number;
  stabilityDebounceMs?: number;
  budgetCapUsd: number;
  /** DB-backed — injected so this class has zero direct DB/Prisma dependency of its own. Must count queued/running/paused runs. */
  getActiveRunCount: () => Promise<number>;
  /** DB-backed — injected. Today's total ResearchOS model spend, for the BUDGET_AVAILABLE gate. */
  getTodaySpendUsd: () => Promise<number>;
  /** Campaign Supervisor's hook — called synchronously after every event is durably appended. Never awaited; a slow/throwing handler must not stall the watcher. */
  onEvent?: (event: BridgeEvent) => void;
  log?: (line: string) => void;
}

/** Maps a failed intake gate to the BridgeItemStatus recorded for that item — see the per-status retry-eligibility notes on TERMINAL_STATUSES below. */
const GATE_TO_STATUS: Record<IntakeGateName, BridgeItemStatus> = {
  SCHEMA_VALID: "INVALID_SCHEMA",
  CONTRACT_CURRENT: "CONTRACT_STALE",
  NOT_ALREADY_PROCESSED: "DUPLICATE",
  NOT_DUPLICATE_ID: "CONFLICT",
  GAP_EXISTS_OR_STANDALONE: "INVALID_SCHEMA",
  DEPENDENCY_READY: "DEPENDENCY_BLOCKED",
  TESTABILITY_COMPATIBLE: "PRECONDITION_UNAVAILABLE",
  NOT_DO_NOT_REDISCOVER: "PRECONDITION_UNAVAILABLE",
  BUDGET_AVAILABLE: "TEMPORARILY_UNAVAILABLE",
  NO_ACTIVE_CONFLICTING_RUN: "PENDING",
};

/**
 * Statuses that will never be re-evaluated on a later pass for the *same*
 * (path, contentHash) — a changed hash always starts over as a new item
 * regardless of this list. Everything NOT in this list (PENDING,
 * DEPENDENCY_BLOCKED, CONTRACT_STALE, TEMPORARILY_UNAVAILABLE,
 * PROCESSING_FAILED) is retried on every reconciliation pass, because the
 * condition that blocked it (an active run, a stale contract, an
 * unresolved dependency, a transient read failure) can resolve on its own
 * without the file itself ever changing — this is what implements
 * "PENDING_AFTER_ACTIVE_RUN" from the spec without needing a dedicated
 * status: NO_ACTIVE_CONFLICTING_RUN failures just map to PENDING and get
 * re-gated automatically next reconciliation.
 */
const TERMINAL_STATUSES: BridgeItemStatus[] = ["PROCESSED", "INVALID_SCHEMA", "DUPLICATE", "CONFLICT", "PRECONDITION_UNAVAILABLE"];

export class ResearchBridgeWatcher {
  private readonly aamrToResearchOsPath: string;
  private readonly researchOsToAamrPath: string;
  private readonly statePath: string;
  private readonly eventsPath: string;
  private readonly reconciliationIntervalMs: number;
  private readonly stabilityDebounceMs: number;
  private readonly budgetCapUsd: number;
  private readonly getActiveRunCount: () => Promise<number>;
  private readonly getTodaySpendUsd: () => Promise<number>;
  private readonly onEvent?: (event: BridgeEvent) => void;
  private readonly log: (line: string) => void;

  private state: BridgeState = emptyBridgeState();
  private fsWatchers: FSWatcher[] = [];
  private reconciliationTimer: ReturnType<typeof setInterval> | null = null;
  private stabilityTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private started = false;
  private reconciling = false;

  constructor(opts: ResearchBridgeWatcherOptions) {
    this.aamrToResearchOsPath = opts.aamrToResearchOsPath ?? AAMR_TO_RESEARCHOS_BRIDGE_PATH;
    this.researchOsToAamrPath = opts.researchOsToAamrPath ?? RESEARCHOS_TO_AAMR_BRIDGE_PATH;
    this.statePath = opts.statePath;
    this.eventsPath = opts.eventsPath;
    this.reconciliationIntervalMs = opts.reconciliationIntervalMs ?? 45_000;
    this.stabilityDebounceMs = opts.stabilityDebounceMs ?? 1500;
    this.budgetCapUsd = opts.budgetCapUsd;
    this.getActiveRunCount = opts.getActiveRunCount;
    this.getTodaySpendUsd = opts.getTodaySpendUsd;
    this.onEvent = opts.onEvent;
    this.log = opts.log ?? (() => {});
  }

  getState(): BridgeState {
    return this.state;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const loaded = loadBridgeStateWithSource(this.statePath);
    this.state = loaded.state;
    if (loaded.source === "UNREADABLE" || loaded.source === "SCHEMA_MISMATCH") {
      // Not a first-ever start. A durable cursor existed and was lost. This
      // used to print "first-ever start — no prior state", which is a claim
      // about history derived from an inability to read history.
      this.log(
        `[bridge-watcher] WARNING: state file at ${this.statePath} exists but is ${loaded.source} (${loaded.error ?? "no detail"}) — ` +
          `starting from an empty cursor. Startup reconciliation re-derives items still on disk; anything already consumed or moved is NOT recoverable from here.`,
      );
    } else {
      this.log(
        loaded.source === "NO_PRIOR_STATE"
          ? `[bridge-watcher] first-ever start — no prior state at ${this.statePath}`
          : `[bridge-watcher] resuming — previous session started ${this.state.watcherStartedAt}, ${Object.keys(this.state.items).length} known item(s)`,
      );
    }
    this.state = { ...this.state, watcherStartedAt: new Date().toISOString() };

    this.log(`[bridge-watcher] watched paths:\n  AAMR -> ResearchOS: ${this.aamrToResearchOsPath}\n  ResearchOS -> AAMR: ${this.researchOsToAamrPath}`);
    this.log(`[bridge-watcher] startup reconciliation (mandatory — never trusts prior state alone, per the "no fresh-start assumption" requirement)`);
    await this.reconcile();

    for (const [dir, direction] of this.watchedDirs()) {
      if (!existsSync(dir)) {
        this.log(`[bridge-watcher] WARNING: watched path does not exist yet — will pick it up on reconciliation once created: ${dir}`);
        continue;
      }
      try {
        const watcher = watch(dir, { recursive: true }, (_eventType, filename) => {
          if (!filename) {
            // Some platforms/filesystems omit the filename on certain event
            // types — fall back to a full reconcile rather than guessing
            // which file changed.
            void this.reconcile();
            return;
          }
          this.scheduleStabilityCheck(join(dir, filename.toString()), direction);
        });
        this.fsWatchers.push(watcher);
        this.log(`[bridge-watcher] live fs.watch attached: ${dir}`);
      } catch (err) {
        this.log(
          `[bridge-watcher] fs.watch failed for ${dir} (${err instanceof Error ? err.message : String(err)}) — relying on periodic reconciliation only for this path`,
        );
      }
    }

    this.reconciliationTimer = setInterval(() => {
      void this.reconcile();
    }, this.reconciliationIntervalMs);

    this.log(`[bridge-watcher] started — reconciliation every ${this.reconciliationIntervalMs}ms, stability debounce ${this.stabilityDebounceMs}ms`);
  }

  stop(): void {
    if (!this.started) return;
    for (const w of this.fsWatchers) w.close();
    this.fsWatchers = [];
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    this.reconciliationTimer = null;
    for (const t of this.stabilityTimers.values()) clearTimeout(t);
    this.stabilityTimers.clear();
    saveBridgeState(this.statePath, this.state);
    this.started = false;
    this.log("[bridge-watcher] stopped, state flushed");
  }

  private watchedDirs(): [string, BridgeDirection][] {
    return [
      [this.aamrToResearchOsPath, "AAMR_TO_RESEARCHOS"],
      [this.researchOsToAamrPath, "RESEARCHOS_TO_AAMR"],
    ];
  }

  private scheduleStabilityCheck(fullPath: string, direction: BridgeDirection): void {
    const existing = this.stabilityTimers.get(fullPath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.stabilityTimers.delete(fullPath);
      void this.checkStabilityAndProcess(fullPath, direction);
    }, this.stabilityDebounceMs);
    this.stabilityTimers.set(fullPath, timer);
  }

  /** §7: require size+mtime to be stable across a debounce window before processing — a writer that's mid-write must never be read half-finished. */
  private async checkStabilityAndProcess(fullPath: string, direction: BridgeDirection): Promise<void> {
    if (this.shouldIgnoreFile(fullPath, direction)) return;
    let before: { size: number; mtimeMs: number };
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) return;
      before = { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      // Vanished/renamed before we got to it (e.g. a temp-file+rename
      // writer). Not an error — reconciliation will pick up whatever the
      // final on-disk state turns out to be.
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, this.stabilityDebounceMs));

    let after: { size: number; mtimeMs: number };
    try {
      const st = statSync(fullPath);
      after = { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return;
    }
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      this.scheduleStabilityCheck(fullPath, direction); // still changing — restart the debounce window
      return;
    }
    await this.processFile(fullPath, direction);
    this.persistState();
  }

  /** Full scan of both directories, diffed against persisted state. This — not any single fs.watch callback — is the source of truth; startup always runs this before anything else (§4). */
  private async reconcile(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      for (const [dir, direction] of this.watchedDirs()) {
        if (!existsSync(dir)) continue;
        for (const fullPath of this.scanDirectory(dir)) {
          if (this.shouldIgnoreFile(fullPath, direction)) continue;
          try {
            const known = getBridgeItem(this.state, fullPath);
            const hash = this.hashFile(fullPath);
            if (known && known.contentHash === hash && TERMINAL_STATUSES.includes(known.status)) {
              continue; // unchanged and already fully resolved — cheap skip, avoids even scheduling a stability timer
            }
            // New file, changed content, or a still-retry-eligible status
            // (dependency/contract/budget/active-run may have changed since
            // last time) — always goes through the stability gate rather
            // than processing straight from reconciliation, in case a
            // writer is mid-write during this scan.
            this.scheduleStabilityCheck(fullPath, direction);
          } catch (err) {
            this.emit({
              direction,
              eventType: "BRIDGE_ERROR",
              messageId: null,
              path: fullPath,
              contentHash: null,
              status: "PROCESSING_FAILED",
              details: { error: err instanceof Error ? err.message : String(err), phase: "reconcile" },
            });
          }
        }
      }
      // Independent of whether the contract file itself changed this tick —
      // see processEmbeddedResearchRequests()'s own doc comment for why this
      // can't just live inside the CONTRACT_SNAPSHOT file-processing branch.
      await this.processEmbeddedResearchRequests();

      this.state = { ...this.state, lastScanAt: new Date().toISOString() };
      this.persistState();
    } finally {
      this.reconciling = false;
    }
  }

  private scanDirectory(dir: string, out: string[] = []): string[] {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return out;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue; // vanished between readdir and stat — a race with another writer, skip for this pass
      }
      if (st.isDirectory()) {
        this.scanDirectory(full, out);
      } else if (st.isFile()) {
        out.push(full);
      }
    }
    return out;
  }

  /** §18 loop prevention (folder-scoped part — see the class doc comment for the full argument): hidden files, README, and ResearchOS's own templates are never treated as messages. */
  private shouldIgnoreFile(fullPath: string, direction: BridgeDirection): boolean {
    const name = fullPath.split(/[\\/]/).pop() ?? "";
    if (name.startsWith(".")) return true;
    if (name === "README.md") return true;
    if (direction === "RESEARCHOS_TO_AAMR" && name.startsWith("_TEMPLATE_")) return true;
    return false;
  }

  private hashFile(fullPath: string): string {
    return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
  }

  private async processFile(fullPath: string, direction: BridgeDirection): Promise<void> {
    let content: Buffer;
    let hash: string;
    try {
      content = readFileSync(fullPath);
      hash = createHash("sha256").update(content).digest("hex");
    } catch {
      return; // vanished between the stability check and now — moot, not an error
    }

    const prior = getBridgeItem(this.state, fullPath);

    // Universal idempotency guard (§8), independent of which path triggered
    // processFile (reconcile's own pre-filter above is an optimization, not
    // the only guarantee — a live fs.watch event, e.g. a metadata-only
    // touch, can reach this function directly without going through
    // reconcile's short-circuit first).
    if (prior && prior.contentHash === hash && TERMINAL_STATUSES.includes(prior.status)) {
      return;
    }

    const alreadyProcessedThisVersion = prior?.status === "PROCESSED" && prior.contentHash === hash;
    const nowIso = new Date().toISOString();
    const base: BridgeItemState = prior
      ? { ...prior, lastSeenAt: nowIso, contentHash: hash }
      : {
          path: fullPath,
          direction,
          contentHash: hash,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          processedAt: null,
          status: "PENDING",
          messageId: null,
          sourceId: null,
          contractVersion: null,
          attemptCount: 0,
          error: null,
        };

    try {
      if (direction === "AAMR_TO_RESEARCHOS") {
        await this.processAamrToResearchOs(fullPath, content.toString("utf-8"), hash, base, alreadyProcessedThisVersion);
      } else {
        this.processResearchOsToAamr(fullPath, hash, base);
      }
    } catch (err) {
      const failed: BridgeItemState = {
        ...base,
        status: "PROCESSING_FAILED",
        attemptCount: base.attemptCount + 1,
        error: err instanceof Error ? err.message : String(err),
      };
      this.setItem(failed);
      this.emit({
        direction,
        eventType: "BRIDGE_ERROR",
        messageId: failed.messageId,
        path: fullPath,
        contentHash: hash,
        status: "PROCESSING_FAILED",
        details: { error: failed.error },
      });
    }
  }

  private async processAamrToResearchOs(
    fullPath: string,
    text: string,
    hash: string,
    base: BridgeItemState,
    alreadyProcessedThisVersion: boolean,
  ): Promise<void> {
    const kind = classifyAamrDocument(fullPath);

    if (kind === "CONTRACT_SNAPSHOT") {
      const loaded = loadAamrContract(this.aamrToResearchOsPath);
      if (loaded.status === "INVALID") {
        this.setItem({ ...base, status: "INVALID_SCHEMA", error: loaded.reason, processedAt: new Date().toISOString() });
        this.emit({
          direction: "AAMR_TO_RESEARCHOS",
          eventType: "BRIDGE_ERROR",
          messageId: null,
          path: fullPath,
          contentHash: hash,
          status: "INVALID_SCHEMA",
          details: { reason: loaded.reason },
        });
        return;
      }
      if (loaded.status === "NOT_READY") return; // the file exists (we're here because we read it) but a race made it vanish — fail safe, reconciliation will retry

      const previous = this.state.lastKnownContract;
      const diff = previous ? diffAamrContract(previous, loaded.contract) : null;
      this.state = { ...this.state, lastKnownContract: loaded.contract };
      this.setItem({ ...base, status: "PROCESSED", processedAt: new Date().toISOString(), contractVersion: loaded.contract.generatedAt });
      this.emit({
        direction: "AAMR_TO_RESEARCHOS",
        eventType: "AAMR_CONTRACT_UPDATED",
        messageId: null,
        path: fullPath,
        contentHash: hash,
        status: loaded.status,
        // Never auto-launches anything — see diffAamrContract's own doc
        // comment in bridge-intake.ts. The Campaign Supervisor decides what,
        // if anything, to do with this on its own next planning cycle (§10).
        details: {
          generatedAt: loaded.contract.generatedAt,
          aamrCommit: loaded.contract.aamrCommit,
          isInitialLoad: previous === null,
          diff,
        },
      });
      return;
    }

    if (kind === "RESEARCH_REQUEST") {
      const parsed = parseResearchRequestFile(text);
      if (!parsed.ok) {
        this.setItem({ ...base, status: "INVALID_SCHEMA", error: parsed.reason, processedAt: new Date().toISOString() });
        this.emit({
          direction: "AAMR_TO_RESEARCHOS",
          eventType: "BRIDGE_ERROR",
          messageId: null,
          path: fullPath,
          contentHash: hash,
          status: "INVALID_SCHEMA",
          details: { reason: parsed.reason },
        });
        return;
      }
      const request = parsed.request;

      if (request.status !== "OPEN") {
        // Mirrors processEmbeddedResearchRequests()'s own CLOSED handling
        // (2026-08-25 audit finding: this standalone-file path had no
        // status check at all, unlike the embedded path — a CLOSED request
        // could otherwise still reach the gates and, in principle, READY).
        // Nothing to gate or act on; mark terminal so it's never retried.
        this.setItem({ ...base, status: "PROCESSED", processedAt: new Date().toISOString(), messageId: request.requestId });
        return;
      }

      this.emit({
        direction: "AAMR_TO_RESEARCHOS",
        eventType: "AAMR_RESEARCH_REQUEST_NEW",
        messageId: request.requestId,
        path: fullPath,
        contentHash: hash,
        status: request.status,
        details: { gapId: request.gapId },
      });

      const contractResult = loadAamrContract(this.aamrToResearchOsPath);
      if (contractResult.status !== "OK" && contractResult.status !== "STALE") {
        this.setItem({
          ...base,
          status: "CONTRACT_STALE",
          messageId: request.requestId,
          error: `contract ${contractResult.status} at intake time`,
        });
        this.emit({
          direction: "AAMR_TO_RESEARCHOS",
          eventType: "AAMR_RESEARCH_REQUEST_BLOCKED",
          messageId: request.requestId,
          path: fullPath,
          contentHash: hash,
          status: "CONTRACT_STALE",
          details: { blockedBy: "CONTRACT_CURRENT", contractStatus: contractResult.status },
        });
        return;
      }

      await this.gateAndEmitRequest({
        request,
        path: fullPath,
        hash,
        base,
        contract: contractResult.contract,
        contractStatus: contractResult.status,
        alreadyProcessedThisVersion,
      });
      return;
    }

    // TESTABILITY_ENVELOPE / OPEN_TESTABLE_GAPS / DO_NOT_REDISCOVER / UNKNOWN —
    // presence/version tracked for the archaeology report and for a human/
    // Supervisor to consult, but nothing to gate: the JSON contract is the
    // machine-readable source of truth for this same information; these
    // Markdown copies are for human readers only (see aamr-contract-reader.ts).
    this.setItem({ ...base, status: "PROCESSED", processedAt: new Date().toISOString() });
  }

  /**
   * Runs the 10 intake gates for one request and emits READY/BLOCKED —
   * shared by both places a request can be found: a standalone JSON file
   * under RESEARCH_REQUESTS/ (processAamrToResearchOs above), and an entry
   * embedded directly in the contract's own researchRequests array
   * (processEmbeddedResearchRequests below — this is how AAMR's real
   * published contract carries requests, confirmed 2026-08-25; standalone
   * files stay supported in case AAMR ever also publishes one directly).
   */
  private async gateAndEmitRequest(opts: {
    request: ResearchRequest;
    path: string;
    hash: string;
    base: BridgeItemState;
    contract: AamrContract;
    contractStatus: "OK" | "STALE";
    alreadyProcessedThisVersion: boolean;
  }): Promise<void> {
    const { request, path, hash, base, contract, contractStatus, alreadyProcessedThisVersion } = opts;
    const result = evaluateIntakeGates({
      request,
      contract,
      contractStatus,
      alreadyProcessedThisVersion,
      mutatedAfterPublication: this.hasMutatedSincePublication(request.requestId, hash),
      activeRunCount: await this.getActiveRunCount(),
      todaySpendUsd: await this.getTodaySpendUsd(),
      budgetCapUsd: this.budgetCapUsd,
    });

    if (result.readiness !== "BLOCKED") {
      this.setItem({
        ...base,
        status: "PROCESSED",
        processedAt: new Date().toISOString(),
        messageId: request.requestId,
        contractVersion: contract.generatedAt,
        error: null,
      });
      // The event carries the readiness verdict verbatim: "READY" means all
      // ten gates were evaluated and passed, "READY_NEEDS_REVIEW" means
      // nothing failed but at least one gate could not be evaluated at all
      // (see IntakeGateStatus). The Campaign Supervisor is the thing that
      // decides to spend money, so it is the thing that must be able to tell
      // those two apart — previously it could not, because an unevaluable
      // gate was reported as passed.
      this.emit({
        direction: "AAMR_TO_RESEARCHOS",
        eventType: "AAMR_RESEARCH_REQUEST_READY",
        messageId: request.requestId,
        path,
        contentHash: hash,
        status: result.readiness,
        details: { gates: result.gates, uncheckedGates: result.uncheckedGates },
      });
    } else {
      const status = GATE_TO_STATUS[result.blockedBy!];
      this.setItem({
        ...base,
        status,
        messageId: request.requestId,
        contractVersion: contract.generatedAt,
        error: result.gates.find((g) => g.gate === result.blockedBy)?.reason ?? null,
      });
      this.emit({
        direction: "AAMR_TO_RESEARCHOS",
        eventType: "AAMR_RESEARCH_REQUEST_BLOCKED",
        messageId: request.requestId,
        path,
        contentHash: hash,
        status,
        details: { blockedBy: result.blockedBy, gates: result.gates },
      });
    }
  }

  /**
   * Gates every OPEN request embedded in the current contract's
   * researchRequests array, independently of whether the contract *file*
   * itself changed this tick. This runs every reconciliation pass (not
   * just when the contract snapshot is freshly (re)processed) because an
   * individual request's own retry-eligible status — e.g. blocked on
   * NO_ACTIVE_CONFLICTING_RUN — can resolve on its own even when the
   * contract file's hash never changes again; the contract file itself
   * becomes PROCESSED (terminal) the moment it's first read successfully,
   * so re-entering via processAamrToResearchOs's CONTRACT_SNAPSHOT branch
   * would never happen again otherwise.
   *
   * Uses a synthetic, non-filesystem path as the state key
   * (`<folder>#contract#request:<id>`) — BridgeItemState.path is just a
   * stable string key, not required to be a real path — hashed from the
   * request's own normalized JSON, so an unrelated change elsewhere in the
   * contract never spuriously invalidates a request that didn't itself
   * change, and a genuine change to this request's own fields does.
   */
  private async processEmbeddedResearchRequests(): Promise<void> {
    const loaded = loadAamrContract(this.aamrToResearchOsPath);
    if (loaded.status !== "OK" && loaded.status !== "STALE") return; // nothing gateable right now — NOT_READY/INVALID handled by the file-level BRIDGE_ERROR path instead

    for (const request of loaded.contract.researchRequests) {
      const syntheticPath = `${this.aamrToResearchOsPath}#contract#request:${request.requestId}`;
      const requestHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      const prior = getBridgeItem(this.state, syntheticPath);

      if (prior && prior.contentHash === requestHash && TERMINAL_STATUSES.includes(prior.status)) {
        continue; // same universal idempotency guard as processFile()'s top-of-function check
      }

      const nowIso = new Date().toISOString();
      const base: BridgeItemState = prior
        ? { ...prior, lastSeenAt: nowIso, contentHash: requestHash }
        : {
            path: syntheticPath,
            direction: "AAMR_TO_RESEARCHOS",
            contentHash: requestHash,
            firstSeenAt: nowIso,
            lastSeenAt: nowIso,
            processedAt: null,
            status: "PENDING",
            messageId: request.requestId,
            sourceId: null,
            contractVersion: null,
            attemptCount: 0,
            error: null,
          };

      if (request.status !== "OPEN") {
        // Closed request — nothing to gate or act on; mark terminal so it's
        // never retried. No event: there's nothing new to report.
        this.setItem({ ...base, status: "PROCESSED", processedAt: nowIso });
        continue;
      }

      const alreadyProcessedThisVersion = prior?.status === "PROCESSED" && prior.contentHash === requestHash;
      this.emit({
        direction: "AAMR_TO_RESEARCHOS",
        eventType: "AAMR_RESEARCH_REQUEST_NEW",
        messageId: request.requestId,
        path: syntheticPath,
        contentHash: requestHash,
        status: request.status,
        details: { gapId: request.gapId, embeddedInContract: true },
      });

      await this.gateAndEmitRequest({
        request,
        path: syntheticPath,
        hash: requestHash,
        base,
        contract: loaded.contract,
        contractStatus: loaded.status,
        alreadyProcessedThisVersion,
      });
    }
  }

  private processResearchOsToAamr(fullPath: string, hash: string, base: BridgeItemState): void {
    const parts = fullPath.split(/[\\/]/);
    const parentDir = parts[parts.length - 2];
    const isMessageFile = OUTBOX_MESSAGE_DIRS.includes(parentDir) && fullPath.toLowerCase().endsWith(".md");
    this.setItem({ ...base, status: "PROCESSED", processedAt: new Date().toISOString() });
    if (!isMessageFile) return; // template/README already filtered by shouldIgnoreFile; anything else here is not a recognized message file pattern (§18) — tracked, not acted on

    this.emit({
      direction: "RESEARCHOS_TO_AAMR",
      eventType: "RESEARCH_HANDOFF_PUBLISHED",
      messageId: null,
      path: fullPath,
      contentHash: hash,
      status: "PUBLISHED",
      details: { category: parentDir },
    });
    // §16, the single most emphasized requirement: no known AAMR-side
    // autonomous entrypoint exists (confirmed by direct filesystem
    // archaeology of the AAMR repo — see docs/RESEARCH_BRIDGE_WATCHER.md).
    // This marker is the honest fallback: a durable, append-only signal a
    // future AAMR-side watcher could consume. It does NOT wake AAMR, and
    // must never be described as if it does.
    this.emit({
      direction: "RESEARCHOS_TO_AAMR",
      eventType: "AAMR_RESULT_AVAILABLE",
      messageId: null,
      path: fullPath,
      contentHash: hash,
      status: "AWAITING_AAMR_PICKUP",
      details: { category: parentDir, note: "no AAMR-side autonomous intake mechanism is known to exist as of this writing; this marker is passive, not a wakeup" },
    });
  }

  /** §8: same requestId already PROCESSED under a different contentHash → MESSAGE_MUTATED_AFTER_PUBLICATION, never silently treated as new. */
  private hasMutatedSincePublication(requestId: string, currentHash: string): boolean {
    for (const item of Object.values(this.state.items)) {
      if (item.messageId === requestId && item.status === "PROCESSED" && item.contentHash !== currentHash) {
        return true;
      }
    }
    return false;
  }

  private setItem(item: BridgeItemState): void {
    this.state = upsertBridgeItem(this.state, item);
  }

  private persistState(): void {
    saveBridgeState(this.statePath, this.state);
  }

  private emit(event: Omit<BridgeEvent, "eventId" | "timestamp">): void {
    const full = appendBridgeEvent(this.eventsPath, event);
    try {
      this.onEvent?.(full);
    } catch (err) {
      this.log(`[bridge-watcher] onEvent handler threw for ${full.eventType} (${full.path ?? "no path"}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
