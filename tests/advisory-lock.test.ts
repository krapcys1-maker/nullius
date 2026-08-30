import { describe, it, expect } from "vitest";
import { withAdvisoryLock, LOCKS } from "@/lib/db/advisory-lock";

/**
 * The memory bank had no locking of any kind — no mutex, no advisory lock, no
 * marker row — while an administrative rebuild deletes the bank and
 * repopulates it. A rebuild once aborted mid-write with a TimeoutError because
 * a research run and a second rebuild were hitting the same instance, and left
 * the bank deleted and partially repopulated with no resume point. Nothing
 * detected it: computeSyncStatus compares Postgres to Postgres and still
 * reported SYNC_CLEAN.
 *
 * These run against the real database, because a mocked lock proves nothing
 * about mutual exclusion.
 */
describe("advisory lock", () => {
  it("runs the body and returns its value", async () => {
    const out = await withAdvisoryLock("test:basic", async () => "done");
    expect(out).toBe("done");
  });

  it("refuses a second holder while the first is inside", async () => {
    let inner: unknown = "not attempted";

    await withAdvisoryLock("test:exclusive", async () => {
      // A second rebuild must fail immediately and say so, not queue behind
      // the first and then run against a bank the first one just rewrote.
      inner = await withAdvisoryLock("test:exclusive", async () => "should not run").catch((e) => e);
    });

    expect(inner).toBeInstanceOf(Error);
    expect((inner as Error).message).toMatch(/already held by this process|held by another process/);
  });

  it("releases the lock when the body throws, so a failed rebuild does not wedge the next one", async () => {
    await expect(
      withAdvisoryLock("test:release-on-throw", async () => {
        throw new Error("rebuild blew up");
      }),
    ).rejects.toThrow("rebuild blew up");

    // The whole point: the next attempt must be able to acquire it.
    await expect(withAdvisoryLock("test:release-on-throw", async () => "recovered")).resolves.toBe("recovered");
  });

  it("gives different names different locks", async () => {
    const out = await withAdvisoryLock("test:name-a", async () =>
      withAdvisoryLock("test:name-b", async () => "both held"),
    );
    expect(out).toBe("both held");
  });

  it("names the rebuild lock per bank, so two banks can rebuild independently", async () => {
    expect(LOCKS.memoryBankRebuild("researchos")).not.toBe(LOCKS.memoryBankRebuild("researchos_memlab_b0"));

    const out = await withAdvisoryLock(LOCKS.memoryBankRebuild("bank-x"), async () =>
      withAdvisoryLock(LOCKS.memoryBankRebuild("bank-y"), async () => "independent"),
    );
    expect(out).toBe("independent");
  });
});
