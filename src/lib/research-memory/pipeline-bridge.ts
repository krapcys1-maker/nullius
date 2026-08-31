/**
 * The only place ResearchOS's actual agent pipeline touches research
 * memory. Three entry points:
 *  - ensureRunMemoryContext() — called once by InitializerAgent at run
 *    start. Performs the recall and caches it; a no-op on any later call
 *    for the same run (memory-integration fix C — recall must not repeat
 *    on Initializer retries).
 *  - getPriorMemoryContext() — called by GenerationAgent (and any future
 *    consumer) to read the cached context directly, as its OWN reserved
 *    prompt section — never through AgentMemory/buildContextBlock's
 *    shared, size-ordered budget (memory-integration fix A). That shared
 *    budget is what silently dropped the recalled block in pilot V2:
 *    objective/plan/completion-criteria, same-or-higher priority and
 *    always written first, consumed the whole budget before the recall
 *    entry was ever reached — confirmed by reconstructing the exact
 *    prompt state InitializerAgent's real run produced (see
 *    docs/postmortems/2026-08-24-pilot-v2-memory.md §2).
 *  - retainRunOutputs() — called once by MetaReviewAgent at run end.
 *
 * All three are no-ops when RESEARCH_MEMORY_ENABLED is false —
 * getResearchMemoryProvider() returns null before any does network-capable
 * work. Pilot V1b's config (memory off) is byte-for-byte unaffected by
 * this module existing.
 *
 * No agent outside this file imports HindsightResearchMemoryProvider or
 * ResearchMemoryProvider directly — this is the sole coupling point,
 * exactly the abstraction boundary docs/RESEARCH_MEMORY_ARCHITECTURE.md
 * describes.
 *
 * ensureRunMemoryContext() also fires (fire-and-forget, never awaited)
 * Research Memory Lab's shadowCompareRecall() — see
 * docs/memory-lab/SHADOW_MODE.md. A no-op unless SHADOW_MEMORY_B is
 * explicitly set; guaranteed never to throw, never read for the actual
 * context returned to any agent, and not part of the three entry points
 * above (it observes, it never answers).
 *
 * retainRunOutputs() also fires (fire-and-forget, never awaited) exactly
 * ONE of two Memory Lab hooks after each record Memory A successfully
 * retains — see docs/memory-lab/ARCHITECTURE.md §Continuous sync:
 *   - mirrorCanonicalRecordToB() (sync.ts) — $0, canonical facts only,
 *     never calls Hindsight. Used when Hindsight-index sync is off
 *     (the default even with MEMORY_LAB_ENABLED on).
 *   - indexCanonicalRecordInB() (hindsight-sync.ts) — a real, billed
 *     Hindsight retain() call, used only when
 *     MEMORY_LAB_B_HINDSIGHT_INDEX_SYNC is ALSO explicitly set. This is
 *     its own separate flag, not bundled into MEMORY_LAB_ENABLED, because
 *     unlike everything else in this file it's an open-ended recurring
 *     cost, not a bounded one-time or $0 operation.
 * Both are guaranteed never to throw, and neither can affect
 * `retained`/the record loop below.
 *
 * Both ensureRunMemoryContext() and retainRunOutputs() also fire
 * SESSION_MEMORY_TRACE writes (recordRecallTrace()/recordRetainTrace(),
 * docs/memory-lab/ARCHITECTURE.md §SESSION_MEMORY_TRACE) — same
 * fire-and-forget, self-guarding shape.
 */
import { createHash } from "node:crypto";
import type { EpistemicStatus } from "./types";
import { prisma } from "@/lib/db/prisma";
import { getResearchMemoryProvider, safeRecall, safeRetain } from "./index";
import { env } from "@/lib/utils/env";
import { logger } from "@/lib/utils/logger";
import { emitEvent } from "@/lib/agents/core/events";
import { shadowCompareRecall } from "@/lib/memory-lab/shadow";
import { mirrorCanonicalRecordToB } from "@/lib/memory-lab/sync";
import { indexCanonicalRecordInB } from "@/lib/memory-lab/hindsight-sync";
import { isHindsightIndexSyncEnabled } from "@/lib/memory-lab/config";
import { recordRecallTrace, recordRecallInjection, recordRetainTrace } from "@/lib/memory-lab/trace";
import type { MemoryRecordInput, RecallResultItem } from "./types";

const PRIOR_CONTEXT_LABEL =
  "------------------------------\nPRIOR RESEARCH MEMORY\n------------------------------\n(recalled from persistent research memory across earlier runs — NOT freshly retrieved external evidence; weigh accordingly)";

/**
 * Fix C: recall-once-per-run. If a ResearchRunMemoryContext row already
 * exists for this run, does nothing (InitializerAgent retried after a
 * schema-validation failure, for example — the cached context from the
 * first attempt is still valid, re-recalling would just waste a call and
 * write a second AgentMemory-equivalent no one asked for). Otherwise
 * performs the recall, formats it, and persists it for getPriorMemoryContext()
 * to read. No-op (and no row written) when memory is disabled, nothing was
 * recalled, or the recall failed.
 */
/**
 * Hindsight's recall endpoint hard-rejects (HTTP 400) queries over 500
 * tokens. Observed directly (2026-08-25, run cmt88rag60001p6crgu9coq5p): a
 * ~2800-character researchGoal tokenized to 1091 tokens — roughly 2.6
 * chars/token, denser than the 4-chars/token heuristic used elsewhere in
 * this file for context-budget *estimates* (English-prose-shaped; recall
 * queries can be dense, multilingual, jargon-heavy, so that ratio isn't a
 * safe ceiling here). 1000 characters stays comfortably under 500 tokens
 * even at that denser ratio. Truncates at the last whole word so the
 * query stays readable rather than cut mid-word; does not attempt to
 * preserve every topic in a long goal — a long-form goal should
 * front-load its core intent for this reason.
 */
const MAX_RECALL_QUERY_CHARS = 1000;

function buildRecallQuery(researchGoal: string): string {
  if (researchGoal.length <= MAX_RECALL_QUERY_CHARS) return researchGoal;
  const truncated = researchGoal.slice(0, MAX_RECALL_QUERY_CHARS);
  const lastSpace = truncated.lastIndexOf(" ");
  return lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated;
}

export async function ensureRunMemoryContext(runId: string, researchGoal: string): Promise<void> {
  const provider = getResearchMemoryProvider();
  if (!provider) return;

  const existing = await prisma.researchRunMemoryContext.findUnique({ where: { runId } });
  if (existing) return; // fix C: already recalled for this run, reuse it

  const limit = env().RESEARCH_MEMORY_RECALL_LIMIT;
  const result = await safeRecall(provider, buildRecallQuery(researchGoal), { limit });

  // Research Memory Lab shadow mode (docs/memory-lab/SHADOW_MODE.md) —
  // fire-and-forget, never awaited, and shadowCompareRecall() itself
  // guarantees it never throws. A no-op unless both MEMORY_LAB_ENABLED and
  // SHADOW_MEMORY_B are set; does not read or affect `result`/`contextText`
  // below, and runs even when Memory A's own recall was empty so a
  // production dead-end doesn't hide what Memory B would have found.
  // A degraded recall must not reach the lab hooks at all.
  //
  // safeRecall returns `{items: [], empty: false, degraded: true}` when
  // Hindsight is unreachable. Both hooks below record `aRecordIds: []` with no
  // column for "A never answered", so analysis.ts then sees
  // `bIds.length > 0 && aIds.length === 0` and reports B_RESCUE_CANDIDATE —
  // "B found something A entirely missed", about a query A never asked. The
  // shadow identity fix made these rows meaningful for the first time, so the
  // false rescues now count toward the verdict.
  if (result.degraded) {
    await emitEvent({
      runId,
      agentName: "ResearchMemory",
      eventType: "error",
      title: "Prior memory unavailable — run proceeding without it",
      message:
        `Recall failed: ${result.error ?? "unknown error"}. This run's report must not be read as evidence ` +
        `about what prior research did or did not establish, and no memory-lab comparison was recorded.`,
      payload: { degraded: true, error: result.error },
    }).catch(() => {});
    return;
  }

  // Both hooks are given the SAME query A actually ran, not the raw goal.
  // buildRecallQuery caps at 1000 characters because Hindsight rejects queries
  // over 500 tokens with HTTP 400; passing the untruncated goal made every
  // long-goal run manufacture a false "B is broken" row, against a queryHash
  // that did not correspond to anything A had asked.
  const labQuery = buildRecallQuery(researchGoal);
  void shadowCompareRecall({ runId, query: labQuery, aResult: result }).catch(() => {});

  // SESSION_MEMORY_TRACE (docs/memory-lab/ARCHITECTURE.md §SESSION_MEMORY_TRACE)
  // — same fire-and-forget, self-guarding shape as the shadow call above,
  // independent of it. Records even when `result` is empty, same reasoning
  // as the shadow call.
  // Awaited, not voided: recordRecallTrace() is documented never to throw
  // (every failure is caught and warn-logged inside it), so awaiting cannot
  // fail the recall path — and it removes the race with
  // recordRecallInjection() below, which updates the row this call creates.
  // No injectedIds yet: nothing has been injected at this point, and the
  // column stays NULL ("not established") rather than being filled with what
  // was merely retrieved.
  await recordRecallTrace({ runId, query: researchGoal, aResult: result });

  // A degraded recall is not an empty one, and must leave a durable mark. The
  // run is about to proceed without prior memory; if that is invisible, the
  // report reads as though nothing prior existed rather than as though we
  // could not ask.
  if (result.degraded) {
    await emitEvent({
      runId,
      agentName: "ResearchMemory",
      eventType: "error",
      title: "Prior memory unavailable — run proceeding without it",
      message:
        `Recall failed: ${result.error ?? "unknown error"}. This run's report must not be read as evidence ` +
        `about what prior research did or did not establish.`,
      payload: { degraded: true, error: result.error },
    }).catch(() => {});
    return;
  }

  if (result.empty || result.items.length === 0) return;

  const contextText = formatPriorContext(result.items, env().RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET);
  const contextHash = createHash("sha256").update(contextText).digest("hex");
  const tokenEstimate = Math.ceil(contextText.length / 4); // same heuristic as the truncation budget below

  const recordIds = result.items.map((i) => i.record.canonicalId ?? i.record.id);
  // formatPriorContext hard-truncates at the char budget, so the tail of
  // `result.items` may not be in `contextText` at all — recording all of them
  // as injected would be the same overstatement one layer down, and a
  // budget-driven truncation dropping recalled content is literally pilot V2's
  // finding. Derive the injected set from the block that actually exists.
  // (A record whose content is a substring of another's would be counted as
  // present; that errs toward inclusion and is noted rather than hidden.)
  const injectedIds = result.items
    .filter((i) => contextText.includes(i.record.content))
    .map((i) => i.record.canonicalId ?? i.record.id);
  try {
    await prisma.researchRunMemoryContext.create({
      data: {
        runId,
        // The canonical id, not the engine's. See MemoryRecord.canonicalId:
        // storing the engine id made this column unjoinable and therefore
        // useless for the only question it answers.
        recordIds,
        contextText,
        contextHash,
        tokenEstimate,
      },
    });
    // Only now is injection a fact: the block getPriorMemoryContext() will
    // serve to GenerationAgent exists and holds these records. Anything
    // recorded as "injected" before this line would be recording a plan.
    void recordRecallInjection(runId, injectedIds).catch(() => {});
  } catch (err) {
    // A duplicate-key error here means a concurrent call already won the
    // race (two InitializerAgent attempts recalling near-simultaneously) —
    // that's fine, the existing row is what getPriorMemoryContext() will
    // read. Anything else is logged; either way, this must never throw and
    // block InitializerAgent's own completion.
    logger.warn({ err, runId }, "ensureRunMemoryContext: failed to persist recalled context");
  }
}

/** Reads the context ensureRunMemoryContext() already cached for this run — never triggers a fresh recall itself. Null if none exists (memory disabled, nothing recalled, or not yet called for this run). */
export async function getPriorMemoryContext(runId: string): Promise<string | null> {
  const row = await prisma.researchRunMemoryContext.findUnique({ where: { runId } });
  return row?.contextText ?? null;
}

/**
 * Exported for tests. This is the block a model actually reads, and until now
 * nothing asserted what it contains — a field can be stored correctly, recalled
 * correctly, and still never reach the prompt, which is indistinguishable from
 * not having it.
 */
export function formatPriorContext(items: RecallResultItem[], tokenBudget: number): string {
  const byType = (types: string[]) => items.filter((i) => types.includes(i.record.memoryType));
  const verified = byType(["VERIFIED_EVIDENCE"]);
  const sourceClaims = byType(["SOURCE_CLAIM"]);
  const negative = byType(["NEGATIVE_EVIDENCE"]);
  // Split, deliberately. These used to share one list under the heading
  // "PRIOR HYPOTHESES", with nothing marking which was which — so a later run
  // read a REFUTED hypothesis as a prior finding, in the same shape and the
  // same section as one that survived. That is worse than omitting it: the
  // block is the only thing the model sees, and it was being told a rejected
  // idea and an accepted one were the same kind of thing.
  const hypotheses = byType(["FINAL_HYPOTHESIS"]);
  const rejected = byType(["REJECTED_HYPOTHESIS"]);
  const openQuestions = byType(["OPEN_QUESTION"]);
  const other = items.filter(
    (i) => !["VERIFIED_EVIDENCE", "SOURCE_CLAIM", "NEGATIVE_EVIDENCE", "FINAL_HYPOTHESIS", "REJECTED_HYPOTHESIS", "OPEN_QUESTION"].includes(i.record.memoryType),
  );

  /**
   * Sections carry their entries as separate strings, one per RECORD.
   *
   * They used to be pre-joined into a single block, and the trimmer below then
   * split that block on newlines and dropped one LINE at a time. A record is
   * not a line: `record.content` routinely contains newlines (RUN_SUMMARY is
   * the executive summary verbatim), and the two renderers below deliberately
   * emit two or three lines per record. So popping a line cut an executive
   * summary mid-sentence while reporting a whole entry removed, and — worse —
   * stripped `REOPEN IF:` off a negative and then `REJECTED BECAUSE:` off a
   * refuted hypothesis, leaving a bare bullet under a heading that calls it
   * refuted. That is a verbatim reintroduction of the defect fixed in 23db79d,
   * committed by the fix that was supposed to prevent blind cutting.
   *
   * Keeping records whole up to the point of trimming is what makes "drop a
   * record, count a record" true rather than merely intended.
   */
  type Section = { title: string; entries: string[] };

  const section = (title: string, list: RecallResultItem[]): Section | null =>
    list.length === 0 ? null : { title, entries: list.map((i) => `- ${i.record.content}`) };

  /**
   * Negatives render their reopen condition inline. A field that is stored and
   * never shown is the same as not having it: the model reads this block, not
   * the metadata, and "this failed" without "and here is what would change
   * that" is the dead end the field exists to prevent.
   */
  const negativeSection = (title: string, list: RecallResultItem[]): Section | null =>
    list.length === 0
      ? null
      : {
          title,
          entries: list.map((i) => {
            const reopen = (i.record as { reopenCondition?: string }).reopenCondition?.trim();
            return reopen ? `- ${i.record.content}\n  REOPEN IF: ${reopen}` : `- ${i.record.content}`;
          }),
        };

  /**
   * A rejected hypothesis renders its cause AND its way back.
   *
   * The write gate refuses a REJECTED_HYPOTHESIS that carries neither
   * rejectionReason nor reopenCondition — it insists on both, precisely so a
   * later run can judge whether the rejection was earned. The renderer then
   * dropped both, so the gate was enforcing the collection of information the
   * system discarded at the one point where it could have any effect.
   *
   * Found by a live round trip (scripts/smoke-rejection-reason.ts), not by the
   * suite: the field survives storage and recall perfectly, and every unit test
   * covering it passed. It is the same defect as the original write-only
   * rejectionReason, moved one hop further out — which is why the check that
   * caught it asserts on the rendered block rather than on the stored record.
   *
   * "Rejected, no reason given" is not a weaker version of this. It is an
   * instruction to stop looking, with nothing attached that could ever
   * overturn it.
   */
  const rejectedSection = (title: string, list: RecallResultItem[]): Section | null =>
    list.length === 0
      ? null
      : {
          title,
          entries: list.map((i) => {
            const r = i.record as { rejectionReason?: string; reopenCondition?: string };
            const reason = r.rejectionReason?.trim();
            const reopen = r.reopenCondition?.trim();
            const lines = [`- ${i.record.content}`];
            // Say so explicitly when a reason is absent. A rejection whose
            // cause is missing must not read like one that never had a cause
            // to give; the gate makes this unreachable for new records, and
            // rows written before it existed can still surface here.
            lines.push(`  REJECTED BECAUSE: ${reason && reason.length > 0 ? reason : "(no reason recorded — treat this rejection as unverified)"}`);
            if (reopen) lines.push(`  REOPEN IF: ${reopen}`);
            return lines.join("\n");
          }),
        };

  const sections = [
    section("PRIOR VERIFIED RESEARCH MEMORY", verified),
    // Its own heading, worded so the model cannot read it as verification.
    section("PRIOR SOURCE CLAIMS (a source describing itself — not verified)", sourceClaims),
    negativeSection("PRIOR NEGATIVE RESULTS", negative),
    section("PRIOR HYPOTHESES", hypotheses),
    rejectedSection("PRIOR REJECTED HYPOTHESES (refuted — do not treat as findings)", rejected),
    section("OPEN QUESTIONS", openQuestions),
    other.length ? section("OTHER PRIOR CONTEXT", other) : null,
  ].filter((p): p is Section => Boolean(p));

  // Trim by dropping whole records, and say how many were dropped.
  //
  // This used to be `joined.slice(0, charBudget)` — a blind cut through
  // whatever character sat at the limit. Three consecutive runs (cmtg563e7,
  // cmtg7821u, cmtgo6p63) produced a block of exactly 8043 characters: 2000
  // tokens x 4, plus the 43-character truncation marker. The identical size
  // across three runs with different banks behind them was not a coincidence,
  // it was the budget — the block was saturated every single time.
  //
  // What that cost is measurable. Of the 18 records run cmtg7821u wrote to
  // memory, exactly ONE reached the next run's block. The system recorded what
  // it learned and then failed to carry it forward, and the blind slice made
  // that invisible: the tail simply was not there, with nothing saying so and
  // no way to tell a short bank from a clipped one.
  //
  // Three things change. Whole RECORDS are dropped — never lines. Trimming
  // takes from the LARGEST section first, so one crowded heading cannot starve
  // the rest; the old behaviour let a long run of source claims eat the budget
  // before hypotheses or open questions were reached at all. And the omission
  // is stated in the text the model reads, because a block that silently holds
  // less than the bank does is exactly the defect this file keeps producing.
  //
  // "Records, never lines" is load-bearing and was got wrong once already, in
  // the first version of this very fix. It split each rendered section on "\n"
  // and popped a line. But `record.content` contains newlines (RUN_SUMMARY is
  // the executive summary verbatim), and the negative and rejected renderers
  // emit two or three lines per record on purpose. So it cut summaries
  // mid-sentence while counting a whole entry removed, and it stripped
  // "REOPEN IF:" off a negative and then "REJECTED BECAUSE:" off a refuted
  // hypothesis — leaving a bare bullet under a heading that calls it refuted,
  // which is precisely the defect 23db79d was written to fix. Found by an
  // adversarial read, not by the suite: every test still passed.
  const charBudget = tokenBudget * 4;

  const kept = sections.map((s) => ({ title: s.title, entries: [...s.entries] }));
  const render = () =>
    [PRIOR_CONTEXT_LABEL, ...kept.map((s) => `${s.title}:\n${s.entries.join("\n")}`)].join("\n\n");
  const notice = (n: number) =>
    `\n\n(${n} further prior-memory ${n === 1 ? "entry exists" : "entries exist"} and ` +
    `${n === 1 ? "was" : "were"} omitted to fit the context budget — this block is NOT the whole of ` +
    `what is known.)`;
  let omitted = 0;

  // The notice counts against the budget, because it is part of the string the
  // caller is handed. Appending it after the check is how an earlier version of
  // this fix overshot: the trimming was correct and the returned block was
  // still over budget by the length of its own explanation. Caught by a test
  // asserting the returned length, not by reading the code.
  const total = () => render().length + (omitted > 0 ? notice(omitted).length : 0);

  while (total() > charBudget) {
    let biggest = -1;
    let biggestLen = 0;
    for (let i = 0; i < kept.length; i++) {
      const len = kept[i].entries.join("\n").length;
      // A section keeps at least one record, or it becomes a heading with
      // nothing under it — an assertion that prior work of that kind exists,
      // with the evidence removed.
      if (kept[i].entries.length > 1 && len > biggestLen) {
        biggest = i;
        biggestLen = len;
      }
    }
    if (biggest < 0) break; // every section is down to one record; handled by the clamp below
    kept[biggest].entries.pop();
    omitted += 1;
  }

  const trimmed = omitted === 0 ? render() : render() + notice(omitted);
  if (trimmed.length <= charBudget) return trimmed;

  // Last resort, and only reachable when a SINGLE entry is itself larger than
  // the whole budget — dropping whole records cannot help there, because the
  // one remaining record is the thing that does not fit.
  //
  // Kept as a hard clamp rather than allowing an overrun: this string goes
  // into a prompt with a real limit, and quietly handing back more than the
  // caller asked for would push the overflow onto a provider that reports it
  // as something else entirely. The marker is the original wording, because
  // this branch really is the old behaviour — narrowed from "every time the
  // block is full" to "only when one entry alone cannot fit".
  return trimmed.slice(0, charBudget) + "\n...(truncated to fit context token budget)";
}

/**
 * What would overturn a refutation, derived from what the refutation rests on.
 *
 * Deliberately not generated. An LLM asked "what would change your mind?"
 * produces fluent prose that is itself only HYPOTHESIS-class, and storing that
 * next to a measured negative would put an unverified sentence in the field a
 * later run trusts to decide whether to look again. This is a template over two
 * facts already established at this point: the class of the refuting source and
 * its identifier. A later run can evaluate it against retrieved documents.
 *
 * The rung matters. A negative resting on a README is overturned by any code or
 * measurement; a negative resting on a benchmark number needs another
 * measurement, not a blog post. That ordering is the evidence ladder read
 * backwards.
 */
function reopenConditionForRefutation(
  refutingClass: EpistemicStatus,
  source: { url?: string | null; doi?: string | null; pmid?: string | null } | null | undefined,
): string {
  const id = source?.doi ? `doi:${source.doi}` : source?.pmid ? `pmid:${source.pmid}` : (source?.url ?? "an uncited source");
  // Only the classes the write gate now admits into NEGATIVE_EVIDENCE appear
  // here. The REPO_CLAIM/PAPER_CLAIM branches this function used to carry were
  // removed with the gate change that made them unreachable — a refutation at
  // those rungs is a SOURCE_CLAIM now, and a branch that can never fire is not
  // a correct branch, it is an untested one.
  const needed =
    refutingClass === "CODE_VERIFIED" || refutingClass === "REPO_ARTIFACT_VERIFIED"
      ? "code or a build artifact showing the opposite — this negative rests on code that was actually read, so a description of intent does not overturn it"
      : "a measurement contradicting the cited one, at the same rung or above — this negative rests on a measurement, so an assertion does not overturn it";
  return `Reopen if ${needed}. This negative rests on ${id} (${refutingClass}).`;
}

/** Mirrors write-gate.ts. Duplicated deliberately: the gate must be able to refuse what this builds, so the two are checked against each other by a test rather than sharing one constant that could drift with the rule it enforces. */
const VERIFYING_EPISTEMIC_CLASSES = new Set<string>(["CODE_VERIFIED", "REPO_ARTIFACT_VERIFIED", "EXTERNAL_MEASURED", "AAMR_MEASURED"]);

const FINAL_HYPOTHESIS_STATUSES = ["debated", "evolved", "selected"];

export interface RetainRunOutputsInput {
  runId: string;
  researchGoal: string;
  reportSummary: string;
  topHypotheses: {
    id: string;
    status: string;
    title: string;
    summary: string;
    mechanism: string;
  }[];
  evidence: {
    hypothesisId: string;
    supportType: string;
    claim: string;
    source?: { title?: string | null; doi?: string | null; pmid?: string | null; url?: string | null } | null;
    /**
     * The evidence class this row was actually established at, when the caller
     * knows it. Optional and never invented here: without it, the class is
     * inferred from the source's shape alone, which can only ever reach
     * REPO_CLAIM/PAPER_CLAIM — "a source says so", not "somebody checked".
     *
     * ResearchOS already computes the real thing:
     * `maxEvidenceClassForSource()` in agents/core/source-coverage.ts raises a
     * GitHub source to CODE_VERIFIED once the code has actually been
     * inspected. Nothing supplies it here yet, because Evidence has no
     * evidence-class column, so meta-review.ts has none to pass. Until that
     * exists, the class floor on NEGATIVE_EVIDENCE (write-gate.ts) means this
     * pipeline writes zero negatives — which is the honest count: it has never
     * produced a refutation anybody verified.
     */
    epistemicClass?: EpistemicStatus;
  }[];
  openQuestions: string[];
}

/**
 * Pure record construction for retainRunOutputs() below — no side effects,
 * no provider dependency. Split out so callers that need the exact record
 * list itself (e.g. scripts/generate-s0-manifest.ts, which must describe
 * precisely what a seed run attempted without re-deriving the same filter
 * logic a second time and risking drift) can get it directly, instead of
 * only the {attempted, retained} counts retainRunOutputs() returns.
 */
export function buildRunOutputRecords(input: RetainRunOutputsInput): MemoryRecordInput[] {
  const records: MemoryRecordInput[] = [];

  records.push({
    memoryType: "RUN_SUMMARY",
    content: input.reportSummary,
    sourceType: "RESEARCHOS_RUN",
    runId: input.runId,
  });

  for (const h of input.topHypotheses) {
    if (!FINAL_HYPOTHESIS_STATUSES.includes(h.status)) continue;
    records.push({
      memoryType: "FINAL_HYPOTHESIS",
      content: `${h.title}: ${h.summary} Mechanism: ${h.mechanism}`,
      sourceType: "RESEARCHOS_RUN",
      sourceId: h.id,
      runId: input.runId,
      epistemicStatus: "HYPOTHESIS",
    });
  }

  for (const e of input.evidence) {
    const isPositive = e.supportType === "supports";
    const isRefuted = e.supportType === "contradicts";
    const isUnverified = e.supportType === "unsupported";
    if (!isPositive && !isRefuted && !isUnverified) continue; // "mixed"/"background" — no bucket

    // "unsupported" means we found NO source backing the claim. "contradicts"
    // means a source argues against it. Filing both as NEGATIVE_EVIDENCE told
    // every future run that unrefuted ideas had already failed: across the
    // whole history there are 111 `unsupported` rows and ZERO `contradicts`,
    // so 100% of what memory offered as "PRIOR NEGATIVE RESULTS" was merely
    // unverified. This is the same conflation of "we did not find it" with
    // "it is not there" that the search and code-inspection paths already had
    // — except memory carries it across runs, so it compounds.
    const hasSource = Boolean(e.source?.url || e.source?.doi || e.source?.pmid);
    const isRepo = /github\.com|gitlab\.com|bitbucket\.org/i.test(e.source?.url ?? "");

    // An unverified claim with no source at all is the model restating its own
    // invented mechanism detail. It has no informational value to a later run
    // and would flood the bank — 113 of 214 evidence rows have no source.
    if (isUnverified && !hasSource) continue;

    /**
     * The class this row actually rests on. Derived from the source's shape
     * unless the caller genuinely knows better and says so (see
     * `epistemicClass` on the input type) — never invented here.
     */
    const evidenceClass: EpistemicStatus =
      e.epistemicClass ?? (!hasSource ? "HYPOTHESIS" : isRepo ? "REPO_CLAIM" : "PAPER_CLAIM");
    const isVerifiedClass = VERIFYING_EPISTEMIC_CLASSES.has(evidenceClass);

    /**
     * One rule, finally applied in all three directions.
     *
     * A row with NO source is the model asserting, not a source stating —
     * whichever way it points. `unsupported` was dropped for this reason
     * months ago and `contradicts` was fixed later; `supports` was left as it
     * was and quietly became the worst of the three, because a sourceless
     * "supports" was stored as SOURCE_CLAIM with sourceType PAPER and
     * rendered to every later run under "PRIOR SOURCE CLAIMS (a source
     * describing itself)". No source described anything. Nothing in that
     * record was true except the claim text.
     *
     * A row WITH a source but no verification is a claim by that source, in
     * either direction. The positive side has said so since 2026-08-26; the
     * refuting side said "PRIOR NEGATIVE RESULTS" instead, which is a
     * stronger assertion made on weaker evidence.
     */
    const memoryType: MemoryRecordInput["memoryType"] = !hasSource
      ? "OPEN_QUESTION"
      : isUnverified
        ? "OPEN_QUESTION"
        : isVerifiedClass
          ? isPositive
            ? "VERIFIED_EVIDENCE"
            : "NEGATIVE_EVIDENCE"
          : "SOURCE_CLAIM";

    records.push({
      memoryType,
      content: isUnverified
        ? `Asserted but unverified against the sources searched: ${e.claim}`
        : !hasSource
          ? isPositive
            ? `Asserted to be supported, but no source was cited: ${e.claim}`
            : `Asserted to be false, but no source was cited for the refutation: ${e.claim}`
          : isRefuted && !isVerifiedClass
            ? // The heading a SOURCE_CLAIM renders under says "not verified"; it
              // does not say which way the source points. Without this the
              // refutation reads as support for the very claim it disputes.
              `A cited source argues against this, but nothing beyond that source's own account was checked: ${e.claim}`
            : e.claim,
      // Do not claim paper-level provenance for something no paper backs, and
      // do not name a source type at all when there is no source: a sourceless
      // row used to be stored as sourceType PAPER, which is a fabricated fact
      // about where it came from.
      sourceType: hasSource ? (isRepo ? "REPOSITORY" : "PAPER") : "UNKNOWN",
      sourceId: e.source?.doi ?? e.source?.pmid ?? undefined,
      sourceUrl: e.source?.url ?? undefined,
      runId: input.runId,
      // Only the rows that actually became negatives need one, and only those
      // rows can produce an honest one — it is derived from the source the
      // refutation rests on, never generated.
      reopenCondition: memoryType === "NEGATIVE_EVIDENCE" ? reopenConditionForRefutation(evidenceClass, e.source) : undefined,
      // A repository describing itself is REPO_CLAIM — validation run #4 stored
      // "INITE Brain provides bitemporal graph storage", sourced from a GitHub
      // README, as PAPER_CLAIM, while the same run's claim ledger correctly
      // called it REPO_CLAIM. One system, two answers for one claim.
      epistemicStatus: evidenceClass,
    });
  }

  for (const q of input.openQuestions) {
    records.push({
      memoryType: "OPEN_QUESTION",
      content: q,
      sourceType: "RESEARCHOS_RUN",
      runId: input.runId,
    });
  }

  return records;
}

/**
 * Retains a curated slice of this run's final output — only what the write
 * gate already allows: the run summary, hypotheses that reached
 * debated/evolved/selected status, evidence with an unambiguous support
 * direction (supports/unsupported/contradicts — "mixed"/"background" rows
 * are skipped rather than force-classified), and the report's own open
 * questions. Never raw SourceDocuments, pre-verification Evidence, or
 * generation drafts — those were never candidates here in the first place.
 *
 * Fails open (safeRetain) — a Hindsight outage at run-end never blocks
 * finalization. No-op when memory is disabled.
 */
export async function retainRunOutputs(input: RetainRunOutputsInput): Promise<{ attempted: number; retained: number }> {
  const provider = getResearchMemoryProvider();
  if (!provider) return { attempted: 0, retained: 0 };

  const records = buildRunOutputRecords(input);

  let retained = 0;
  const newCanonicalRecordIds: string[] = [];
  for (const record of records) {
    try {
      const result = await safeRetain(provider, record);
      if (result) {
        retained++;
        // Research Memory Lab continuous B-sync (docs/memory-lab/ARCHITECTURE.md
        // §Continuous sync) — fire-and-forget, never awaited, and both
        // functions independently guarantee they never throw. Runs after
        // Memory A's real write already succeeded; cannot affect
        // `retained`/the loop below. Exactly one of the two fires per
        // record: the paid Hindsight-index sync when explicitly enabled
        // (its own separate flag — see the module docblock), otherwise the
        // $0 canonical-only mirror, matching this file's prior behavior.
        if (isHindsightIndexSyncEnabled()) {
          void indexCanonicalRecordInB(record).catch(() => {});
        } else {
          void mirrorCanonicalRecordToB(record).catch(() => {});
        }
        // On a fresh write (`deduped: false`), safeRetain()'s own `result.id`
        // already equals computeDedupKey(record) — hindsight-provider.ts's
        // retain() returns `{ id: dedupKey, deduped: false }` on that exact
        // branch. Using it directly (an adversarial audit flagged an earlier
        // version that recomputed the hash here) means this line adds zero
        // extra work to Memory A's write path, gated or not — nothing new is
        // computed at all, only an already-computed value is read.
        if (!result.deduped) newCanonicalRecordIds.push(result.id);
      }
    } catch (err) {
      // safeRetain only re-throws WriteGateError (a caller bug in the
      // records built above, not a transient outage) — log and continue
      // with the rest rather than losing every remaining record over one.
      logger.warn({ err, memoryType: record.memoryType }, "retainRunOutputs: record rejected by write gate");
    }
  }

  // SESSION_MEMORY_TRACE — fire-and-forget, self-guarding, same shape as
  // every other Memory Lab hook in this file.
  void recordRetainTrace({ runId: input.runId, newCanonicalRecordIds, attemptedCount: records.length, retainedCount: retained }).catch(() => {});

  return { attempted: records.length, retained };
}
