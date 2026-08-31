/**
 * Pre-spend gate: everything that must be true before a paid run is launched.
 *
 * Written after a free check found that the next paid run would have died on
 * its first statement. Every `scripts/start-arr-*.ts` hardcodes a PROJECT_ID
 * and passes it straight to createRun without creating it; that project no
 * longer exists, so the insert would have failed on a foreign key. The run
 * would have been launched, charged nothing, and produced a stack trace — but
 * the same class of prerequisite (a dead provider key, a stale worker, an
 * unapplied migration) fails *after* money is spent, not before.
 *
 * Rules this file follows, because they are the ones this project keeps
 * breaking:
 *   - No check may pass by finding nothing. A zero is reported as a zero and
 *     fails, never as "clean".
 *   - Every check states what it actually verified, so a green line cannot be
 *     read as a stronger guarantee than it is.
 *   - Exit code is non-zero if ANY check fails. A summary line is not enough:
 *     the caller must be able to gate on this.
 *
 * Makes no model calls and spends nothing.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";
import { env, hasActiveProviderKey, isMemoryEnabled } from "@/lib/utils/env";

type Level = "PASS" | "FAIL" | "WARN";
const results: { level: Level; name: string; detail: string }[] = [];

function record(level: Level, name: string, detail: string) {
  results.push({ level, name, detail });
}

async function checkDatabase() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    record("PASS", "database", "reachable");
  } catch (err) {
    record("FAIL", "database", `unreachable: ${String(err).slice(0, 120)}`);
  }
}

/**
 * Redis and Hindsight, checked because this gate once reported 8/8 while
 * neither was reachable.
 *
 * It queried Postgres and inferred the rest. Minutes later Docker Desktop
 * stopped, and the gate would still have said "prerequisites hold" — a run
 * created in Postgres with no queue to carry it just sits there, and the
 * failure looks like a stalled pipeline rather than a stopped container.
 *
 * A gate that passes because it did not look is the defect this whole file
 * exists to catch, committed by the file itself. Both are hard requirements
 * with memory on: no Redis means the job is never claimed, no Hindsight means
 * recall and retain cannot run.
 */
async function checkTcp(name: string, host: string, port: number, why: string) {
  const net = await import("node:net");
  const ok = await new Promise<boolean>((resolve) => {
    const sock = new net.Socket();
    const done = (v: boolean) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(4000);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
    sock.connect(port, host);
  });
  record(ok ? "PASS" : "FAIL", name, ok ? `${host}:${port} reachable` : `${host}:${port} REFUSED — ${why}`);
}

async function checkQueueAndMemory() {
  // REDIS_URL is optional in the schema, and an absent one is not a passing
  // state: the queue is where the job lives. Say so rather than crashing on
  // `new URL(undefined)`, which would surface as a broken gate rather than as
  // a missing prerequisite.
  const redisUrl = env().REDIS_URL;
  if (!redisUrl) {
    record("FAIL", "redis", "REDIS_URL is not set — the job would be created and never claimed");
  } else {
    const redis = new URL(redisUrl);
    await checkTcp("redis", redis.hostname, Number(redis.port || 6379), "the job would be created and never claimed");
  }

  if (!isMemoryEnabled()) {
    record("WARN", "hindsight", "research memory is DISABLED — every run starts from zero");
    return;
  }
  const hs = new URL(env().HINDSIGHT_BASE_URL);
  await checkTcp("hindsight", hs.hostname, Number(hs.port || 80), "memory is enabled but recall and retain cannot run");
}

async function checkMigrations() {
  try {
    const rows = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "_prisma_migrations" WHERE finished_at IS NULL
    `;
    const pending = Number(rows[0]?.n ?? 0);
    if (pending > 0) record("FAIL", "migrations", `${pending} migration(s) started but never finished`);
    else record("PASS", "migrations", "no unfinished migrations");
  } catch (err) {
    record("FAIL", "migrations", `could not read migration table: ${String(err).slice(0, 100)}`);
  }
}

/**
 * The check that prompted this file. A hardcoded id that no longer resolves is
 * indistinguishable from a correct one until the insert runs.
 */
async function checkRunOwner(userId: string, projectId: string) {
  const [user, project] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } }),
    prisma.project.findUnique({ where: { id: projectId }, select: { id: true, title: true, userId: true } }),
  ]);

  if (!user) record("FAIL", "run owner", `user ${userId} does not exist — createRun would fail on a foreign key`);
  else record("PASS", "run owner", `user ${userId} exists (${user.email})`);

  if (!project) {
    record("FAIL", "run project", `project ${projectId} does not exist — createRun would fail on a foreign key`);
  } else if (project.userId !== userId) {
    record("FAIL", "run project", `project ${projectId} exists but belongs to ${project.userId}, not ${userId}`);
  } else {
    record("PASS", "run project", `project ${projectId} exists ("${project.title}") and belongs to that user`);
  }
}

function checkProviderKey() {
  if (!hasActiveProviderKey()) {
    record("FAIL", "provider key", `no usable key for LLM_PROVIDER=${env().LLM_PROVIDER}`);
    return;
  }
  record("PASS", "provider key", `a key is present for LLM_PROVIDER=${env().LLM_PROVIDER}`);
}

/**
 * A worker that started before the last source change is running the old code.
 * This has already cost this project a full measurement cycle: six stale
 * generations were live at once, a job was claimed by a pre-fix worker, and
 * the fix looked like it had not worked.
 */
async function checkWorkerFreshness() {
  const cutoffMs = env().RESEARCH_STALE_SESSION_AGE_MS;
  const stale = await prisma.agentSession.count({
    where: { status: "active", updatedAt: { lt: new Date(Date.now() - cutoffMs) } },
  });
  if (stale > 0) {
    record("WARN", "sessions", `${stale} session(s) marked active but not updated in ${cutoffMs}ms — likely a dead worker`);
  } else {
    record("PASS", "sessions", `no active session is older than ${cutoffMs}ms`);
  }

  const running = await prisma.researchRun.count({ where: { status: { in: ["running", "queued"] } } });
  if (running > 0) {
    record("WARN", "in-flight runs", `${running} run(s) are queued or running; a new run competes with them for the worker`);
  } else {
    record("PASS", "in-flight runs", "nothing queued or running");
  }
}

async function checkGithubToken() {
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!token.trim()) {
    record("FAIL", "github token", "GITHUB_TOKEN is empty — code inspection is what raises evidence above REPO_CLAIM");
    return;
  }
  // Shape only. Never print the token, and never print a prefix long enough to
  // be useful: a previous session leaked most of one into a transcript.
  const shape = /^github_pat_/.test(token) ? "fine-grained (github_pat_)" : /^ghp_/.test(token) ? "classic (ghp_)" : "unrecognised prefix";
  record(shape === "unrecognised prefix" ? "WARN" : "PASS", "github token", `present, ${token.length} chars, ${shape}`);
}

async function main() {
  const userId = process.argv[2];
  const projectId = process.argv[3];

  await checkDatabase();
  await checkQueueAndMemory();
  await checkMigrations();
  checkProviderKey();
  await checkGithubToken();
  await checkWorkerFreshness();

  if (userId && projectId) {
    await checkRunOwner(userId, projectId);
  } else {
    // Not knowing which run we are gating is itself a failure. Reporting
    // "all clear" without having checked the owner would be exactly the
    // vacuous pass this file exists to prevent.
    record(
      "FAIL",
      "run owner",
      "no userId/projectId given — pass them as argv[2] and argv[3]; without them this gate proves nothing about the run you are about to launch",
    );
  }

  console.log("\n=== PRE-SPEND GATE ===");
  for (const r of results) {
    const mark = r.level === "PASS" ? "ok  " : r.level === "WARN" ? "WARN" : "FAIL";
    console.log(`  [${mark}] ${r.name.padEnd(16)} ${r.detail}`);
  }

  const failed = results.filter((r) => r.level === "FAIL");
  const warned = results.filter((r) => r.level === "WARN");
  console.log(
    `\n${results.length} checks: ${results.length - failed.length - warned.length} pass, ${warned.length} warn, ${failed.length} fail`,
  );

  if (failed.length > 0) {
    console.log("\nDO NOT LAUNCH. Fix the FAIL lines above first.");
    await prisma.$disconnect();
    process.exit(1);
  }
  console.log("\nPrerequisites hold. This gate checks that a run CAN start; it says nothing about whether it will produce good evidence.");
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("PREFLIGHT ITSELF FAILED:", err);
  await prisma.$disconnect();
  process.exit(2);
});
