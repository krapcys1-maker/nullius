/**
 * POST-V3 CANDIDATE ARCHAEOLOGY — $0, no LLM calls, no new research.
 *
 * Re-examines ONLY the candidates validation run #3 already produced, using
 * the repaired instrument: mechanism-derived search terms (not goal prose) and
 * the new evidence bar (a multi-word mechanism phrase, or >=2 distinct
 * mechanistic terms — not `matches.length > 0`).
 *
 * Run #3's own CODE_VERIFIED labels are discarded. Nothing here re-uses them.
 *
 * Provenance is tracked explicitly, because it differs per candidate and
 * matters for how much any result is worth: some repositories were actually
 * RETRIEVED by run #3's search, while HippoRAG and LangGraph were only NAMED
 * by the generation model from its own parametric knowledge and never appeared
 * in any SourceDocument row. A model asserting a name is not a search finding.
 *
 * Usage: pnpm tsx scripts/post-v3-candidate-archaeology.ts
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { prisma } from "../src/lib/db/prisma";
import { inspectRepository, describeInspection } from "../src/lib/sources/code-inspection";
import { deriveMechanismTerms } from "../src/lib/agents/core/mechanism-terms";

const V3_RUN = "cmt8rlp5u00013zmyt0bg86eu";

type Provenance = "RETRIEVED_BY_V3" | "MODEL_ASSERTED_ONLY";

interface Candidate {
  id: string;
  failureMode: "A" | "B" | "C";
  repo: string;
  provenance: Provenance;
  /** Mechanism terms specific to this candidate, on top of the run-wide set. */
  extraPhrases: string[];
  note: string;
}

/**
 * Four repositories. GitHub allows 60 unauthenticated core calls per hour and
 * one inspection costs ~14 (branch + tree + up to 12 files), so the set is
 * capped at four and the exclusions are recorded rather than silently omitted:
 *   - huypham-0607/startorch: run #3 already showed it is a literature search
 *     engine; its CODE_VERIFIED came from the word "exactly".
 *   - Shadow-Azure/Golem: 240-char README, no mechanism claim to verify.
 *   - hippmem/hippmem: retrieved by run #3 and genuinely interesting for
 *     failure mode C (decay/consolidation), but it addresses forgetting rather
 *     than the event-vs-transaction-time distinction GAP-003 asks about, and
 *     inite-brain-service is the stronger structured-field candidate. Left for
 *     a later window; its exclusion is a coverage limit, not a judgement.
 */
const CANDIDATES: Candidate[] = [
  {
    id: "B-ppr-multi-anchor",
    failureMode: "B",
    repo: "OSU-NLP-Group/HippoRAG",
    provenance: "MODEL_ASSERTED_ONLY",
    extraPhrases: ["personalized pagerank", "personalized page rank", "graph search", "query entities", "node specificity"],
    note: "Named by GenerationAgent; never retrieved as a SourceDocument in run #3.",
  },
  {
    id: "C-bitemporal-storage",
    failureMode: "C",
    repo: "inite-ai/inite-brain-service",
    provenance: "RETRIEVED_BY_V3",
    extraPhrases: ["bitemporal", "valid time", "transaction time", "event time", "temporal interval"],
    note: "Retrieved by run #3 GitHub search; README read (REPO_CLAIM).",
  },
  {
    id: "B-appnp-graph-propagation",
    failureMode: "B",
    repo: "gasteigerjo/ppnp",
    provenance: "RETRIEVED_BY_V3",
    extraPhrases: ["personalized pagerank", "power iteration", "graph propagation", "teleport probability", "approximate propagation"],
    note: "Paper retrieved by run #3 via OpenAlex (arXiv 1810.05997); this is its reference implementation.",
  },
  {
    id: "A-checkpoint-full-turn",
    failureMode: "A",
    repo: "langchain-ai/langgraph",
    provenance: "MODEL_ASSERTED_ONLY",
    extraPhrases: ["checkpoint saver", "message history", "thread id", "conversation state"],
    note: "Named by GenerationAgent; never retrieved as a SourceDocument in run #3.",
  },
];

async function main() {
  const run = await prisma.researchRun.findUniqueOrThrow({ where: { id: V3_RUN } });
  const planQueries =
    (((run.constraints as Record<string, unknown> | null)?.retrievalPlan as { queries?: string[] } | undefined)
      ?.queries ?? []) as string[];
  const hyps = await prisma.hypothesis.findMany({
    where: { runId: V3_RUN },
    select: { title: true, mechanism: true },
  });

  const baseVocab = deriveMechanismTerms(planQueries, hyps.map((h) => h.mechanism ?? "").filter(Boolean));
  console.log("Run-wide mechanism vocabulary derived from V3 (NOT from goal prose):");
  console.log("  phrases:", JSON.stringify(baseVocab.phrases));
  console.log("  terms  :", JSON.stringify(baseVocab.terms));
  console.log();

  const results: unknown[] = [];
  for (const c of CANDIDATES) {
    const vocab = {
      phrases: [...new Set([...c.extraPhrases, ...baseVocab.phrases])],
      terms: baseVocab.terms,
    };
    console.log("=".repeat(70));
    console.log(`[${c.failureMode}] ${c.id} — ${c.repo}`);
    console.log(`provenance: ${c.provenance} — ${c.note}`);

    const r = await inspectRepository(c.repo, vocab);

    console.log(`outcome: ${r.outcome}   depth: ${r.depth}`);
    console.log(`verdictReason: ${r.verdictReason ?? "(none)"}`);
    console.log(`filesEnumerated=${r.filesEnumerated} filesExamined=${r.filesExamined.length}`);
    console.log(`artifacts: config=${r.artifacts.config.length} eval=${r.artifacts.evaluation.length} results=${r.artifacts.results.length}`);
    if (r.artifacts.evaluation.length) console.log(`   eval    : ${r.artifacts.evaluation.slice(0, 4).join(", ")}`);
    if (r.artifacts.results.length) console.log(`   results : ${r.artifacts.results.slice(0, 4).join(", ")}`);
    if (r.artifacts.config.length) console.log(`   config  : ${r.artifacts.config.slice(0, 4).join(", ")}`);
    if (r.failureReason) console.log(`failureReason: ${r.failureReason}`);
    console.log(`summary: ${describeInspection(r)}`);
    for (const m of r.matches.slice(0, 6)) {
      console.log(`   MATCH ${m.file}:${m.line} symbol=${m.symbol} term="${m.matchedTerm}"`);
      console.log(`      | ${String(m.snippet ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" / ").slice(0, 200)}`);
    }
    console.log();

    results.push({
      ...c,
      outcome: r.outcome,
      depth: r.depth,
      verdictReason: r.verdictReason,
      searchedTerms: r.searchedTerms,
      filesEnumerated: r.filesEnumerated,
      filesExamined: r.filesExamined,
      artifacts: r.artifacts,
      failureReason: r.failureReason,
      matches: r.matches.map((m) => ({
        file: m.file, line: m.line, symbol: m.symbol, matchedTerm: m.matchedTerm, snippet: m.snippet,
      })),
    });
  }

  const out = "docs/postmortems/2026-08-25-post-v3-archaeology-raw.json";
  writeFileSync(out, JSON.stringify({ v3Run: V3_RUN, baseVocab, results }, null, 2), "utf-8");
  console.log("durable provenance written to", out);
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
