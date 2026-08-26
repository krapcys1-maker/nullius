/**
 * Pilot V2b — memory ON, fixed integration (Fixes A-D), frozen S0 seed.
 * Identical config to V1b/V2 in every respect (2026-08-24 memory-integration
 * validation campaign §15). Same researchGoal, same limits, same model,
 * same retrieval policy, same agent prompts, same maxTokens, same
 * Verification/Ranking/Evolution order. Only intended experimental
 * difference from V1b: RESEARCH_MEMORY_ENABLED=true (same as V2) — the
 * difference from V2 itself is entirely in the memory *integration*
 * (reserved prompt budget, canonical metadata, recall-once, clean S0),
 * never in this config.
 *
 * NOTE: this script's own process env doesn't control whether the pipeline
 * actually recalls/retains — that's the WORKER process's env
 * (RESEARCH_MEMORY_ENABLED must be true there too, set separately when the
 * worker was started). This script's own isMemoryEnabled() check is just a
 * sanity guard so this launcher refuses to run under the wrong config.
 */
import "dotenv/config";
import { createRun } from "../src/lib/runs/service";
import { isMemoryEnabled } from "../src/lib/utils/env";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

async function main() {
  if (!isMemoryEnabled()) {
    console.error("REFUSING TO START: RESEARCH_MEMORY_ENABLED is not true in this process's env. Pilot V2b requires memory ON.");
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

  console.log("PILOT_V2B_RUN_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
