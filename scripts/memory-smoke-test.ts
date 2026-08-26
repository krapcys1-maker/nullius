/**
 * Local-only Research Memory smoke test against a live Hindsight container.
 *
 * NOT a research run — no GenerationAgent, no pipeline, no ResearchRun row.
 * Talks directly to HindsightResearchMemoryProvider to seed a handful of
 * synthetic records, then (after a manual container restart in between)
 * recalls them back to verify persistence, namespace separation, and that
 * the round-trip actually works against the real API — not just the
 * best-effort reading of the docs the provider was written against.
 *
 * Usage:
 *   pnpm tsx scripts/memory-smoke-test.ts seed
 *   docker restart researchos-hindsight   (wait for health: healthy)
 *   pnpm tsx scripts/memory-smoke-test.ts recall
 *   pnpm tsx scripts/memory-smoke-test.ts stats
 *
 * Cost: each retain() triggers Hindsight's internal LLM fact-extraction
 * call (DeepSeek flash) — content below is kept to single short sentences
 * to stay well within the $0.03 hard cap for this smoke test.
 */
import "dotenv/config";
import { HindsightResearchMemoryProvider } from "../src/lib/research-memory/hindsight-provider";
import type { MemoryRecordInput } from "../src/lib/research-memory/types";
import { prisma } from "../src/lib/db/prisma";

const SEED_RECORDS: MemoryRecordInput[] = [
  {
    memoryType: "VERIFIED_EVIDENCE",
    content:
      "Smoke-test record A: sliding-window context truncation causes silent temporal memory failures when an agent references facts older than the window.",
    sourceType: "PAPER",
    sourceId: "smoke-test:paper-a",
    epistemicStatus: "EXTERNAL_MEASURED",
    mechanism: "sliding-window-truncation",
    failureMode: "temporal-memory-loss",
    tags: ["smoke-test"],
  },
  {
    memoryType: "VERIFIED_EVIDENCE",
    content:
      "Smoke-test record B: episodic memory replay reduces temporal memory failures in long-horizon agent tasks compared to no replay.",
    sourceType: "PAPER",
    sourceId: "smoke-test:paper-b",
    epistemicStatus: "EXTERNAL_MEASURED",
    mechanism: "episodic-replay",
    failureMode: "temporal-memory-loss",
    tags: ["smoke-test"],
  },
  {
    memoryType: "VERIFIED_EVIDENCE",
    content:
      "Smoke-test record C: timestamp-aware retrieval ranking improves recency-sensitive recall in multi-session agent memory benchmarks.",
    sourceType: "REPOSITORY",
    sourceId: "smoke-test:repo-c",
    epistemicStatus: "REPO_ARTIFACT_VERIFIED",
    mechanism: "timestamp-aware-ranking",
    regime: "multi-session",
    tags: ["smoke-test"],
  },
  {
    memoryType: "NEGATIVE_EVIDENCE",
    content:
      "Smoke-test record D: naive summarization-based compaction did not reduce temporal memory failures in the tested benchmark — result did not replicate the claimed improvement.",
    sourceType: "PAPER",
    sourceId: "smoke-test:paper-d",
    epistemicStatus: "NEGATIVE_RESULT",
    mechanism: "summarization-compaction",
    failureMode: "temporal-memory-loss",
    tags: ["smoke-test"],
  },
  {
    memoryType: "OPEN_QUESTION",
    content:
      "Smoke-test record E: does combining episodic replay with timestamp-aware ranking compound their individual gains on temporal memory failures, or is the effect redundant?",
    epistemicStatus: "UNKNOWN",
    tags: ["smoke-test"],
  },
];

async function seed() {
  const provider = new HindsightResearchMemoryProvider();
  console.log(`[seed] target: ${(provider as unknown as { baseUrl: string }).baseUrl ?? process.env.HINDSIGHT_BASE_URL}`);

  const health = await provider.healthCheck();
  console.log(`[seed] healthCheck: ok=${health.ok} message=${health.message} latencyMs=${health.latencyMs}`);
  if (!health.ok) {
    console.error("[seed] Hindsight is not healthy — aborting seed.");
    process.exit(1);
  }

  for (const record of SEED_RECORDS) {
    const t0 = Date.now();
    const result = await provider.retain(record);
    console.log(
      `[seed] ${record.memoryType.padEnd(18)} id=${result.id} deduped=${result.deduped} (${Date.now() - t0}ms) :: ${record.content.slice(0, 70)}...`,
    );
  }
  console.log("[seed] done. Now restart the container to test persistence:");
  console.log("  docker restart researchos-hindsight");
  console.log("Then wait for health: healthy and run: pnpm tsx scripts/memory-smoke-test.ts recall");
}

async function recall() {
  const provider = new HindsightResearchMemoryProvider();
  const health = await provider.healthCheck();
  console.log(`[recall] healthCheck after restart: ok=${health.ok} message=${health.message}`);
  if (!health.ok) {
    console.error("[recall] Hindsight is not healthy after restart — aborting.");
    process.exit(1);
  }

  const result = await provider.recall("temporal memory failures", { limit: 20 });
  console.log(`[recall] latencyMs=${result.latencyMs} empty=${result.empty} items=${result.items.length}`);
  for (const item of result.items) {
    const r = item.record;
    console.log(
      `  - [${r.memoryType}] score=${item.score?.toFixed(3) ?? "n/a"} tags=${JSON.stringify(r.tags)} :: ${r.content.slice(0, 90)}`,
    );
  }

  const byType = new Map<string, number>();
  for (const item of result.items) byType.set(item.record.memoryType, (byType.get(item.record.memoryType) ?? 0) + 1);
  console.log("[recall] counts by memoryType:", Object.fromEntries(byType));

  const smokeItems = result.items.filter((i) => i.record.tags?.includes("smoke-test"));
  console.log(`[recall] smoke-test tagged items recalled: ${smokeItems.length} / 5 expected`);

  const hasVerified = smokeItems.some((i) => i.record.memoryType === "VERIFIED_EVIDENCE");
  const hasNegative = smokeItems.some((i) => i.record.memoryType === "NEGATIVE_EVIDENCE");
  const hasOpenQ = smokeItems.some((i) => i.record.memoryType === "OPEN_QUESTION");
  console.log(`[recall] namespace coverage: VERIFIED_EVIDENCE=${hasVerified} NEGATIVE_EVIDENCE=${hasNegative} OPEN_QUESTION=${hasOpenQ}`);

  // Namespace separation: recall scoped to research_negative only must not return VERIFIED_EVIDENCE smoke rows.
  const negOnly = await provider.recall("temporal memory", { namespaces: ["research_negative"], limit: 20 });
  const negOnlySmoke = negOnly.items.filter((i) => i.record.tags?.includes("smoke-test"));
  const leaked = negOnlySmoke.filter((i) => i.record.memoryType !== "NEGATIVE_EVIDENCE");
  console.log(
    `[recall] namespace-scoped recall (research_negative only): ${negOnlySmoke.length} smoke items, ${leaked.length} wrong-type leaks (expect 0)`,
  );
}

async function stats() {
  const provider = new HindsightResearchMemoryProvider();
  const s = await provider.getStats();
  console.log("[stats]", JSON.stringify(s, null, 2));
}

async function ops() {
  const rows = await prisma.memoryOperation.findMany({ orderBy: { createdAt: "asc" } });
  let totalTokens = 0;
  for (const op of rows) {
    console.log(
      `${op.operation.padEnd(12)} status=${op.status.padEnd(6)} written=${op.recordsWritten ?? "-"} returned=${op.recordsReturned ?? "-"} tokens=${op.tokensInjected ?? "-"} costUsd=${op.costUsd} latencyMs=${op.latencyMs}`,
    );
    totalTokens += op.tokensInjected ?? 0;
  }
  console.log(
    `\n[ops] ${rows.length} MemoryOperation rows, total tokensInjected=${totalTokens}, sum(costUsd)=${rows.reduce((s, o) => s + o.costUsd, 0)}`,
  );
}

async function main() {
  const mode = process.argv[2];
  if (mode === "seed") await seed();
  else if (mode === "recall") await recall();
  else if (mode === "stats") await stats();
  else if (mode === "ops") await ops();
  else {
    console.error("usage: tsx scripts/memory-smoke-test.ts <seed|recall|stats|ops>");
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("[memory-smoke-test] ERROR", e);
  process.exit(1);
});
