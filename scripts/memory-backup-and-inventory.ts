/**
 * Read-only: exports every memory from every Hindsight bank to disk and
 * reports what is in them, broken down by the tags ResearchOS writes.
 *
 * Runs BEFORE any destructive memory operation. Hindsight exposes no
 * per-memory DELETE (only PATCH, and DELETE of a whole bank), so repairing
 * mislabelled records means deleting and rebuilding the bank — which is
 * unrecoverable without this export.
 *
 * Usage: pnpm tsx scripts/memory-backup-and-inventory.ts [outDir]
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.RESEARCH_MEMORY_BASE_URL ?? "http://localhost:8888";
const API = "/v1/default";
const PAGE = 200;

interface Memory {
  id: string;
  text: string;
  tags: string[];
  date?: string;
  state?: string;
  [k: string]: unknown;
}

async function listAll(bankId: string): Promise<Memory[]> {
  const out: Memory[] = [];
  let offset = 0;
  for (;;) {
    const url = `${BASE}${API}/banks/${encodeURIComponent(bankId)}/memories/list?limit=${PAGE}&offset=${offset}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`list ${bankId} @${offset}: HTTP ${res.status}`);
    const body = (await res.json()) as { items?: Memory[] };
    const items = body.items ?? [];
    out.push(...items);
    if (items.length < PAGE) break;
    offset += PAGE;
    if (offset > 20_000) throw new Error("refusing to page past 20k — something is wrong");
  }
  return out;
}

function tagValue(m: Memory, prefix: string): string {
  const t = (m.tags ?? []).find((x) => x.startsWith(`${prefix}:`));
  return t ? t.slice(prefix.length + 1) : "(none)";
}

function tally(items: Memory[], prefix: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of items) {
    const v = tagValue(m, prefix);
    out[v] = (out[v] ?? 0) + 1;
  }
  return out;
}

async function main() {
  const outDir = process.argv[2] ?? "data/research-memory/backups";
  mkdirSync(outDir, { recursive: true });

  const banksRes = await fetch(`${BASE}${API}/banks`);
  const { banks } = (await banksRes.json()) as { banks: { bank_id: string; fact_count: number }[] };

  const manifest: unknown[] = [];
  for (const b of banks) {
    const items = await listAll(b.bank_id);
    const file = join(outDir, `${b.bank_id}.json`);
    writeFileSync(file, JSON.stringify({ bankId: b.bank_id, exportedCount: items.length, items }, null, 2), "utf-8");

    const byType = tally(items, "memoryType");
    const byNamespace = tally(items, "namespace");
    const byRun = tally(items, "runId");

    console.log("=".repeat(70));
    console.log(`BANK ${b.bank_id}`);
    console.log(`  reported fact_count: ${b.fact_count} | exported memories: ${items.length}`);
    console.log(`  by memoryType: ${JSON.stringify(byType)}`);
    console.log(`  by namespace : ${JSON.stringify(byNamespace)}`);
    console.log(`  distinct runIds: ${Object.keys(byRun).length}`);
    console.log(`  -> ${file}`);

    // The specific poison: NEGATIVE_EVIDENCE records. Every one of them came
    // from an `unsupported` verdict, because the database has never contained
    // a single `contradicts` row.
    const negatives = items.filter((m) => tagValue(m, "memoryType") === "NEGATIVE_EVIDENCE");
    console.log(`  NEGATIVE_EVIDENCE records (all mislabelled — 0 contradicts exist): ${negatives.length}`);
    for (const n of negatives.slice(0, 3)) console.log(`     e.g. "${n.text.slice(0, 100).replace(/\s+/g, " ")}"`);

    manifest.push({ bankId: b.bank_id, exported: items.length, byType, byNamespace, negatives: negatives.length });
  }

  const manifestFile = join(outDir, "manifest.json");
  writeFileSync(manifestFile, JSON.stringify({ takenAt: null, base: BASE, banks: manifest }, null, 2), "utf-8");
  console.log("\nmanifest ->", manifestFile);
}

main().catch((e) => {
  console.error("BACKUP FAILED — do not proceed with any destructive step:", e?.message ?? e);
  process.exit(1);
});
