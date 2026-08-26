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

export function validateWriteGate(record: MemoryRecordInput): WriteGateResult {
  if (!ALL_MEMORY_TYPES.includes(record.memoryType)) {
    return { allowed: false, reason: `memoryType "${record.memoryType}" is not in the write-gate allowlist` };
  }
  if (!record.content || record.content.trim().length === 0) {
    return { allowed: false, reason: "content is required and cannot be empty" };
  }
  if (record.memoryType === "REJECTED_HYPOTHESIS" && !record.rejectionReason?.trim()) {
    return { allowed: false, reason: "REJECTED_HYPOTHESIS requires a non-empty rejectionReason" };
  }
  if (record.memoryType === "AAMR_VALID_RESULT" && !record.provenance?.trim()) {
    return {
      allowed: false,
      reason: "AAMR_VALID_RESULT requires explicit provenance — it must be a deliberate import, never an automatic write",
    };
  }
  return { allowed: true };
}
