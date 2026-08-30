/**
 * Row counts for every table a run touches.
 *
 * Exists because the replay audit found the database empty immediately after
 * a full `vitest run`, and "the data is gone" is a claim that has to be
 * measured rather than inferred from one empty query.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

const TABLES = [
  "user",
  "project",
  "researchRun",
  "agentSession",
  "agentTask",
  "sourceDocument",
  "hypothesis",
  "evidence",
  "finalReport",
  "modelCall",
  "toolCall",
  "agentEvent",
  "agentMemory",
  "canonicalMemoryRecord",
] as const;

async function main() {
  const client = prisma as unknown as Record<string, { count: () => Promise<number> }>;
  for (const t of TABLES) {
    try {
      const n = await client[t].count();
      console.log(`${t.padEnd(26)} ${String(n).padStart(6)}`);
    } catch (err) {
      console.log(`${t.padEnd(26)} ERROR: ${String(err).slice(0, 80)}`);
    }
  }
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
