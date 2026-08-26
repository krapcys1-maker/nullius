/**
 * One-off inspection (not part of the sanity gate itself) — shows exactly
 * what a real recall() against the fresh S0 seed returns for the V2b
 * research goal, so the sanity gate / recall-quality classification (§14)
 * can be designed against real data instead of assumptions.
 *
 * Run: RESEARCH_MEMORY_ENABLED=true HINDSIGHT_BASE_URL=http://127.0.0.1:8888
 *      RESEARCH_MEMORY_RECALL_LIMIT=20 pnpm tsx scripts/inspect-s0-recall.ts
 */
import "dotenv/config";
import { getResearchMemoryProvider, safeRecall } from "../src/lib/research-memory";
import { env } from "../src/lib/utils/env";

const V2B_RESEARCH_GOAL =
  "Zbadaj, jakie mechanizmy pamięci LLM są regime-specific i jakie kombinacje mechanizmów z niezależnych systemów wyglądają obiecująco, ale nie były razem testowane.";

async function main() {
  const provider = getResearchMemoryProvider();
  if (!provider) {
    console.error("Memory disabled.");
    process.exit(1);
  }
  const limit = env().RESEARCH_MEMORY_RECALL_LIMIT;
  const result = await safeRecall(provider, V2B_RESEARCH_GOAL, { limit });
  console.log(`empty=${result.empty} latencyMs=${result.latencyMs} items=${result.items.length} (limit=${limit})`);
  result.items.forEach((i, idx) => {
    console.log(`\n[${idx}] memoryType=${i.record.memoryType} score=${i.score?.toFixed(3)} runId=${i.record.runId}`);
    console.log(`     ${i.record.content.slice(0, 140)}`);
  });
}

main()
  .catch((e) => {
    console.error("ERROR", e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
