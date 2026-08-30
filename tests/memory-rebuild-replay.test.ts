import { describe, it, expect, vi } from "vitest";
import { replayRecords } from "../scripts/memory-rebuild";
import { WriteGateError } from "@/lib/research-memory/write-gate";
import { computeDedupKey } from "@/lib/research-memory/dedup";
import type { MemoryRecordInput } from "@/lib/research-memory/types";

/**
 * The rebuild that could never verify itself.
 *
 * The coverage set handed to checkBankCoverage was built from EVERY replayed
 * record, including the ones the write gate deliberately refused — the same
 * rejections the script counts and prints one line earlier as a normal outcome.
 * Every one of them then came back "missing", so a rebuild with rejected > 0
 * printed REBUILD INCOMPLETE and exited 1 over an incompleteness that could
 * never clear. The remedy it printed was "re-run this script to replay; it is
 * idempotent" — and this script begins by deleting the bank.
 *
 * So the failure was not cosmetic: acting on the message it printed destroys
 * and rebuilds a bank, gets the identical verdict, and invites doing it again.
 */

const record = (memoryType: MemoryRecordInput["memoryType"], content: string): MemoryRecordInput => ({
  memoryType,
  content,
  sourceId: `src-${content}`,
});

const gateRejects = (types: string[]) => ({
  retain: vi.fn(async (rec: MemoryRecordInput) => {
    if (types.includes(rec.memoryType)) {
      throw new WriteGateError({ allowed: false, reason: `${rec.memoryType} refused by the write gate` });
    }
    return { deduped: false };
  }),
});

describe("memory-rebuild replay", () => {
  it("does not demand the bank contain records the write gate refused", async () => {
    const replay = [
      record("SOURCE_CLAIM", "a"),
      record("NEGATIVE_EVIDENCE", "b"),
      record("RUN_SUMMARY", "c"),
      record("NEGATIVE_EVIDENCE", "d"),
    ];

    const result = await replayRecords(gateRejects(["NEGATIVE_EVIDENCE"]), replay);

    expect(result.retained).toBe(2);
    expect(result.rejected).toBe(2);
    expect(result.failures).toEqual([]);
    // The whole point: the verification set is what was written, not what was
    // attempted. Four here is the bug — it makes coverage 2/4 forever.
    expect(result.expectedInBank).toHaveLength(2);
    expect(result.expectedInBank).toEqual([
      computeDedupKey(replay[0]),
      computeDedupKey(replay[2]),
    ]);
    expect(result.expectedInBank).not.toContain(computeDedupKey(replay[1]));
  });

  it("a rebuild whose every rejection is a gate rejection verifies as complete", async () => {
    const replay = [record("NEGATIVE_EVIDENCE", "only"), record("RUN_SUMMARY", "kept")];
    const result = await replayRecords(gateRejects(["NEGATIVE_EVIDENCE"]), replay);

    // Simulating checkBankCoverage against a bank holding exactly what was
    // written: `missing` must be empty, or the script exits 1 and tells the
    // operator to delete the bank and try again.
    const inBank = new Set([computeDedupKey(replay[1])]);
    const missing = result.expectedInBank.filter((h) => !inBank.has(h));
    expect(missing).toEqual([]);
  });

  it("keeps going past a non-gate write failure and reports it separately", async () => {
    const replay = [record("RUN_SUMMARY", "first"), record("RUN_SUMMARY", "boom"), record("RUN_SUMMARY", "third")];
    const provider = {
      retain: vi.fn(async (rec: MemoryRecordInput) => {
        if (rec.content === "boom") throw new Error("TimeoutError: connect ETIMEDOUT");
        return { deduped: false };
      }),
    };

    const result = await replayRecords(provider, replay);

    // A TimeoutError used to abort main() outright, leaving the bank deleted
    // and half-repopulated with nothing recording that.
    expect(result.retained).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("ETIMEDOUT");
    // A write that should have happened and did not is reported as a failure,
    // not smuggled into the coverage set as a phantom missing record.
    expect(result.expectedInBank).not.toContain(computeDedupKey(replay[1]));
  });
});
