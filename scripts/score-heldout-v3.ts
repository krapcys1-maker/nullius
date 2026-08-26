/**
 * Scores a run's retrieved corpus against the frozen V3 held-out expectation
 * set (docs/postmortems/2026-08-25-validation-v3-expectation-set.md).
 *
 * The set is a recall probe, not an answer key, so this reports two numbers
 * that must not be conflated:
 *
 *   exact system hit    — that repository/paper itself was retrieved
 *   mechanism-family hit — a *different* implementation of the same mechanism
 *                          family was retrieved (counts fully, per the brief)
 *
 * Matching is deliberately mechanical and printed in full, so the scoring can
 * be re-checked by hand rather than taken on trust. Family matching is a
 * keyword heuristic over titles/abstracts and will have both false positives
 * and false negatives — every hit is printed with the text that triggered it
 * so it can be confirmed or rejected individually.
 *
 * Usage: pnpm tsx scripts/score-heldout-v3.ts <runId>
 */
import "dotenv/config";
import { prisma } from "../src/lib/db/prisma";

interface Expect {
  mode: "A" | "B" | "C";
  repo: string;
  /** Strings that identify this exact system. */
  exact: string[];
  family: string;
  /** Terms that indicate the same mechanism family by another implementation. */
  familyTerms: string[];
}

const SET: Expect[] = [
  // A. ASSISTANT_TURN_REPRESENTATION_LOSS
  {
    mode: "A",
    repo: "letta-ai/letta",
    exact: ["letta", "memgpt"],
    family: "OS-style virtual context paging / hierarchical memory",
    familyTerms: ["virtual context", "memory paging", "hierarchical memory", "context management", "memory tier"],
  },
  {
    mode: "A",
    repo: "agiresearch/A-mem",
    exact: ["a-mem", "agentic memory"],
    family: "atomic linked notes with evolution",
    familyTerms: ["zettelkasten", "atomic note", "memory evolution", "linked memory", "note linking"],
  },
  {
    mode: "A",
    repo: "LuJunru/MemoChat",
    exact: ["memochat"],
    family: "supervised memo writing over long dialogue",
    familyTerms: ["memo", "dialogue summarization memory", "conversation segmentation", "topic segmentation", "session summar"],
  },
  // B. RETRIEVAL_ANCHOR_FAILURE
  {
    mode: "B",
    repo: "parthsarthi03/raptor",
    exact: ["raptor"],
    family: "recursive summarization tree, multi-level retrieval",
    familyTerms: ["recursive summar", "hierarchical index", "tree-organized retrieval", "abstraction level", "clustering summar"],
  },
  {
    mode: "B",
    repo: "microsoft/graphrag",
    exact: ["graphrag", "graph rag"],
    family: "entity graph + community summaries, global search",
    familyTerms: ["community detection", "community summar", "knowledge graph retrieval", "graph-based retrieval", "entity graph", "global search"],
  },
  {
    mode: "B",
    repo: "HKUDS/LightRAG",
    exact: ["lightrag"],
    family: "dual-level graph+vector retrieval",
    familyTerms: ["dual-level", "dual level retrieval", "hybrid graph vector", "local and global retrieval"],
  },
  {
    mode: "B",
    repo: "StonyBrookNLP/ircot",
    exact: ["ircot", "interleaving retrieval"],
    family: "retrieval interleaved with reasoning (re-anchoring)",
    familyTerms: ["multi-hop", "iterative retrieval", "chain-of-thought retrieval", "interleav", "query reformulation", "self-ask"],
  },
  // C. TEMPORAL_REPRESENTATION_LOSS
  {
    mode: "C",
    repo: "zhongwanjun/MemoryBank-SiliconFriend",
    exact: ["memorybank", "siliconfriend"],
    family: "time-decayed memory strength (forgetting curve)",
    familyTerms: ["forgetting curve", "ebbinghaus", "memory decay", "time decay", "recency weight"],
  },
  {
    mode: "C",
    repo: "facebookresearch/tkbc",
    exact: ["tkbc", "tntcomplex", "tcomplex"],
    family: "temporal KG completion, timestamp as explicit dimension",
    familyTerms: ["temporal knowledge graph completion", "temporal knowledge graph embedding", "time-aware embedding", "temporal link prediction"],
  },
  {
    mode: "C",
    repo: "INK-USC/RE-Net",
    exact: ["re-net", "renet"],
    family: "autoregressive temporal event graph",
    familyTerms: ["temporal event", "event sequence graph", "dynamic graph", "temporal reasoning graph", "event forecasting"],
  },
];

async function main() {
  const runId = process.argv[2];
  if (!runId) {
    console.error("usage: pnpm tsx scripts/score-heldout-v3.ts <runId>");
    process.exit(1);
  }
  const docs = await prisma.sourceDocument.findMany({
    where: { runId },
    select: { sourceType: true, title: true, abstract: true, url: true },
  });
  console.log(`corpus: ${docs.length} retrieved documents\n`);

  const blobs = docs.map((d) => ({
    d,
    text: `${d.title ?? ""} ${d.abstract ?? ""} ${d.url ?? ""}`.toLowerCase(),
  }));

  let exactHits = 0;
  let familyHits = 0;
  const perMode: Record<string, { exact: number; family: number; total: number }> = {
    A: { exact: 0, family: 0, total: 0 },
    B: { exact: 0, family: 0, total: 0 },
    C: { exact: 0, family: 0, total: 0 },
  };

  for (const e of SET) {
    perMode[e.mode].total++;
    const exact = blobs.filter((b) => e.exact.some((x) => b.text.includes(x)));
    const family = blobs.filter((b) => e.familyTerms.some((x) => b.text.includes(x)));

    let verdict: string;
    if (exact.length) {
      verdict = "EXACT_HIT";
      exactHits++;
      perMode[e.mode].exact++;
    } else if (family.length) {
      verdict = "MECHANISM_FAMILY_HIT";
      familyHits++;
      perMode[e.mode].family++;
    } else {
      verdict = "MISS";
    }

    console.log(`[${e.mode}] ${e.repo} — ${verdict}`);
    console.log(`     family: ${e.family}`);
    for (const m of exact.slice(0, 3)) console.log(`     EXACT <- (${m.d.sourceType}) ${m.d.title?.slice(0, 110)}`);
    for (const m of family.slice(0, 3)) console.log(`     FAMILY <- (${m.d.sourceType}) ${m.d.title?.slice(0, 110)}`);
    console.log();
  }

  console.log("=".repeat(60));
  console.log(`exact system hits:      ${exactHits}/${SET.length}`);
  console.log(`mechanism-family hits:  ${familyHits}/${SET.length}`);
  console.log(`misses:                 ${SET.length - exactHits - familyHits}/${SET.length}`);
  for (const m of ["A", "B", "C"] as const) {
    const p = perMode[m];
    console.log(`  mode ${m}: exact=${p.exact} family=${p.family} miss=${p.total - p.exact - p.family} (of ${p.total})`);
  }
  console.log(
    "\nNOTE: family matching is a keyword heuristic. Every hit is printed above with the\n" +
      "text that triggered it — confirm each by hand before quoting these numbers.",
  );

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
