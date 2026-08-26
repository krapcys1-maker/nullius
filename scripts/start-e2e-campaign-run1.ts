/**
 * ResearchOS end-to-end research campaign V1, run 1 (2026-08-24).
 * Not another broad "which mechanisms are regime-specific" survey (V0-V2b
 * already covered that ground five times) — a narrow, memory-informed
 * follow-up question, directly continuing V2b's own top-ranked hypothesis
 * and its own open question #5:
 *
 *   "Graph-to-parametric consolidation is optimal only under frequent
 *    relational patterns and short context; vector retrieval dominates
 *    long-tail events" (V2b bestHypothesis, Elo 1031) — with the caveat
 *    "...unless a residual episodic vector store is retained."
 *   "Does graph-to-parametric consolidation exacerbate catastrophic
 *    forgetting of rare relational facts in a way that residual vector
 *    retrieval cannot fully mitigate?" (V2b open question)
 *
 * This run asks what concrete triggering mechanisms exist for that
 * residual retrieval — the natural next research question memory makes
 * visible, per the campaign's own framing (co już wiemy / czego nie
 * wiemy). Memory ON, architecture completely unchanged (frozen per
 * RESEARCH_MEMORY_V1_FROZEN) — this run recalls/retains through the
 * exact same pipeline V2b validated, on a fresh, narrower goal.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is not true in this process's env. This campaign uses memory normally (frozen architecture, not disabled).");
    process.exit(1);
  }

  const run = await createRun({
    userId: USER_ID,
    projectId: PROJECT_ID,
    researchGoal:
      "Zbadaj, jakie konkretne mechanizmy selektywnego (nie zawsze aktywnego) wyzwalania rezydualnego pobierania epizodycznego (na podstawie np. pewności, częstości występowania lub nowości faktu) zostały przetestowane lub opisane jako sposób ograniczenia katastroficznego zapominania rzadkich faktów relacyjnych w systemach konsolidujących pamięć grafową do parametrycznej, oraz które z nich nadają się do bezpośredniego, taniego testu.",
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

  console.log("E2E_CAMPAIGN_RUN1_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
