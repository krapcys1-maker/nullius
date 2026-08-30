/**
 * Creates PROJECT_MEMORY_SNAPSHOT_V1 (or a caller-given id) — an immutable,
 * point-in-time export of Memory A's canonical knowledge
 * (CanonicalMemoryRecord), read-only with respect to that table. See
 * docs/memory-lab/SNAPSHOT_PROTOCOL.md.
 *
 * Usage:
 *   pnpm tsx scripts/memory-lab-create-snapshot.ts [snapshotId] [--label=<text>]
 *
 * $0 — pure Postgres read + write to Memory Lab's own tables, no LLM call,
 * no Hindsight call.
 */
import "dotenv/config";
import { execSync } from "node:child_process";
import { createSnapshot, validateSnapshotIntegrity } from "../src/lib/memory-lab/snapshot";
import { prisma } from "../src/lib/db/prisma";

function currentGitCommit(): string | undefined {
  try {
    return execSync("git rev-parse HEAD", { cwd: __dirname, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const snapshotId = args.find((a) => !a.startsWith("--"));
  const labelArg = args.find((a) => a.startsWith("--label="));
  const label = labelArg?.slice("--label=".length);

  const manifest = await createSnapshot({
    snapshotId,
    label,
    sourceCommit: currentGitCommit(),
  });

  console.log("[snapshot] created:", JSON.stringify(manifest, null, 2));

  const integrity = await validateSnapshotIntegrity(manifest.snapshotId);
  console.log("[snapshot] integrity check:", JSON.stringify(integrity, null, 2));
  if (!integrity.ok) {
    console.error("[snapshot] INTEGRITY CHECK FAILED — see issues above.");
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error("[memory-lab-create-snapshot] ERROR", e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
