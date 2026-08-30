import { ALL_MEMORY_TYPES, type MemoryRecordInput } from "./types";

/**
 * Write gate — what's allowed into persistent memory (spec §13).
 *
 * Allowed: verified evidence, verified negative evidence, final hypotheses
 * that survived critique/ranking, rejected hypotheses with an explicit
 * reason, open questions from a finished run, a final run summary, and
 * explicitly-imported AAMR results.
 *
 * Never auto-written: raw SourceDocuments, pre-verification Evidence,
 * every GenerationAgent draft, reasoning traces, chain-of-thought,
 * intermediate anything.
 *
 * This function does *structural* validation only (is this record complete
 * enough to be the category it claims to be). It cannot verify *semantic*
 * claims like "this hypothesis actually passed ranking" — that's the
 * caller's responsibility once this is wired into agent code. Documented
 * explicitly rather than silently assumed, since the gate can't see
 * ResearchOS's Prisma state (Hindsight doesn't know about Postgres).
 */
export interface WriteGateResult {
  allowed: boolean;
  reason?: string;
}

export class WriteGateError extends Error {
  constructor(public readonly gateResult: WriteGateResult) {
    super(`Research memory write gate rejected record: ${gateResult.reason}`);
  }
}

/**
 * The classes that mean somebody checked, as opposed to somebody said. Read
 * straight off the evidence ladder in docs/EVIDENCE_CLASSES.md: everything at
 * or above EXTERNAL_MEASURED rests on an artifact a third party can re-open —
 * a file and line, an eval script and its results, a measurement. REPO_CLAIM
 * and PAPER_CLAIM rest on the source's own description of itself.
 */
const VERIFYING_CLASSES = new Set<string>([
  "CODE_VERIFIED",
  "REPO_ARTIFACT_VERIFIED",
  "EXTERNAL_MEASURED",
  "AAMR_MEASURED",
]);

export function validateWriteGate(record: MemoryRecordInput): WriteGateResult {
  if (!ALL_MEMORY_TYPES.includes(record.memoryType)) {
    return { allowed: false, reason: `memoryType "${record.memoryType}" is not in the write-gate allowlist` };
  }
  if (!record.content || record.content.trim().length === 0) {
    return { allowed: false, reason: "content is required and cannot be empty" };
  }
  // A bucket named VERIFIED_EVIDENCE must contain verified evidence.
  //
  // Audited 2026-08-26, by reading the rows rather than counting them: all 77
  // VERIFIED_EVIDENCE records in the production bank carried an epistemic
  // class that is not a verification — 55 PAPER_CLAIM, 22 REPO_CLAIM, zero
  // CODE_VERIFIED, zero EXTERNAL_MEASURED. Every one of them was a paper's own
  // abstract or a repository's own README, and every run since has been handed
  // them under the prompt heading "PRIOR VERIFIED RESEARCH MEMORY".
  //
  // The same run that wrote "Memory entries store event_time and
  // transaction_time per fact" as VERIFIED_EVIDENCE also wrote, as an open
  // question, "does that repository actually implement this or only document
  // it?" — the claim went in the verified bucket, the doubt went next to it.
  //
  // A repo claim is not worthless; it belongs in memory. It belongs as what it
  // is. This does not delete the class, it stops it wearing the wrong label.
  if (record.memoryType === "VERIFIED_EVIDENCE" && !VERIFYING_CLASSES.has(record.epistemicStatus ?? "")) {
    return {
      allowed: false,
      reason:
        `VERIFIED_EVIDENCE requires an epistemic class that actually verifies ` +
        `(${[...VERIFYING_CLASSES].join(", ")}); got "${record.epistemicStatus ?? "none"}". ` +
        `A source describing itself is a claim — store it as OPEN_QUESTION or with an honest class.`,
    };
  }
  // A bucket named NEGATIVE_EVIDENCE must contain evidence, by the same rule
  // and for a stronger reason than VERIFIED_EVIDENCE above.
  //
  // Until now this bucket asked only for a reopenCondition, so a refutation
  // resting on nothing but an unread abstract (PAPER_CLAIM) or a README
  // (REPO_CLAIM) was stored as NEGATIVE_EVIDENCE and handed to every later run
  // under the prompt heading "PRIOR NEGATIVE RESULTS" — the strongest
  // suppression signal in the block. The asymmetry matters: a wrong positive
  // costs a run that checks and finds nothing, while a wrong negative stops
  // the check from ever being made again. The cheaper error is the one that
  // gets looked at.
  //
  // A sourced-but-unverified refutation is not deleted, it is relabelled:
  // pipeline-bridge.ts routes it to SOURCE_CLAIM, the same destination the
  // positive side already uses for "a source says so, nobody checked".
  if (record.memoryType === "NEGATIVE_EVIDENCE" && !VERIFYING_CLASSES.has(record.epistemicStatus ?? "")) {
    return {
      allowed: false,
      reason:
        `NEGATIVE_EVIDENCE requires an epistemic class that actually verifies ` +
        `(${[...VERIFYING_CLASSES].join(", ")}); got "${record.epistemicStatus ?? "none"}". ` +
        `A source arguing against a claim is a claim — store it as SOURCE_CLAIM or OPEN_QUESTION. ` +
        `A negative that nobody checked suppresses future work on the strength of an assertion.`,
    };
  }
  if (record.memoryType === "REJECTED_HYPOTHESIS" && !record.rejectionReason?.trim()) {
    return { allowed: false, reason: "REJECTED_HYPOTHESIS requires a non-empty rejectionReason" };
  }
  // A negative without a way out is a dead end for every run that recalls it:
  // "this was tried and it failed" carries no way to tell whether it is still
  // true. Both negative categories must say what would overturn them.
  //
  // Deliberately symmetric with rejectionReason rather than folded into it.
  // Why something was dropped and what would bring it back are different
  // claims, and a single field would let one silently stand in for the other.
  if (
    (record.memoryType === "NEGATIVE_EVIDENCE" || record.memoryType === "REJECTED_HYPOTHESIS") &&
    !record.reopenCondition?.trim()
  ) {
    return {
      allowed: false,
      reason: `${record.memoryType} requires a non-empty reopenCondition — a negative that cannot be reopened is indistinguishable from a permanent one`,
    };
  }
  if (record.memoryType === "AAMR_VALID_RESULT" && !record.provenance?.trim()) {
    return {
      allowed: false,
      reason: "AAMR_VALID_RESULT requires explicit provenance — it must be a deliberate import, never an automatic write",
    };
  }
  return { allowed: true };
}
