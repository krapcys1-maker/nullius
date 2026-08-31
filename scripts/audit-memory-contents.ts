/**
 * What is actually in memory, in BOTH banks, and does it agree?
 *
 * Three separate questions, kept separate because collapsing them is how this
 * project keeps fooling itself:
 *   1. what did the run write (Memory A, the canonical Postgres table)
 *   2. what does Memory B hold (the mirror the parity experiments read)
 *   3. do they agree field-for-field
 *
 * A count that matches is NOT agreement: two banks can hold the same number
 * of rows and disagree about every field in them. rejectionReason was written
 * for weeks into an index that recall never read, and every count looked fine
 * throughout.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

async function main() {
  const runId = process.argv[2];
  const where = runId ? { runId } : {};

  const a = await prisma.canonicalMemoryRecord.findMany({
    where,
    select: {
      dedupHash: true, memoryType: true, epistemicStatus: true, content: true,
      rejectionReason: true, reopenCondition: true, sourceUrl: true, confidence: true, runId: true,
    },
    orderBy: { createdAt: "asc" },
  });

  console.log(`MEMORY A (canonical): ${a.length} rekordow${runId ? ` dla runu ${runId}` : " lacznie"}`);
  if (a.length === 0) {
    console.log("  ZERO — to jest zero, nie odfiltrowany wynik.");
  }
  const byType = new Map<string, number>();
  for (const r of a) byType.set(r.memoryType, (byType.get(r.memoryType) ?? 0) + 1);
  console.log("  typy: " + [...byType.entries()].map(([k, v]) => `${k}=${v}`).join("  "));
  const byClass = new Map<string, number>();
  for (const r of a) byClass.set(r.epistemicStatus ?? "(null)", (byClass.get(r.epistemicStatus ?? "(null)") ?? 0) + 1);
  console.log("  klasy: " + [...byClass.entries()].map(([k, v]) => `${k}=${v}`).join("  "));

  console.log("\n  --- tresc (pierwsze 12) ---");
  for (const r of a.slice(0, 12)) {
    console.log(`  [${r.memoryType}/${r.epistemicStatus ?? "null"}] ${r.content.slice(0, 110)}`);
  }

  const b = await prisma.memoryLabExperimentalRecord.findMany({
    select: {
      dedupHash: true, memoryType: true, epistemicStatus: true, content: true,
      rejectionReason: true, reopenCondition: true, sourceUrl: true, confidence: true,
    },
  });
  console.log(`\nMEMORY B (experimental mirror): ${b.length} rekordow lacznie`);

  // Compare by dedupHash, field by field. Counting rows would hide exactly the
  // failure mode this exists to catch.
  const bByHash = new Map(b.map((r) => [r.dedupHash, r]));
  const missing: string[] = [];
  const differing: { hash: string; field: string; a: unknown; b: unknown }[] = [];
  const FIELDS = ["memoryType", "epistemicStatus", "content", "rejectionReason", "reopenCondition", "sourceUrl", "confidence"] as const;

  for (const ra of a) {
    const rb = bByHash.get(ra.dedupHash);
    if (!rb) { missing.push(ra.dedupHash); continue; }
    for (const f of FIELDS) {
      const va = (ra as Record<string, unknown>)[f];
      const vb = (rb as Record<string, unknown>)[f];
      if (va !== vb) differing.push({ hash: ra.dedupHash, field: f, a: va, b: vb });
    }
  }

  console.log(`\nPOROWNANIE A vs B (po dedupHash, pole po polu):`);
  console.log(`  w A ale nie w B:  ${missing.length}`);
  console.log(`  rozniace sie pola: ${differing.length}`);
  for (const d of differing.slice(0, 10)) {
    console.log(`    ${d.hash.slice(0, 10)} ${d.field}: A=${JSON.stringify(d.a)?.slice(0, 50)} B=${JSON.stringify(d.b)?.slice(0, 50)}`);
  }
  if (a.length > 0 && missing.length === 0 && differing.length === 0) {
    console.log("  Banki zgadzaja sie co do pola we wszystkich porownanych rekordach.");
  }

  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
