/**
 * V11 — identical request, goal, query plan, sources and budget as V5-V10.
 *
 * BUILD UNDER TEST: nullius 1b1bcfc, working tree clean.
 * WORKER UNDER TEST: fresh `tsx src/workers/index.ts`, started 2026-08-30
 * ~06:23 local, confirmed via `Name -eq 'node.exe'` (not a CommandLine
 * substring match, which self-matches the querying wrapper process — see
 * memory pin-the-build-before-measuring.md) to be the only worker process
 * alive, started after commit 1b1bcfc landed.
 *
 * V10 (cmtb4podw…, 2026-08-27) was the first clean, unconfounded test of the
 * Ranking/Evolution sentinel fix: zero failed tasks, reached max_iterations
 * (25/25) via completed_with_limit/budget_limit:max_iterations, no circuit-
 * breaker trip. Both of V9/V10's preregistered predictions held — that
 * question is now closed.
 *
 * V10 also surfaced a DIFFERENT, still-open defect: 5 distinct process-work
 * strings ("Resolve...", "Deduplicate...", "Reduce 6 non-rejected...") were
 * posted as literature-search queries, in a register isProcessWork() did not
 * yet cover (new imperative verbs, not new phrase templates). Fixed in
 * mechanism-terms.ts with two general markers (leading imperative verb aimed
 * at the run's own state; bare count of the run's own bookkeeping objects)
 * instead of three more one-off phrase regexes. Unit-verified (30 tests
 * green, full suite 524 green, tsc clean) and revert-verified (removing the
 * fix fails exactly the new test). This run is the first live check of it.
 *
 * V10's final report also showed the pipeline's actual remaining bottleneck:
 * it correctly named 3 real candidates (SeCom, Startorch, INITE Brain) but
 * never read their repo code (verifiedArtifacts=0) before max_iterations hit,
 * so it honestly reported EVIDENCE_NOT_VERIFIED rather than overclaiming.
 * Every run parameter here is unchanged from V10 specifically so this run
 * isolates one variable — the query-filter fix — rather than conflating it
 * with a budget change.
 *
 * PREREGISTERED:
 *  1. Zero ToolCall.input.query values in this run match the three new
 *     mechanism-terms.ts markers (leading resolve/deduplicate/dedupe/reduce;
 *     "finalize the"; digit + evidence-rows/hypotheses/final-candidates) —
 *     the specific leak class V10 exhibited should not recur.
 *  2. No new circuit-breaker trip on RankingAgent/EvolutionAgent (sanity
 *     check that the V10 fix is still intact, not the primary question here).
 *
 * NOT predicted: that closing this leak alone is enough to reach
 * verifiedArtifacts > 0 within 25 iterations — that depends on the
 * code-reading step being reached at all, a separate mechanism this fix does
 * not touch. If it happens, that is a bonus observation, not a confirmed
 * prediction.
 *
 * No source file may be touched, and no new worker process may be started or
 * killed, until this reaches a terminal state.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";
import { buildQueryPlan, type FailureModeQuerySpec } from "../src/lib/agents/scientist/query-variants";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

/**
 * The three failure modes, described by symptom and mechanism family only.
 * Synonyms are generic technique vocabulary (the kind of terms that appear in
 * any retrieval/memory paper), never the name of a specific known project.
 */
const FAILURE_MODES: FailureModeQuerySpec[] = [
  {
    id: "ASSISTANT_TURN_REPRESENTATION_LOSS",
    symptom:
      "memory extraction discards assistant-authored turns, so facts stated only by the assistant never reach long-term memory",
    mechanismFamilies: [
      "conversational memory construction",
      "role-aware memory extraction",
      "dialogue segmentation for memory",
    ],
    synonyms: [
      "conversation memory granularity",
      "turn-level versus session-level memory",
      "speaker role attribution memory",
      "personalized conversational agent memory",
    ],
  },
  {
    id: "RETRIEVAL_ANCHOR_FAILURE",
    symptom:
      "escalation to raw source is anchored only to the single top-ranked retrieval hit, so a topically wrong top-1 pulls irrelevant content",
    mechanismFamilies: [
      "multi-hop retrieval",
      "graph based retrieval augmented generation",
      "retrieval candidate diversification",
    ],
    synonyms: [
      "spreading activation memory retrieval",
      "personalized pagerank retrieval",
      "reciprocal rank fusion retrieval",
      "associative memory graph agent",
    ],
  },
  {
    id: "TEMPORAL_REPRESENTATION_LOSS",
    symptom:
      "no session dates or temporal relations survive extraction, so cross-session date arithmetic and ordering questions cannot be answered",
    mechanismFamilies: [
      "temporal knowledge graph memory",
      "structured event time extraction",
      "timeline augmented retrieval",
    ],
    synonyms: [
      "bitemporal knowledge graph",
      "event time versus transaction time",
      "temporal fact validity agent memory",
      "time aware memory retrieval",
    ],
  },
];

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is not true in this process's env.");
    process.exit(1);
  }

  const queries = buildQueryPlan(FAILURE_MODES, 5, 15);
  console.log("Generated query plan (no project/repo names):");
  for (const q of queries) console.log("  -", q);

  const run = await createRun({
    userId: USER_ID,
    projectId: PROJECT_ID,
    researchGoal:
      "Znajdź ISTNIEJĄCE, ZMIERZONE lub ZWERYFIKOWANE W KODZIE rozwiązania dla trzech precyzyjnie zdefiniowanych failure modes agentowej pamięci długoterminowej. Nie wymyślaj nowych mechanizmów od zera — szukaj prior art.\n\n" +
      "A. ASSISTANT_TURN_REPRESENTATION_LOSS: pipeline ekstrakcji pamięci odrzuca tury autorstwa asystenta, więc fakty wypowiedziane wyłącznie przez asystenta nigdy nie trafiają do pamięci długoterminowej. Szukane: systemy pamięci konwersacyjnej, które świadomie decydują o granularności zapisu (tura vs sesja vs segment tematyczny) i/lub zachowują rolę mówcy, z realnym pomiarem wpływu na trafność retrievalu.\n\n" +
      "B. RETRIEVAL_ANCHOR_FAILURE: gdy mechanizm eskaluje z kompaktowej reprezentacji do surowego źródła, remedy jest zakotwiczone WYŁĄCZNIE do top-1 hita — gdy top-1 jest tematycznie zły, remedy dokłada nieistotny content. To pytanie o to, CO wciągnąć po decyzji o eskalacji, NIE o to, kiedy eskalować. Szukane: retrieval oparty o graf/wielokandydatowy/wieloetapowy, z pomiarem na benchmarku wymagającym łączenia informacji z wielu miejsc.\n\n" +
      "C. TEMPORAL_REPRESENTATION_LOSS: żadna reprezentacja (ani kompaktowa, ani surowy tekst) nie niesie znaczników czasu sesji, więc pytania wymagające arytmetyki dat między sesjami są nierozwiązywalne nawet przy poprawnym retrievalu. Szukane: systemy pamięci z jawną reprezentacją czasu (czas zdarzenia vs czas zapisu), temporalne grafy wiedzy, deterministyczna normalizacja dat w pipeline ekstrakcji.\n\n" +
      "HIERARCHIA DOWODU (ścisła): REPO_ARTIFACT_VERIFIED > CODE_VERIFIED > EXTERNAL_MEASURED > REPO_CLAIM > PAPER_CLAIM. Samo istnienie repozytorium lub jego README to REPO_CLAIM — NIGDY nie oznaczaj tego jako CODE_VERIFIED. Liczba gwiazdek NIE jest dowodem skuteczności i nie wolno jej cytować jako wsparcia. Raportuj każdego kandydata na klasie, którą jego dowód FAKTYCZNIE uzasadnia.\n\n" +
      "NIE proponuj: fine-tuningu, dostępu do hidden activations, provider-side training, direct weight updates. NIE proponuj identycznego designu co: inline temporal instruction w prompcie ekstrakcji, single-shot HyDE, embedding-cosine sample-and-cluster trigger z top-1-anchored remedy — wszystkie trzy już przetestowane i odrzucone.\n\n" +
      "Maksymalnie 1-3 kandydatów TOTAL (nie per failure mode). Każdy musi celować w DOKŁADNIE JEDEN z trzech powyższych problemów i mieć jawnie podaną klasę dowodu. Jeśli po przeszukaniu WSZYSTKICH wymaganych źródeł żaden kandydat nie spełnia kryteriów — zwróć zero. To jest poprawny wynik.",
    domain: "AI / machine learning — LLM agent memory",
    maxIterations: 25,
    maxRuntimeMinutes: 60,
    maxSources: 30,
    maxHypotheses: 6,
    maxModelCostUsd: 1.0,
    constraints: {
      // Drives evidence-class-aware source planning: requiring CODE_VERIFIED
      // now mechanically obliges searching a code host, and MetaReview cannot
      // return a no-candidates verdict until that actually happened.
      requiredEvidenceClasses: ["CODE_VERIFIED", "EXTERNAL_MEASURED"],
      retrievalPlan: {
        queries,
        sources: ["github", "openalex", "crossref", "pubmed"],
      },
    },
    sourceConfig: {
      github: { enabled: true, maxResults: 10 },
      openalex: { enabled: true, maxResults: 20 },
      crossref: { enabled: true, maxResults: 15 },
      pubmed: { enabled: true, maxResults: 10 },
      chembl: { enabled: false },
      uniprot: { enabled: false },
      alphafold: { enabled: false },
    },
  });

  console.log("\nVALIDATION_RUN_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
