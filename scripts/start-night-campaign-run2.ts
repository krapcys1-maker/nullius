/**
 * Night Research Campaign V1, run 2 (2026-08-24).
 * NOT a continuation of run 1's literal mechanism (graph-to-parametric
 * consolidation) — Phase Zero's AAMR audit found that entire cluster
 * PRECONDITION_UNAVAILABLE at AAMR (scope.md explicitly excludes model
 * fine-tuning and model-internal activation access during this research
 * phase). Reframed per docs/postmortems/night-campaign-v1-state.md:
 *
 * AAMR's own MECHANISM_DEPENDENCY_SYNTHESIS_2026-08-24.md §4 already
 * identifies an open, still-unfilled dependency — a cheap, API-visible
 * signal to decide when a compact/summarized memory representation is
 * likely missing important information and should escalate to the
 * full/raw representation — and states explicitly that no candidate
 * signal was found in AAMR's own search. This run searches literature for
 * candidate signal designs that do NOT require model fine-tuning or
 * internal activation access (self-consistency sampling, semantic
 * entropy over sampled outputs, retrieval score margins, answerability/
 * completeness detection) — an AAMR_REQUEST-type target per the
 * campaign's own §9 taxonomy, explicitly complementary to (not
 * duplicating) AAMR's own pending Experiment #3.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is not true in this process's env.");
    process.exit(1);
  }

  const run = await createRun({
    userId: USER_ID,
    projectId: PROJECT_ID,
    researchGoal:
      "Zbadaj, jakie istnieją tanie sygnały niepewności lub kompletności informacji, możliwe do obliczenia wyłącznie z tekstu, embeddingów lub wyników retrievalu (bez dostępu do wewnętrznych aktywacji modelu i bez fine-tuningu) — np. self-consistency przez wielokrotne próbkowanie, entropia semantyczna z próbkowanych odpowiedzi, retrieval score margin, wykrywanie nieodpowiadalności (answerability), ocena kompletności dowodów (evidence completeness) — które mogłyby służyć jako wyzwalacz decyzji o eskalacji z kompaktowej/podsumowanej reprezentacji pamięci do pełnej/surowej reprezentacji, oraz które z tych sygnałów są najbardziej obiecujące do bezpośredniego, taniego testu.",
    domain: "AI / machine learning — LLM agent memory",
    maxIterations: 30,
    maxRuntimeMinutes: 45,
    maxSources: 25,
    maxHypotheses: 8,
    maxModelCostUsd: 0.3,
    sourceConfig: {
      chembl: { enabled: false },
      uniprot: { enabled: false },
      alphafold: { enabled: false },
    },
  });

  console.log("NIGHT_CAMPAIGN_RUN2_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
