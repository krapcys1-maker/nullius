/**
 * Why does recall drop most of what Hindsight returns?
 *
 * Production logs a warning like "dropped 12 of 14 items with no resolvable
 * canonical metadata" and then reports `empty` — an absence of RESOLUTION
 * recorded as an absence of MEMORY. Two causes are possible and the code
 * cannot tell them apart:
 *
 *   A. Hindsight returns nodes that never carried a `dedup:` tag (its own
 *      consolidation invents "world" nodes that are not our records), or
 *      strips the tag during consolidation. Then the fault is Hindsight's
 *      and the drop is correct behaviour.
 *   B. The node carries a dedup tag but no CanonicalMemoryRecord row matches
 *      it. Then the fault is ours: a canonical write was lost, and the record
 *      is unrecallable forever.
 *
 * This asks the live bank and counts each case. Read-only: one recall query,
 * plus reads of our own table. No writes anywhere.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";
import { env } from "@/lib/utils/env";

async function main() {
  const query = process.argv.slice(2).join(" ") || "agent long-term memory retrieval";
  const base = env().HINDSIGHT_BASE_URL;
  const bank = process.env.HINDSIGHT_BANK ?? "researchos";

  const url = `${base}/v1/default/banks/${bank}/memories/recall`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, limit: 25 }),
  });
  if (!res.ok) {
    console.log(`recall HTTP ${res.status} — cannot answer the question, and this is not a pass`);
    console.log((await res.text()).slice(0, 300));
    await prisma.$disconnect();
    process.exit(1);
  }
  const body = (await res.json()) as { memories?: unknown[]; results?: unknown[] };
  const nodes = (body.memories ?? body.results ?? []) as Record<string, unknown>[];
  console.log(`Hindsight zwrocil: ${nodes.length} wezlow dla zapytania "${query}"`);
  if (nodes.length === 0) {
    console.log("Zero wezlow — ten test nic nie dowodzi o przyczynie odrzucen.");
    await prisma.$disconnect();
    process.exit(2);
  }

  const tagsOf = (n: Record<string, unknown>): string[] => {
    const t = n.tags ?? (n.metadata as Record<string, unknown> | undefined)?.tags;
    return Array.isArray(t) ? t.map(String) : [];
  };

  let noTag = 0;
  const hashes: string[] = [];
  for (const n of nodes) {
    const dedup = tagsOf(n).find((t) => t.startsWith("dedup:"));
    if (!dedup) noTag += 1;
    else hashes.push(dedup.slice("dedup:".length));
  }

  const found = hashes.length
    ? await prisma.canonicalMemoryRecord.findMany({
        where: { dedupHash: { in: hashes } },
        select: { dedupHash: true },
      })
    : [];
  const foundSet = new Set(found.map((r) => r.dedupHash));
  const taggedButMissing = hashes.filter((h) => !foundSet.has(h));

  console.log("");
  console.log(`  A. wezly BEZ tagu dedup:            ${noTag}   -> wina Hindsight (konsolidacja), odrzucenie sluszne`);
  console.log(`  B. z tagiem, ale BRAK wiersza u nas: ${taggedButMissing.length}   -> wina nasza, rekord nieodzyskiwalny`);
  console.log(`  C. z tagiem i wiersz istnieje:      ${foundSet.size}   -> rozwiazywalne poprawnie`);

  console.log("");
  if (noTag > 0 && taggedButMissing.length === 0) {
    console.log("WNIOSEK: odrzucenia pochodza z wezlow Hindsight, ktore nigdy nie byly naszymi rekordami.");
    console.log("Hindsight nie jest zepsuty — nasz kod raportuje to jako 'pamiec pusta' zamiast 'nierozwiazywalne'.");
  } else if (taggedButMissing.length > 0) {
    console.log("WNIOSEK: sa rekordy z tagiem, dla ktorych NIE MAMY wiersza kanonicznego.");
    console.log("To nasz blad zapisu, nie Hindsight. Przyklady:", taggedButMissing.slice(0, 5));
  } else {
    console.log("WNIOSEK: wszystko rozwiazane. Ta proba nie odtworzyla problemu.");
  }

  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
