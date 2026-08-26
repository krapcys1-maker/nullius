/**
 * V5 — the same request, the same goal text, the same query plan and the same
 * sources as V4. One deliberate difference: the budget.
 *
 * V3 ($0.2191) and V4 ($0.2007) both ended `completed_with_limit`. They did not
 * finish; they ran out of money. Comparing a truncated run to a truncated run
 * tells you about the truncation. V5 gets $1.00 so the pipeline can reach its
 * own verdict, and the comparison against V4 is stated with that confound in
 * the open rather than hidden.
 *
 * What is being measured, preregistered before launch:
 *  1. Does the repaired evidence gate change what earns CODE_VERIFIED? V3 gave
 *     it to a literature-search engine on the word "exactly"; the gate now also
 *     refuses a mechanism named only in a docstring.
 *  2. Does memory cooperate? A real recall against the production bank returns
 *     14 FINAL_HYPOTHESIS / 6 RUN_SUMMARY / 6 OPEN_QUESTION / 4 VERIFIED_EVIDENCE
 *     and zero negatives — verified immediately before this run, not assumed.
 *  3. What does the stagnation detector say afterwards? It is deliberately NOT
 *     wired into the pipeline for this run: V5 must stay architecturally
 *     identical to V4 or it stops being a comparison. The verdict is computed
 *     from durable rows after the fact, which is exactly why it was built to
 *     read them rather than to be called live.
 *
 * Held out, as in V3 and V4: no project, repository or author name appears in
 * the goal or the query plan.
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
