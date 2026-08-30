import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * The release that could not fail, and therefore never reported failing.
 *
 * `pg_advisory_unlock` does not raise when the session issuing it does not hold
 * the lock — it RETURNS FALSE. The release discarded that boolean, so the one
 * failure this design actually has looked exactly like success: Prisma pools
 * connections, the unlock ran on a connection that never took the lock, the
 * query succeeded, the catch never fired, `heldLocally` was already cleared,
 * and the lock stayed held on the original connection until it closed.
 *
 * The next acquisition of that name in the same process then failed with "held
 * by another process" — about a lock held by this one, sending whoever read it
 * looking for a concurrent rebuild that does not exist. That matters here:
 * the operation this guards deletes a memory bank before repopulating it.
 *
 * Postgres cannot be made to return false on demand, so the SQL layer is mocked
 * — the real-database exclusion properties are covered by
 * tests/advisory-lock.test.ts, which is not mocked.
 */

const { queryRaw, loggedErrors, loggedWarnings } = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  loggedErrors: [] as unknown[],
  loggedWarnings: [] as unknown[],
}));

vi.mock("@/lib/db/prisma", () => ({ prisma: { $queryRaw: queryRaw } }));
vi.mock("@/lib/utils/logger", () => ({
  logger: {
    error: (...args: unknown[]) => loggedErrors.push(args),
    warn: (...args: unknown[]) => loggedWarnings.push(args),
    info: () => {},
    debug: () => {},
  },
}));

import { withAdvisoryLock, _orphanedAdvisoryLocks } from "@/lib/db/advisory-lock";

/** Acquire succeeds; the unlock reports it released nothing. */
function acquireOkReleaseFalse() {
  let call = 0;
  queryRaw.mockImplementation(async () => {
    call++;
    return call === 1 ? [{ locked: true }] : [{ released: false }];
  });
}

describe("advisory lock release", () => {
  beforeEach(() => {
    queryRaw.mockReset();
    loggedErrors.length = 0;
    loggedWarnings.length = 0;
  });

  it("logs an error when pg_advisory_unlock returns false instead of treating it as released", async () => {
    acquireOkReleaseFalse();

    await expect(withAdvisoryLock("test:unlock-false", async () => "body ran")).resolves.toBe("body ran");

    // The lock is still held on some pooled connection. Nothing else in the
    // system will ever say so.
    expect(loggedErrors).toHaveLength(1);
    expect(JSON.stringify(loggedErrors[0])).toMatch(/NOT released/);
    expect(_orphanedAdvisoryLocks()).toContain("test:unlock-false");
  });

  it("names the real holder when the next acquisition of an orphaned lock fails", async () => {
    acquireOkReleaseFalse();
    await withAdvisoryLock("test:orphan-message", async () => "first");

    // Second attempt: Postgres refuses, because this process's own earlier
    // connection still holds it.
    queryRaw.mockImplementation(async () => [{ locked: false }]);
    const err = (await withAdvisoryLock("test:orphan-message", async () => "second").catch((e) => e)) as Error;

    expect(err).toBeInstanceOf(Error);
    // The old message blamed "another process" — the single most misleading
    // thing it could say about a lock this process is holding.
    expect(err.message).toMatch(/THIS process previously failed to release it/);
    expect(err.message).toMatch(/different pooled connection/);
  });

  it("does not report an orphan when the unlock actually released the lock", async () => {
    let call = 0;
    queryRaw.mockImplementation(async () => {
      call++;
      return call === 1 ? [{ locked: true }] : [{ released: true }];
    });

    await withAdvisoryLock("test:unlock-true", async () => "ok");

    expect(loggedErrors).toHaveLength(0);
    expect(_orphanedAdvisoryLocks()).not.toContain("test:unlock-true");
  });

  it("clears the orphan mark once the name is successfully acquired again", async () => {
    acquireOkReleaseFalse();
    await withAdvisoryLock("test:orphan-cleared", async () => "first");
    expect(_orphanedAdvisoryLocks()).toContain("test:orphan-cleared");

    let call = 0;
    queryRaw.mockImplementation(async () => {
      call++;
      return call === 1 ? [{ locked: true }] : [{ released: true }];
    });
    await withAdvisoryLock("test:orphan-cleared", async () => "second");

    expect(_orphanedAdvisoryLocks()).not.toContain("test:orphan-cleared");
  });
});
