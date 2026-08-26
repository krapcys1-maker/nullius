/**
 * Minimal, low-spend DeepSeek connectivity smoke test.
 *
 * Run with: pnpm tsx scripts/smoke-deepseek.ts
 *
 * Makes exactly two tiny model calls (plain text + JSON mode) with small
 * max_tokens caps to keep spend negligible. Never touches Postgres/Redis —
 * safe to run before `docker compose up`. Never logs the API key value.
 *
 * ResearchOS has no native tool-calling usage today (see DEEPSEEK_MIGRATION.md),
 * so no tool-call smoke test is included.
 */
import "dotenv/config";
import { DeepSeekProvider } from "../src/lib/models/deepseek";

async function main() {
  const provider = new DeepSeekProvider();
  console.log(`[smoke] provider=${provider.name} model=${provider.model}`);

  let totalCostUsd = 0;

  console.log("\n[1/2] generateText — plain call");
  // deepseek-v4-pro is a reasoning model: it spends part of max_tokens on an
  // internal `reasoning_content` field before the visible `content`, so this
  // needs headroom beyond the couple of tokens the visible answer needs.
  // ResearchOS's real agent calls use maxTokens 2048-3000, well clear of this.
  const text = await provider.generateText({
    userPrompt: "Reply with exactly the word: ok",
    maxTokens: 64,
    temperature: 0,
  });
  console.log(`  text: ${JSON.stringify(text.text)}`);
  console.log(`  stopReason: ${text.stopReason}, latencyMs: ${text.latencyMs}`);
  console.log(`  usage: prompt=${text.promptTokens} completion=${text.completionTokens}`);
  if (provider.estimateCostUsd && text.promptTokens != null && text.completionTokens != null) {
    const cost = provider.estimateCostUsd(text.promptTokens, text.completionTokens);
    totalCostUsd += cost;
    console.log(`  estCostUsd: ${cost.toFixed(6)}`);
  }

  console.log("\n[2/2] generateJSON — structured output call");
  const json = await provider.generateJSON({
    systemPrompt: "You output strict JSON only.",
    userPrompt: 'Return JSON exactly: {"status": "ok", "n": 2}',
    maxTokens: 96,
    temperature: 0,
  });
  console.log(`  raw: ${JSON.stringify(json.text)}`);
  console.log(`  stopReason: ${json.stopReason}, latencyMs: ${json.latencyMs}`);
  console.log(`  usage: prompt=${json.promptTokens} completion=${json.completionTokens}`);
  let parsedOk = false;
  try {
    const parsed = JSON.parse(json.text);
    parsedOk = parsed && parsed.status === "ok";
  } catch {
    parsedOk = false;
  }
  console.log(`  parsedValidJson: ${parsedOk}`);
  if (provider.estimateCostUsd && json.promptTokens != null && json.completionTokens != null) {
    const cost = provider.estimateCostUsd(json.promptTokens, json.completionTokens);
    totalCostUsd += cost;
    console.log(`  estCostUsd: ${cost.toFixed(6)}`);
  }

  console.log(`\n[smoke] total estimated spend: $${totalCostUsd.toFixed(6)} (cap: $0.05)`);
  console.log(
    text.text.trim().toLowerCase().includes("ok") && parsedOk
      ? "[smoke] RESULT: PASS"
      : "[smoke] RESULT: FAIL (inspect output above)",
  );
}

main().catch((err) => {
  console.error("[smoke] RESULT: FAIL —", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
