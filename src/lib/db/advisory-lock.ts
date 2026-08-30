import { prisma } from "./prisma";
import { logger } from "@/lib/utils/logger";

/**
 * Postgres session-level advisory locks.
 *
 * The memory bank had no locking of any kind — no mutex, no advisory lock, no
 * marker row. An administrative rebuild deletes the bank and repopulates it
 * while a research run may be reading from it at start and writing at end, and
 * a second rebuild may be doing the same thing. That produced a real incident:
 * a rebuild aborted mid-write with a TimeoutError because a run and a second
 * rebuild were hitting the same instance, and left the bank deleted and only
 * partially repopulated, with no resume point and nothing recording that the
 * bank was incomplete. `computeSyncStatus` compares Postgres to Postgres, so
 * it still reported SYNC_CLEAN.
 *
 * Advisory locks are the right primitive here: they need no new table, no new
 * infrastructure, and they are released automatically if the process dies —
 * which is exactly the failure that left the bank wedged.
 *
 * They are SESSION-scoped, and Prisma pools connections, so a lock taken on
 * one pooled connection is not necessarily released on the same one. For the
 * long, single-purpose operations this guards (a rebuild is a script, start to
 * finish) that is acceptable; do not reach for this inside request handlers.
 */

/** Stable 64-bit key from a name, so callers name a lock rather than a number. */
function lockKey(name: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const ch of name) {
    h ^= BigInt(ch.codePointAt(0) ?? 0);
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  // Postgres advisory locks take a signed bigint.
  return BigInt.asIntN(64, h);
}

/**
 * Runs `fn` holding an exclusive advisory lock, or throws if another holder
 * has it.
 *
 * Deliberately non-blocking: a second rebuild should fail immediately and say
 * so, not queue up behind the first and then run against a bank the first one
 * just rewrote.
 */
/**
 * Locks held by THIS process.
 *
 * Postgres advisory locks are re-entrant within a session: calling
 * pg_try_advisory_lock twice on the same key from the same session succeeds
 * both times and increments a counter. Prisma pools connections, so two calls
 * in one process may or may not share a session — meaning the Postgres lock
 * alone gives no intra-process guarantee at all, only an unpredictable one.
 *
 * A test caught this: the nested acquisition in "refuses a second holder"
 * succeeded, against an implementation whose own docstring promised exclusion.
 * The Postgres lock is still what excludes other *processes*; this set is what
 * makes the promise true inside one.
 */
const heldLocally = new Set<string>();

/**
 * Locks this process took and could not prove it gave back.
 *
 * `pg_advisory_unlock` does not raise when the session does not hold the lock —
 * it RETURNS FALSE. The release used to discard that boolean, so the one
 * failure mode this design actually has looked exactly like success: Prisma
 * pools connections, the unlock ran on a connection that never took the lock,
 * the query succeeded, the catch never fired, `heldLocally` was already
 * cleared, and the lock stayed held on the original pooled connection until
 * that connection closed.
 *
 * The next acquisition of the same name in the same process then failed with
 * "held by another process" — about a lock held by this one. That sentence
 * sends whoever reads it looking for a second rebuild that does not exist.
 * Recording the orphan is what lets the second message tell the truth.
 */
const orphanedLocks = new Set<string>();

export async function withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (heldLocally.has(name)) {
    throw new Error(
      `advisory lock "${name}" is already held by this process — refusing to proceed. ` +
        `A concurrent operation on the same resource is what leaves it half-written.`,
    );
  }

  const key = lockKey(name);
  const [{ locked }] = await prisma.$queryRaw<{ locked: boolean }[]>`
    SELECT pg_try_advisory_lock(${key}::bigint) AS locked
  `;
  if (!locked) {
    throw new Error(
      orphanedLocks.has(name)
        ? `advisory lock "${name}" could not be taken, and THIS process previously failed to release it ` +
          `(pg_advisory_unlock returned false — the unlock ran on a different pooled connection than the ` +
          `acquire). The holder is almost certainly this process's own orphaned connection, not a second ` +
          `operation. Restart the process to drop it; do not go looking for a concurrent rebuild.`
        : `advisory lock "${name}" is held by another process — refusing to proceed. ` +
          `A concurrent operation on the same resource is what leaves it half-written.`,
    );
  }

  heldLocally.add(name);
  orphanedLocks.delete(name);
  try {
    return await fn();
  } finally {
    heldLocally.delete(name);
    try {
      // Read the result. `pg_advisory_unlock` returns false rather than raising
      // when the session issuing it is not the session holding the lock, which
      // is the normal outcome whenever Prisma hands this query a different
      // pooled connection than the acquire got. Discarding the boolean made
      // that indistinguishable from a clean release.
      const [{ released }] = await prisma.$queryRaw<{ released: boolean }[]>`
        SELECT pg_advisory_unlock(${key}::bigint) AS released
      `;
      if (!released) {
        orphanedLocks.add(name);
        logger.error(
          { name },
          "advisory lock NOT released: pg_advisory_unlock returned false, meaning this connection does not " +
            "hold it. Prisma pooled the release onto a different connection than the acquire; the lock stays " +
            "held until that connection closes, and the next acquisition in this process will fail.",
        );
      }
    } catch (err) {
      // The lock is session-scoped and will be released when the connection
      // closes, so this is not fatal — but it must not be silent either.
      orphanedLocks.add(name);
      logger.warn({ err: String(err), name }, "failed to release advisory lock");
    }
  }
}

/** For tests: the locks this process failed to prove it released. */
export function _orphanedAdvisoryLocks(): string[] {
  return [...orphanedLocks];
}

/** Lock names in use, so two callers cannot disagree by typo. */
export const LOCKS = {
  memoryBankRebuild: (bankId: string) => `memory-bank-rebuild:${bankId}`,
} as const;
