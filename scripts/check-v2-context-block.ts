import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";
import { buildContextBlock, readMemory } from "../src/lib/agents/core/memory";

const RUN_ID = "cmt7dq3ls0001zlkf6kklrq49";

async function main() {
  const items = await readMemory({ runId: RUN_ID, limit: 40 });
  console.log("=== All AgentMemory rows for V2, in buildContextBlock's sort order ===");
  for (const m of items) {
    console.log(`[${m.importanceScore}] [${m.memoryType}] "${m.title}" — ${m.content.length} chars — createdAt=${m.createdAt.toISOString()}`);
  }

  const block = await buildContextBlock(RUN_ID, 4000);
  console.log(`\n=== Actual buildContextBlock(RUN_ID, 4000) output — ${block.length} chars ===`);
  console.log(block);
  console.log(`\n=== Does it contain the recalled prior-memory content? ===`);
  console.log(block.includes("PRIOR PROJECT MEMORY") ? "YES — reached GenerationAgent's prompt" : "NO — silently excluded by the char budget");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
