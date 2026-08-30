/**
 * Exports real provider responses out of the ToolCall audit table into a
 * fixture file the test suite can replay offline.
 *
 * Usage: tsx scripts/record-fixtures.ts [outPath]
 *
 * Why this exists: every hypothesis about retrieval behaviour has, until now,
 * cost a 45-minute live run. Twelve such runs surfaced eight defects — roughly
 * one per run, because that is the granularity a run gives you. Meanwhile the
 * database already held 1084 recorded provider responses from runs already
 * paid for, including the HTTP 401s that made two entire runs meaningless
 * without anyone noticing.
 *
 * Replaying those makes a retrieval hypothesis cost milliseconds instead of
 * 45 minutes, which is the only change that actually ends the fix-run-fix
 * loop. runLiteratureRetrieval() calls no model, so it replays exactly.
 *
 * Selection is deliberate, not a bulk dump:
 *  - every distinct failure shape is kept, because those are the recordings
 *    that cannot be produced on demand (an expired token, a rate limit) and
 *    are exactly the ones no test had;
 *  - successful responses are sampled per provider and deduped by query, so
 *    the fixture stays reviewable rather than becoming an opaque blob.
 */
import "dotenv/config";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/lib/db/prisma";

const MAX_OK_PER_PROVIDER = 12;
const MAX_DOCS_PER_RECORDING = 6;

interface Recording {
  tool: string;
  query: string;
  limit: number | null;
  /** "ok" carries documents; "failed" carries a handled provider failure. */
  kind: "ok" | "failed";
  output: unknown;
}

/**
 * Collapses a handled failure to its kind — the HTTP status where there is
 * one, otherwise the leading words of the message with URLs removed. Two
 * recordings sharing a kind exercise the same pipeline path, so keeping both
 * buys nothing.
 */
function failureKind(failures: unknown[]): string {
  const first = failures[0];
  const message =
    first && typeof first === "object" ? String((first as { message?: unknown }).message ?? "") : String(first);
  const status = message.match(/\bHTTP\s+(\d{3})\b/);
  if (status) return `HTTP ${status[1]}`;
  return message.replace(/https?:\/\/\S+/g, "").trim().slice(0, 40).toLowerCase();
}

async function main() {
  const out = process.argv[2] ?? "tests/fixtures/provider-recordings.json";

  const rows = await prisma.toolCall.findMany({
    where: { toolName: { endsWith: ".search" }, NOT: { output: { equals: Prisma.DbNull } } },
    select: { toolName: true, input: true, output: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });

  const failures: Recording[] = [];
  const okByProvider = new Map<string, Recording[]>();
  const seenOk = new Set<string>();
  const seenFailure = new Set<string>();

  for (const r of rows) {
    const input = r.input as { query?: unknown; limit?: unknown } | null;
    const query = typeof input?.query === "string" ? input.query : null;
    if (!query) continue;

    const output = r.output as { failures?: unknown; documents?: unknown } | null;
    const outFailures = Array.isArray(output?.failures) ? output!.failures : [];
    const documents = Array.isArray(output?.documents) ? output!.documents : [];

    if (outFailures.length > 0) {
      // Keyed by the *kind* of failure, not its text: one recording per
      // distinct way a provider can fail is what the suite needs, and the same
      // 429 against forty different query URLs is still one scenario. Keying
      // on the raw message made every URL its own "shape" and produced 25
      // near-identical crossref recordings.
      const shape = `${r.toolName}::${failureKind(outFailures)}`;
      if (seenFailure.has(shape)) continue;
      seenFailure.add(shape);
      failures.push({
        tool: r.toolName,
        query,
        limit: typeof input?.limit === "number" ? input.limit : null,
        kind: "failed",
        output: { failures: outFailures, documents: [] },
      });
      continue;
    }

    if (documents.length === 0) continue;
    const key = `${r.toolName}::${query.toLowerCase()}`;
    if (seenOk.has(key)) continue;
    const bucket = okByProvider.get(r.toolName) ?? [];
    if (bucket.length >= MAX_OK_PER_PROVIDER) continue;
    seenOk.add(key);
    bucket.push({
      tool: r.toolName,
      query,
      limit: typeof input?.limit === "number" ? input.limit : null,
      kind: "ok",
      output: { failures: [], documents: documents.slice(0, MAX_DOCS_PER_RECORDING) },
    });
    okByProvider.set(r.toolName, bucket);
  }

  const recordings = [...failures, ...[...okByProvider.values()].flat()];
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ recordings }, null, 2) + "\n", "utf-8");

  console.log(`scanned ToolCall rows:  ${rows.length}`);
  console.log(`distinct failure shapes: ${failures.length}`);
  for (const [tool, list] of okByProvider) console.log(`  ${tool}: ${list.length} ok recordings`);
  console.log(`wrote ${recordings.length} recordings -> ${out}`);
  for (const f of failures) {
    const msg = (f.output as { failures: { message?: string }[] }).failures[0]?.message ?? "";
    console.log(`  FAILURE ${f.tool}: ${msg.slice(0, 90).replace(/\s+/g, " ")}`);
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
