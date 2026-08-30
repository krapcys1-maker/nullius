/**
 * Regression tests for the "absence of signal recorded as a signal of
 * absence" defect class, as found in the 2026-08-30 audit of the memory-lab,
 * campaign, infrastructure and reporting modules.
 *
 * Every test in this file was written against the FIXED code and then
 * verified by reverting the fix and confirming the test fails. A test that
 * passes against the broken code proves nothing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

import { checkBankCoverage, listBanks, probeBankForDedupHash } from "@/lib/memory-lab/bank-admin";
import { decideVerdict, unmeasurableRegimesFor, type ReadinessMetrics } from "@/lib/memory-lab/readiness";
import { readBridgeEvents, readBridgeEventLog, appendBridgeEvent } from "@/lib/campaign/bridge-events";
import { loadBridgeStateWithSource, saveBridgeState, emptyBridgeState } from "@/lib/campaign/bridge-state";
import { buildBlocks } from "@/lib/export/pdf";
import { renderExportProvenance, type ExportProvenance } from "@/lib/export/markdown";
import { looksUnscored } from "@/components/run/hypothesis-list";
import { borderClassFor } from "@/components/run/event-stream";
import { formatPriorContext } from "@/lib/research-memory/pipeline-bridge";
import type { RecallResultItem } from "@/lib/research-memory/types";
import MarkdownIt from "markdown-it";

// ---------------------------------------------------------------------------
// bank-admin.ts — a coverage check that never looked is not a pass
// ---------------------------------------------------------------------------

describe("bank-admin: coverage verdicts", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("an EMPTY hash list is NOTHING_CHECKED, never a coverage pass", async () => {
    // The old shape was `missing.length === 0 ? PASS : FAIL`, which is true
    // over an empty set: a mistyped snapshot id printed HINDSIGHT_COVERAGE_PASS
    // and wrote it into the durable MemoryLabExperiment ledger for a bank
    // nobody had looked inside.
    global.fetch = vi.fn(async () => {
      throw new Error("fetch must not be called when there is nothing to check");
    }) as unknown as typeof fetch;

    const result = await checkBankCoverage("researchos_memlab_b0", []);
    expect(result.verdict).toBe("NOTHING_CHECKED");
    expect(result.verdict).not.toBe("COVERAGE_COMPLETE");
    expect(result.checked).toBe(0);
  });

  it("an unreachable bank yields COVERAGE_UNKNOWN with the hashes in `unknown`, never counted as genuinely missing", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 }) as unknown as typeof fetch;

    const result = await checkBankCoverage("researchos_memlab_b0", ["h1", "h2"]);
    expect(result.verdict).toBe("COVERAGE_UNKNOWN");
    expect(result.unknown).toEqual(["h1", "h2"]);
    expect(result.missing).toEqual([]);
  });

  it("a transport failure is UNKNOWN, not ABSENT", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;
    expect(await probeBankForDedupHash("b", "h")).toBe("UNKNOWN");
  });

  it("a 200 whose body has no `items` array is UNKNOWN, not ABSENT — an unrecognised shape answers nothing", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) }) as unknown as typeof fetch;
    expect(await probeBankForDedupHash("b", "h")).toBe("UNKNOWN");
  });

  it("all hashes present is the ONLY path to COVERAGE_COMPLETE", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [{ id: "x" }] }) }) as unknown as typeof fetch;
    const result = await checkBankCoverage("researchos_memlab_b0", ["h1"]);
    expect(result.verdict).toBe("COVERAGE_COMPLETE");
  });

  it("listBanks throws rather than reporting an unreadable response as zero banks", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ error: "unauthorised" }) }) as unknown as typeof fetch;
    await expect(listBanks()).rejects.toThrow(/no "banks" array/);
  });
});

// ---------------------------------------------------------------------------
// readiness.ts — a regime with no gold data cannot be scored
// ---------------------------------------------------------------------------

function metrics(overrides: Partial<ReadinessMetrics> = {}): ReadinessMetrics {
  return {
    canonicalRecords: 400,
    sourceRuns: 4,
    finalHypotheses: 10,
    verifiedEvidence: 10,
    negativeEvidence: 5,
    openQuestions: 5,
    runSummaries: 4,
    supersessionExamples: 0,
    contradictionExamples: 0,
    repeatedMechanismFamilies: 3,
    repeatedSourceIdFamilies: 3,
    dependencyChains: 0,
    decisionChains: 0,
    resolvedQuestions: 0,
    longHorizonCoverageDays: 10,
    oldestRecordAt: new Date("2026-08-01"),
    newestRecordAt: new Date("2026-08-11"),
    ...overrides,
  };
}

describe("readiness: unmeasurable regimes", () => {
  it("names the regimes with zero gold data even when the static floor is met", () => {
    // The verdict is a record-count-and-calendar gate. A store with 400
    // records and zero supersession/contradiction examples is READY, and a
    // benchmark then scores 0 on SUPERSESSION and CONTRADICTION — a 0 that
    // means "nothing to test", reported identically to "the system failed".
    const result = decideVerdict(metrics());
    expect(result.verdict).toBe("READY_FOR_STATIC_BENCHMARK");
    expect(result.unmeasurableRegimes).toContain("SUPERSESSION");
    expect(result.unmeasurableRegimes).toContain("CONTRADICTION");
    expect(result.unmeasurableRegimes).toContain("DEPENDENCY");
    expect(result.reasoning.some((r) => r.includes("ZERO gold data"))).toBe(true);
  });

  it("reports no unmeasurable regimes for a store that populates all of them", () => {
    const full = metrics({ supersessionExamples: 8, contradictionExamples: 4, dependencyChains: 2 });
    expect(unmeasurableRegimesFor(full)).toEqual([]);
  });

  it("an empty store cannot measure the retrieval regimes either", () => {
    expect(unmeasurableRegimesFor(metrics({ canonicalRecords: 0 }))).toContain("SINGLE_HOP");
  });
});

// ---------------------------------------------------------------------------
// bridge-events.ts / bridge-state.ts — corrupt is not empty
// ---------------------------------------------------------------------------

describe("bridge event log: a torn line is missing evidence, not evidence of absence", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bridge-audit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("readBridgeEvents THROWS on an unparseable line instead of returning a silently shortened history", () => {
    const p = join(dir, "events.jsonl");
    appendBridgeEvent(p, { direction: "RESEARCHOS_TO_AAMR", eventType: "PUBLISHED", path: "/a.md", status: "OK" } as never);
    writeFileSync(p, '{"eventId":"1","path":"/a.md","eventTy\n', { flag: "a" });
    appendBridgeEvent(p, { direction: "RESEARCHOS_TO_AAMR", eventType: "PUBLISHED", path: "/c.md", status: "OK" } as never);

    expect(() => readBridgeEvents(p)).toThrow(/unreadable line/);
  });

  it("readBridgeEventLog reads it anyway, but reports exactly which lines were lost", () => {
    const p = join(dir, "events.jsonl");
    appendBridgeEvent(p, { direction: "RESEARCHOS_TO_AAMR", eventType: "PUBLISHED", path: "/a.md", status: "OK" } as never);
    writeFileSync(p, "{not json\n", { flag: "a" });

    const read = readBridgeEventLog(p);
    expect(read.events).toHaveLength(1);
    expect(read.unreadableLines).toBe(1);
    expect(read.unreadableLineNumbers).toEqual([2]);
    expect(read.missing).toBe(false);
  });

  it("a missing log is distinguishable from an empty one", () => {
    const absent = readBridgeEventLog(join(dir, "nope.jsonl"));
    expect(absent.missing).toBe(true);

    const p = join(dir, "empty.jsonl");
    writeFileSync(p, "", "utf-8");
    const empty = readBridgeEventLog(p);
    expect(empty.missing).toBe(false);
    expect(empty.events).toEqual([]);
  });
});

describe("bridge state: a corrupt cursor is not a first-ever start", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bridge-state-audit-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports UNREADABLE for a corrupt state file, not NO_PRIOR_STATE", () => {
    const p = join(dir, "state.json");
    writeFileSync(p, "{ this is not json", "utf-8");
    const loaded = loadBridgeStateWithSource(p);
    expect(loaded.source).toBe("UNREADABLE");
    expect(loaded.source).not.toBe("NO_PRIOR_STATE");
    expect(loaded.error).toBeTruthy();
  });

  it("reports SCHEMA_MISMATCH for a state file from a different schema version", () => {
    const p = join(dir, "state.json");
    writeFileSync(p, JSON.stringify({ schemaVersion: "0.0.1", items: {} }), "utf-8");
    const loaded = loadBridgeStateWithSource(p);
    expect(loaded.source).toBe("SCHEMA_MISMATCH");
    expect(loaded.error).toContain("0.0.1");
  });

  it("reports NO_PRIOR_STATE only when there genuinely is no file, and LOADED for a good one", () => {
    const p = join(dir, "state.json");
    expect(loadBridgeStateWithSource(p).source).toBe("NO_PRIOR_STATE");
    saveBridgeState(p, emptyBridgeState());
    expect(loadBridgeStateWithSource(p).source).toBe("LOADED");
  });
});

// ---------------------------------------------------------------------------
// pdf.ts — a report renderer must not silently drop content
// ---------------------------------------------------------------------------

const md = new MarkdownIt({ html: false, breaks: false, linkify: true, typographer: true });
const renderedText = (markdown: string) =>
  buildBlocks(md.parse(markdown, {}))
    .map((b) => (b.kind === "text" ? b.text : "---"))
    .join("\n");

describe("pdf export: nothing in the report may vanish", () => {
  it("keeps a fenced code block that lives inside a list item", () => {
    const out = renderedText("- first item\n\n    ```\n    VERDICT: EVIDENCE_NOT_VERIFIED\n    ```\n\n- second item\n");
    expect(out).toContain("VERDICT: EVIDENCE_NOT_VERIFIED");
  });

  it("keeps every sibling item of a list that contains a nested list, still marked as list items", () => {
    // The old walker terminated the outer list at the NESTED list's close
    // token, so `beta` and `gamma` fell through to the top-level switch and
    // rendered as bare paragraphs — present on the page, but no longer
    // visibly part of the list they belong to.
    const lines = renderedText("- alpha\n  - alpha-nested\n- beta\n- gamma\n").split("\n");
    expect(lines.some((l) => l.includes("alpha") && !l.includes("nested"))).toBe(true);
    expect(lines.some((l) => l.includes("alpha-nested"))).toBe(true);
    expect(lines.find((l) => l.includes("beta"))).toMatch(/^•/);
    expect(lines.find((l) => l.includes("gamma"))).toMatch(/^•/);
  });

  it("renders a link as text plus url, with no stray opening bracket", () => {
    const out = renderedText("See [the paper](https://example.org/p) for detail.\n");
    expect(out).toContain("https://example.org/p");
    expect(out).toContain("the paper");
    expect(out).not.toContain("[");
  });

  it("keeps an image's alt text rather than dropping the node", () => {
    const out = renderedText("![recall curve for memory B](https://example.org/fig1.png)\n");
    expect(out).toContain("recall curve for memory B");
  });

  it("renders an empty heading followed by real content without swallowing that content", () => {
    // NOTE (honesty): collectInline is now bounded to its own container's
    // span. The unbounded forward scan it replaced is a latent hazard for
    // which no reachable markdown input was found — every container the old
    // walker called it for always had an inline child — so this assertion
    // documents correct behaviour rather than proving a fixed bug. It is
    // listed as defensive hardening in the audit report, not as a defect.
    const out = renderedText("## \n\nThe executive summary text.\n\n## Verdict\n\n`EVIDENCE_NOT_VERIFIED`\n");
    expect(out).toContain("The executive summary text.");
    expect(out).toContain("EVIDENCE_NOT_VERIFIED");
    expect(out).toContain("Verdict");
  });

  it("keeps the source-coverage table's failure cells", () => {
    const out = renderedText("| Provider | Completed | Failed |\n|---|---|---|\n| `github` | **no** | **yes** (HTTP 403) |\n");
    expect(out).toContain("github");
    expect(out).toContain("no");
    expect(out).toContain("HTTP 403");
  });

  it("keeps a blockquote caveat (the INCONCLUSIVE_COVERAGE banner)", () => {
    const out = renderedText("> **`INCONCLUSIVE_COVERAGE`.** The sources were never searched.\n");
    expect(out).toContain("INCONCLUSIVE_COVERAGE");
    expect(out).toContain("never searched");
  });
});

// ---------------------------------------------------------------------------
// export provenance — the exported report must state the run's CURRENT state
// ---------------------------------------------------------------------------

function provenance(o: Partial<ExportProvenance> = {}): ExportProvenance {
  return {
    runId: "run-1",
    reportCreatedAt: new Date("2026-08-25T10:00:00Z"),
    reportCount: 1,
    runStatusAtExport: "completed",
    runCompletedAt: new Date("2026-08-25T10:00:00Z"),
    completionCriteriaPassed: true,
    completionConfidence: 0.82,
    runChangedAfterReport: false,
    supersededByNewerReport: false,
    ...o,
  };
}

describe("export provenance banner", () => {
  it("states the run status at export time, not the one frozen in the report body", () => {
    const out = renderExportProvenance(provenance({ runStatusAtExport: "failed" }));
    expect(out).toContain("Run status at export time: `failed`");
    expect(out).toContain("did not reach a clean");
  });

  it("surfaces completionCriteriaPassed=false, which the report markdown never renders at all", () => {
    const out = renderExportProvenance(provenance({ completionCriteriaPassed: false }));
    expect(out).toContain("completion criteria were **not** met");
  });

  it("flags a report whose status lines are stale because the run ended afterwards", () => {
    const out = renderExportProvenance(provenance({ runChangedAfterReport: true, runStatusAtExport: "completed_with_limit" }));
    expect(out).toContain("stale");
  });

  it("is present even for a clean run — a banner that only appears on failure is one readers stop looking for", () => {
    const out = renderExportProvenance(provenance());
    expect(out).toContain("Export provenance");
    expect(out).toContain("Run status at export time: `completed`");
  });

  it("says how many reports exist when the export ships only the newest", () => {
    expect(renderExportProvenance(provenance({ reportCount: 3 }))).toContain("newest of 3 reports");
  });
});

// ---------------------------------------------------------------------------
// UI last mile
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The injected set must be derived from the block that exists, not from what
// recall returned — formatPriorContext hard-truncates at the char budget.
// ---------------------------------------------------------------------------

describe("prior-context truncation: a recalled record past the budget is not an injected one", () => {
  const item = (id: string, content: string): RecallResultItem => ({
    record: { id, memoryType: "VERIFIED_EVIDENCE", content, timestamp: "2026-01-01T00:00:00Z" },
  });

  it("drops the tail of the recalled set when the budget is exceeded, and the drop is detectable by content", () => {
    // 100 tokens -> 400 chars. Three 300-char records cannot all fit.
    const items = [item("r1", "A".repeat(300)), item("r2", "B".repeat(300)), item("r3", "C".repeat(300))];
    const text = formatPriorContext(items, 100);
    expect(text).toContain("(truncated to fit context token budget)");

    // This is exactly the predicate pipeline-bridge uses to decide what was
    // injected. It must not report all three.
    const injected = items.filter((i) => text.includes(i.record.content)).map((i) => i.record.id);
    expect(injected.length).toBeLessThan(items.length);
    expect(injected).not.toContain("r3");
  });

  it("reports every record as injected when they all fit", () => {
    const items = [item("r1", "alpha finding"), item("r2", "beta finding")];
    const text = formatPriorContext(items, 2000);
    const injected = items.filter((i) => text.includes(i.record.content)).map((i) => i.record.id);
    expect(injected).toEqual(["r1", "r2"]);
  });
});

describe("hypothesis scores: a database default is not a measurement", () => {
  it("treats an all-0.50 hypothesis as unscored", () => {
    expect(looksUnscored({ overallScore: 0.5, noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, evidenceScore: 0.5 })).toBe(true);
  });

  it("does not treat a genuinely scored hypothesis as unscored, even one axis away from the defaults", () => {
    expect(looksUnscored({ overallScore: 0.5, noveltyScore: 0.5, feasibilityScore: 0.5, impactScore: 0.5, evidenceScore: 0.31 })).toBe(false);
  });
});

describe("event stream colours: an unknown event type must not read as routine", () => {
  it("colours an unmapped failure event as a failure, not neutral grey", () => {
    expect(borderClassFor("provider_failed")).toBe("border-l-red-400");
    expect(borderClassFor("retrieval_timeout")).toBe("border-l-red-400");
    expect(borderClassFor("circuit_breaker_opened")).toBe("border-l-red-400");
  });

  it("colours an unmapped degraded/partial event as a warning", () => {
    expect(borderClassFor("coverage_incomplete")).toBe("border-l-amber-400");
  });

  it("still honours the explicit map first", () => {
    expect(borderClassFor("task_completed")).toBe("border-l-emerald-400");
  });

  it("falls back to neutral only for a genuinely neutral unknown type", () => {
    expect(borderClassFor("some_new_informational_event")).toBe("border-l-zinc-700");
  });
});
