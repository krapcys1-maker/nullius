/**
 * Does a long DeepSeek call survive past sixty seconds now?
 *
 * The unit suite passes with the streaming fix and passed without it. It
 * mocks the client, so it cannot see the thing that actually broke: eleven of
 * V16's twenty-eight calls were torn down between 60.4s and 60.7s while
 * deepseek-v4-pro reasoned in silence, and every agent that mattered —
 * Verification, which inspects code, and MetaReview, which writes the report —
 * died there.
 *
 * So this makes a real call, deliberately shaped like the ones that failed:
 * a prompt that forces sustained reasoning, and a max_tokens budget in the
 * range every failing agent used. It costs a few cents and it is the only
 * evidence that means anything.
 *
 * PASS is not "it returned". PASS is "it returned AND it took longer than the
 * ceiling it used to die at". A fast success proves nothing: fast calls
 * always worked. If this finishes in forty seconds the test is inconclusive
 * and says so rather than claiming a fix.
 */
import "dotenv/config";
import { DeepSeekProvider } from "@/lib/models/deepseek";

const CEILING_MS = 60_000;

const PROMPT = `Work through this carefully and show your reasoning in full.

You are given three long-term memory architectures for conversational agents:
(A) turn-level extraction with speaker-role attribution,
(B) a bitemporal knowledge graph separating event time from transaction time,
(C) multi-candidate graph retrieval using reciprocal rank fusion.

For EACH of the three, and for EACH of the three failure modes below, reason
step by step about whether the architecture addresses it, partially addresses
it, or cannot address it, and state precisely what measurement would settle
the question:
  1. facts stated only by the assistant never reach long-term memory
  2. escalation to raw source is anchored only to the top-1 retrieval hit
  3. no session timestamps survive extraction, so cross-session date
     arithmetic is impossible

Then compare all nine cells against each other and rank the three
architectures. Be exhaustive and explicit; do not summarise.`;

async function main() {
  const provider = new DeepSeekProvider();

  console.log(`model: ${provider.model}`);
  console.log(`ceiling under test: ${CEILING_MS / 1000}s (where every V16 failure landed)\n`);

  const t0 = Date.now();
  try {
    const budget = Number(process.argv[2] ?? 8000);
    console.log(`maxTokens: ${budget}`);
    const res = await provider.generateText({ userPrompt: PROMPT, maxTokens: budget, temperature: 0.4 });
    const ms = Date.now() - t0;

    console.log(`returned after ${(ms / 1000).toFixed(1)}s`);
    console.log(`tokens in/out: ${res.promptTokens ?? "?"}/${res.completionTokens ?? "?"}`);
    console.log(`stopReason: ${res.stopReason ?? "?"}`);
    console.log(`text length: ${res.text.length} chars`);

    // Checked BEFORE latency, because the first version of this script did
    // not check it at all and printed PASS for a call that returned 8000
    // billed tokens and zero characters. A test that reports success on an
    // empty answer is the same defect it was written to catch.
    if (res.text.trim().length === 0) {
      console.log("\nFAIL: the call returned successfully with EMPTY text.");
      console.log("The budget went to internal reasoning and nothing was left for the answer.");
      process.exit(1);
    }
    if (res.completionTokens == null) {
      console.log("\nFAIL: no completion token count. Cost would be recorded as NULL, and the");
      console.log("budget cap enforced against an incomplete sum — 11 of V16's 28 calls did this.");
      process.exit(1);
    }
    if (ms <= CEILING_MS) {
      console.log(`\nINCONCLUSIVE: finished in ${(ms / 1000).toFixed(1)}s, under the ${CEILING_MS / 1000}s ceiling.`);
      console.log("Calls this fast succeeded before the fix too, so this run proves nothing.");
      console.log("Re-run; if it stays fast, the prompt is not forcing enough reasoning.");
      process.exit(2);
    }

    console.log(`\nPASS: survived ${(ms / 1000).toFixed(1)}s, past the ${CEILING_MS / 1000}s ceiling every V16 failure died at.`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`\nFAIL after ${(ms / 1000).toFixed(1)}s: ${msg}`);
    if (/terminated/i.test(msg)) {
      console.log("Still 'terminated' — streaming did not fix it, or the stream is not actually enabled.");
    }
    process.exit(1);
  }
}

main();
