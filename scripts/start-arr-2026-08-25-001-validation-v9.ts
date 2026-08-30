/**
 * V9 — identical request, goal, query plan, sources and budget as V5-V8.
 *
 * BUILD UNDER TEST: nullius 77aaf91f9f77, working tree clean.
 *
 * V7 and V8 did not die from budget exhaustion or from the retrieval issues
 * this line of runs was originally testing. Both died from an unrelated
 * defect just found and fixed: RankingAgent/EvolutionAgent legitimately
 * declining (too few hypotheses to re-rank; hypothesis budget exhausted) was
 * indistinguishable from malfunctioning, because the agent's own explanation
 * was discarded before verification ran. Three consecutive declines
 * fingerprinted identically and tripped the deterministic-failure circuit
 * breaker: V7 at 19/26 steps, V8 at 8/26.
 *
 * PREREGISTERED:
 *  1. No task fails with fingerprint containing "produced no debate rounds"
 *     or "produced no new hypotheses" while the agent's own output carries a
 *     declinedReason sentinel — that specific circuit-breaker trip should not
 *     recur.
 *  2. The run reaches either max_iterations or a stopping reason unrelated to
 *     Ranking/Evolution — i.e. it should get at least as far as V5/V6 (26
 *     steps) unless something else legitimately stops it first.
 *
 * NOT predicted: better retrieval, more evidence, or a different verdict.
 * That question (does the process-work filter and stagnation guard help) is
 * still open and confounded by this defect in V7/V8 — a run that dies at step
 * 8 for an unrelated reason cannot inform it either way. This run exists to
 * clear that confound, not to re-litigate it.
 *
 * No source file may be touched until this reaches a terminal state.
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
