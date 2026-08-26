/**
 * arr-2026-08-25-001, CONTINUATION (2026-08-25) of run
 * cmt88rag60001p6crgu9coq5p — that run is a genuine partial result, not a
 * closure. It hit max_iterations before completing evidence-class
 * verification, several retrieved sources were topic-mismatched (cited as
 * support despite being about unrelated domains), and its initial memory
 * recall failed open on a query-length limit (fixed in pipeline-bridge.ts
 * this same session — see buildRecallQuery()). Status stays
 * WAITING_FOR_RESEARCH, not closed, until either a qualifying candidate is
 * delivered or a genuinely thorough search still finds none.
 *
 * Deliberately smaller and narrower than the first run: no broad survey,
 * exactly the three named failure modes, explicit search terms per mode,
 * and a stricter evidence bar (do not promote INFERENCE/HYPOTHESIS into
 * candidate evidence; a GitHub README alone is REPO_CLAIM, not
 * CODE_VERIFIED). Honest, structural caveat baked into the goal itself:
 * ResearchOS's own literature retrieval is pubmed/openalex/crossref only —
 * there is no GitHub/code-repo search source in this codebase
 * (src/lib/sources/ has no such provider, and there is no generic
 * URL-fetch tool available to any agent — confirmed by direct
 * inspection, not assumed). Any GitHub/code claim this run makes must be
 * flagged as unconfirmed-by-ResearchOS-itself; a separate, external
 * verification pass (outside this run, $0, by the orchestrating agent)
 * checks the top candidate(s) before any handoff is finalized.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"
const PRIOR_RUN_ID = "cmt88rag60001p6crgu9coq5p";

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is not true in this process's env.");
    process.exit(1);
  }

  const run = await createRun({
    userId: USER_ID,
    projectId: PROJECT_ID,
    researchGoal:
      `To jest KONTYNUACJA runu ${PRIOR_RUN_ID}, nie nowe, szerokie poszukiwanie. Ten poprzedni run: (a) nie zdążył zweryfikować evidence_class żadnej hipotezy przed limitem iteracji, (b) kilka retrieved źródeł było tematycznie niedopasowanych mimo cytowania jako wsparcie (paper o GIS, przegląd LLM w chemii — żadne nie dotyczy pamięci agentowej), (c) initial memory recall failed na limicie długości zapytania (już naprawione). Cel: TYLKO trzy poniższe failure modes, TYLKO zmierzone/zweryfikowane precedensy — nie wymyślaj nowych mechanizmów.\n\n` +
      "A. ASSISTANT_TURN_REPRESENTATION_LOSS: szukaj konkretnie: role-complete memory extraction, conversation-turn preservation w agent memory, source-role aware extraction, extraction completeness verification, assistant/user attribution preservation w pamięci długoterminowej agenta.\n\n" +
      "B. RETRIEVAL_ANCHOR_FAILURE (post-escalation anchor selection, NIE trigger-selection — to już przetestowane i odrzucone jako semantic entropy gate): szukaj: multi-anchor retrieval, retrieval diversification, neighborhood/session expansion po słabym top-1, query-independent raw fallback, retrieval repair strategies.\n\n" +
      "C. TEMPORAL_REPRESENTATION_LOSS: szukaj: explicit event-time representation w extraction pipelines, temporal normalization, session-date preservation, temporal graph / timeline augmentation dla agent memory, deterministic temporal resolvers (nie LLM-based).\n\n" +
      "HIERARCHIA DOWODU (ścisła): preferuj REPO_ARTIFACT_VERIFIED > CODE_VERIFIED > EXTERNAL_MEASURED > PAPER_CLAIM. NIGDY nie promuj INFERENCE ani HYPOTHESIS do statusu kandydata. WAŻNE STRUKTURALNE OGRANICZENIE: ResearchOS's własny retrieval to WYŁĄCZNIE pubmed/openalex/crossref — nie ma dostępu do GitHub search ani code inspection w tym runie. Jeśli źródło WSPOMINA repozytorium/kod, oznacz to jako 'repo mentioned, availability unconfirmed by this run' — NIE jako CODE_VERIFIED czy REPO_ARTIFACT_VERIFIED bez realnej inspekcji, której ten run wykonać nie może. To zostanie zweryfikowane osobno, poza tym runem.\n\n" +
      "RELEVANCE GATE (ręczny, bo nie ma go w pipeline): przed użyciem jakiegokolwiek źródła jako evidence, sprawdź czy ono FAKTYCZNIE dotyczy: persistent/long-term agent memory, memory retrieval, memory representation, LUB temporal/state memory w kontekście agentowym. Ogólny przegląd LLM w medycynie/chemii/GIS/innej domenie NIE jest evidence tylko dlatego, że używa podobnych słów kluczowych (np. 'extraction', 'representation'). Jeśli źródło nie przechodzi tego testu, NIE cytuj go jako wsparcie, nawet pośrednie.\n\n" +
      "NIE proponuj identycznego designu co: inline temporal instruction (Entry E, FAILED), single-shot HyDE (Entry M, DROP), embedding-cosine sample-and-cluster trigger z top-1-anchored remedy (Entry Q, FAILED) — bez jawnego uzasadnienia różnicy. NIE proponuj fine-tuningu, hidden activations, provider-side training, direct weight updates.\n\n" +
      "Maksymalnie 1-3 kandydatów TOTAL. Jeśli po tym prawdziwie ukierunkowanym poszukiwaniu żaden kandydat nadal nie spełnia wszystkich kryteriów (CAN_TEST_NOW, nie duplikat, celuje w dokładnie jeden failure mode, realny zmierzony/zweryfikowany precedens, nie tylko generyczna technika zastosowana do nowego kontekstu) — zwróć zero. To dalej jest poprawny wynik (WAITING_FOR_RESEARCH), ale tym razem oparty o faktycznie ukierunkowane, zdyscyplinowane poszukiwanie, nie szeroki survey.",
    domain: "AI / machine learning — LLM agent memory",
    maxIterations: 20,
    maxRuntimeMinutes: 30,
    maxSources: 20,
    maxHypotheses: 6,
    maxModelCostUsd: 0.15,
    constraints: {
      retrievalPlan: {
        queries: [
          "selective assistant turn inclusion episodic memory extraction agent",
          "conversation turn preservation attribution memory extraction measured",
          "multi-candidate anchor selection retrieval augmented generation confidence",
          "retrieval diversification neighborhood expansion after weak top-1 retrieval",
          "explicit event time representation structured extraction pipeline agent memory",
          "temporal normalization session date preservation LLM agent memory benchmark",
        ],
        sources: ["pubmed", "openalex", "crossref"],
      },
    },
    sourceConfig: {
      chembl: { enabled: false },
      uniprot: { enabled: false },
      alphafold: { enabled: false },
    },
  });

  console.log("ARR_2026_08_25_001_CONTINUATION_RUN_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
