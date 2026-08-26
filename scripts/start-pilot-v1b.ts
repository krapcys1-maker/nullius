/**
 * Pilot V1b — fresh run, NOT reusing V1, same preregistered config
 * (docs/postmortems/2026-08-24-pilot-v0-remediation.md §8) after calibrating
 * ProximityAgent/RankingAgent/CompletionAssessorAgent (autonomy contract,
 * 2026-08-24). Everything else unchanged.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

async function main() {
  if (isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is true. Pilot V1b must run with memory OFF.");
    process.exit(1);
  }

  const run = await createRun({
    userId: USER_ID,
    projectId: PROJECT_ID,
    researchGoal:
      "Zbadaj, jakie mechanizmy pamięci LLM są regime-specific i jakie kombinacje mechanizmów z niezależnych systemów wyglądają obiecująco, ale nie były razem testowane.",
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

  console.log("PILOT_V1B_RUN_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
