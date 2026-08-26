/**
 * Builds the durable, machine-readable manifest for frozen memory seed
 * state S0 (2026-08-24) — the pre-V2b baseline research-memory content, at
 * data/research-memory/v2b-seed-s0.json. Run once, immediately after
 * scripts/seed-research-memory.ts against a freshly wiped Hindsight
 * instance (see docs/postmortems/2026-08-24-pilot-v2b-memory-valid.md for
 * why: V2 wrote its own findings back into the same bank it read from,
 * contaminating it for any future memory-on comparison).
 *
 * Ground truth for "what was seeded" comes from the SAME pure builder
 * functions the seed script itself uses (buildRunSummaryRecords(),
 * buildRunOutputRecords() + buildV1bFindingsInput()) — not from querying
 * Hindsight after the fact, which would only prove what Hindsight's own
 * (LLM-based, occasionally lossy — see the V2 metadata-mislabeling
 * finding) extraction pipeline echoes back, not what was actually intended.
 * contentHash is computed directly from these original input strings.
 *
 * Cross-checked against CanonicalMemoryRecord (Fix B) by dedupHash: every
 * reconstructed record must have a matching canonical row, and the total
 * counts must match exactly. Either mismatch is a hard failure — this
 * script refuses to emit a manifest it cannot vouch for.
 *
 * Run: pnpm tsx scripts/generate-s0-manifest.ts
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { prisma } from "../src/lib/db/prisma";
import { computeDedupKey, type MemoryRecordInput } from "../src/lib/research-memory";
import { buildRunOutputRecords } from "../src/lib/research-memory/pipeline-bridge";
import { buildRunSummaryRecords, buildV1bFindingsInput } from "./seed-research-memory";

const MANIFEST_PATH = "data/research-memory/v2b-seed-s0.json";
const SEED_VERSION = "s0-2026-08-24";

interface ManifestEntry {
  memoryId: string; // = dedupHash — this provider's stable record identity (see hindsight-provider.ts)
  memoryType: string;
  epistemicStatus: string | null;
  sourceType: string | null;
  sourceId: string | null;
  sourceUrl: string | null;
  runId: string | null;
  provenance: string | null;
  contentHash: string; // sha256 of the exact original content string, independent of Hindsight's own echo
  contentPreview: string; // first 120 chars, for human sanity-checking the manifest without a DB round-trip
}

async function main() {
  const reconstructed: MemoryRecordInput[] = [...buildRunSummaryRecords(), ...buildRunOutputRecords(await buildV1bFindingsInput())];

  const canonicalRows = await prisma.canonicalMemoryRecord.findMany();
  const canonicalByHash = new Map(canonicalRows.map((r) => [r.dedupHash, r]));

  const entries: ManifestEntry[] = [];
  const missing: string[] = [];
  for (const record of reconstructed) {
    const dedupHash = computeDedupKey(record);
    const canonical = canonicalByHash.get(dedupHash);
    if (!canonical) {
      missing.push(`${record.memoryType} (runId=${record.runId ?? "none"}): ${record.content.slice(0, 60)}...`);
      continue;
    }
    entries.push({
      memoryId: dedupHash,
      memoryType: canonical.memoryType,
      epistemicStatus: canonical.epistemicStatus,
      sourceType: canonical.sourceType,
      sourceId: canonical.sourceId,
      sourceUrl: canonical.sourceUrl,
      runId: canonical.runId,
      provenance: canonical.provenance,
      contentHash: createHash("sha256").update(record.content).digest("hex"),
      contentPreview: record.content.slice(0, 120),
    });
  }

  if (missing.length > 0) {
    console.error(`REFUSING TO WRITE MANIFEST: ${missing.length} reconstructed record(s) have no matching CanonicalMemoryRecord row:`);
    for (const m of missing) console.error(`  - ${m}`);
    process.exit(1);
  }
  if (canonicalRows.length !== reconstructed.length) {
    console.error(
      `REFUSING TO WRITE MANIFEST: CanonicalMemoryRecord has ${canonicalRows.length} row(s) but only ${reconstructed.length} were reconstructed from the known seed definition — the table has extra, unaccounted-for rows (possible contamination). Investigate before proceeding.`,
    );
    process.exit(1);
  }

  entries.sort((a, b) => a.memoryId.localeCompare(b.memoryId));
  const seedContentHash = createHash("sha256").update(JSON.stringify(entries.map((e) => [e.memoryId, e.contentHash]))).digest("hex");

  const manifest = {
    SEED_VERSION,
    SEED_RECORD_COUNT: entries.length,
    SEED_CONTENT_HASH: seedContentHash,
    generatedAt: new Date().toISOString(),
    description:
      "Frozen pre-V2b research-memory seed state (S0): V0/V1/V1b RUN_SUMMARY + V1b's real FINAL_HYPOTHESIS/VERIFIED_EVIDENCE/NEGATIVE_EVIDENCE/OPEN_QUESTION, written to a Hindsight instance wiped clean of V2's contamination (docker-compose.memory.yml, data/hindsight/ recreated empty, then scripts/seed-research-memory.ts re-run). Identical in content definition to the seed used before pilot V2 — same source data, same filter logic, same 28 records.",
    byMemoryType: countByField(entries, "memoryType"),
    records: entries,
  };

  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  console.log(`Wrote ${MANIFEST_PATH}: ${entries.length} records, SEED_CONTENT_HASH=${seedContentHash.slice(0, 16)}...`);
  console.log("By memoryType:", manifest.byMemoryType);
}

function countByField<T>(items: T[], field: keyof T): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = String(item[field]);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

main()
  .catch((e) => {
    console.error("ERROR", e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
