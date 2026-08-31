/**
 * How close did each agent come to its own max_tokens ceiling?
 *
 * deepseek-v4-pro bills reasoning and answer out of ONE budget, so an agent
 * whose observed maximum equals its cap did not "use its budget well" — it ran
 * out, and what got cut was the answer. V17 lost four VerificationAgent calls
 * that way: 9000 tokens billed, zero characters returned.
 *
 * This sets the budgets from measurement instead of from guessing, which is
 * what preregistered prediction P10 existed to make possible.
 */
import "dotenv/config";
import { prisma } from "@/lib/db/prisma";

const CAPS: Record<string, number> = {
  InitializerAgent: 6000,
  GenerationAgent: 8000,
  ReflectionAgent: 8000,
  ProximityAgent: 7500,
  VerificationAgent: 9000,
  RankingAgent: 6000,
  EvolutionAgent: 8000,
  MetaReviewAgent: 11000,
  CompletionAssessorAgent: 4000,
};

async function main() {
  const runId = process.argv[2];
  const calls = await prisma.modelCall.findMany({
    where: { runId },
    select: { agentName: true, status: true, completionTokens: true },
  });
  if (calls.length === 0) {
    console.log("no model calls — a zero, not a filtered result");
    await prisma.$disconnect();
    return;
  }

  const by = new Map<string, { max: number; n: number; fails: number; atCap: number }>();
  for (const c of calls) {
    const e = by.get(c.agentName) ?? { max: 0, n: 0, fails: 0, atCap: 0 };
    e.n += 1;
    if (c.status !== "ok") e.fails += 1;
    const t = c.completionTokens ?? 0;
    if (t > e.max) e.max = t;
    const cap = CAPS[c.agentName];
    if (cap && t >= cap) e.atCap += 1;
    by.set(c.agentName, e);
  }

  console.log(`${"agent".padEnd(26)} ${"cap".padStart(6)} ${"max".padStart(6)} ${"%".padStart(5)}  calls fails at-cap  verdict`);
  for (const [agent, e] of [...by.entries()].sort()) {
    const cap = CAPS[agent] ?? 0;
    const pct = cap ? Math.round((e.max / cap) * 100) : 0;
    const verdict =
      e.atCap > 0 ? "RAISE — hit the ceiling" : pct >= 85 ? "raise — within 15% of ceiling" : "ok";
    console.log(
      `${agent.padEnd(26)} ${String(cap).padStart(6)} ${String(e.max).padStart(6)} ${String(pct + "%").padStart(5)}  ` +
        `${String(e.n).padStart(5)} ${String(e.fails).padStart(5)} ${String(e.atCap).padStart(6)}  ${verdict}`,
    );
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
