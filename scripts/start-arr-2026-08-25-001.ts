/**
 * AAMR research request arr-2026-08-25-001 (2026-08-25), authorized run.
 * Bounded, single-purpose: targets exactly the three failure modes AAMR
 * named (ASSISTANT_TURN_REPRESENTATION_LOSS/GAP-004,
 * RETRIEVAL_ANCHOR_FAILURE/GAP-002b, TEMPORAL_REPRESENTATION_LOSS/GAP-003)
 * per RESEARCH_REQUESTS/2026-08-25_research_request_three-precise-failure-modes.md.
 * Not a broad memory survey — AAMR explicitly asked for existing, measured
 * solutions, not invented mechanisms, capped at 1-3 candidates total, with
 * WAITING_FOR_RESEARCH (zero candidates) an explicitly valid outcome.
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
      "Zbadaj, czy istnieją GOTOWE, ZMIERZONE (nie wymyślone od zera) rozwiązania dla TRZECH precyzyjnie zdefiniowanych, code-verified failure modes agentowej pamięci długoterminowej, zidentyfikowanych przez AAMR (zewnętrzny zespół testujący mechanizmy agentowej pamięci) po 16 zamkniętych eksperymentach (Ledger A-Q):\n\n" +
      "1. ASSISTANT_TURN_REPRESENTATION_LOSS (= GAP-004): pipeline ekstrakcji (as_records()) celowo odrzuca WSZYSTKIE tury assistant-role przed zapisem do pamięci (CUPMem-fair-comparison design), więc informacja obecna wyłącznie w wypowiedzi asystenta nigdy nie trafia do pamięci (11.2% pytań LongMemEval-S, kategoria single-session-assistant, strukturalnie zablokowana). Szukane: precedensy (kod/paper, nie tylko opis architektury) na SELEKTYWNE włączanie treści autorstwa asystenta do ekstrakcji pamięci — nie wszystkie treści assistant (to zepsułoby porównywalność i mogłoby duplikować/hałasować), tylko te odpowiadające bezpośrednio na pytanie usera lub niosące nową faktyczną informację, z mierzonym wynikiem (nie tylko opisem architektonicznym).\n\n" +
      "2. RETRIEVAL_ANCHOR_FAILURE (= GAP-002, część \"b\"): gdy mechanizm decyduje się eskalować z kompaktowej reprezentacji do surowego źródła, remedy jest zakotwiczone WYŁĄCZNIE do top-1 hita retrievalu (single-hop, deterministic pointer-follow) — gdy ten top-1 hit jest topically zły dla zapytania, remedy dokłada nieistotny surowy content. To NIE jest pytanie o to, KIEDY eskalować (już przetestowane jako semantic entropy / SUGAR-style trigger, DROP) — to pytanie o to, CO wciągnąć PO decyzji o eskalacji. Szukane: zmierzone podejścia do remedy-anchor-selection w systemach retrieval-augmented — multi-candidate raw injection, confidence-gated anchor selection, multi-hop pointer-follow.\n\n" +
      "3. TEMPORAL_REPRESENTATION_LOSS (= GAP-003): brak dat/relacji czasowych między sesjami uniemożliwia odpowiedź na pytania wymagające cross-session date arithmetic lub ordering, nawet gdy wszystkie potrzebne fakty są retrieved — żadna reprezentacja (ani compact, ani raw text dump) nie niesie session-level date stamps. Już przetestowane i nieudane: inline instrukcja ekstrakcji dat w prompcie (CALIBRATION_FAILED, model ignoruje) oraz read-side rendering session-timestampu (wąski regime, FAIL_ON_REPLICATION_GATE na najnowszej replikacji). Szukane: zmierzone przykłady structured-output temporal resolution w extraction pipelines — osobne, deterministyczne pole czasowe (Python stdlib datetime post-processing, bez LLM arithmetic), nie inline substitution.\n\n" +
      "Twarde ograniczenia: preferuj evidence_class EXTERNAL_MEASURED / CODE_VERIFIED / REPO_ARTIFACT_VERIFIED (nie PAPER_CLAIM ani INFERENCE bez wyraźnego oznaczenia jako słabszej klasy dowodu). NIE proponuj fine-tuningu, dostępu do hidden/internal activations, provider-side training, ani direct weight updates. NIE proponuj identycznego designu co: inline temporal instruction, single-shot HyDE, lub embedding-cosine sample-and-cluster trigger z top-1-anchored remedy (semantic entropy escalation gate) — wszystkie trzy już przetestowane i odrzucone — bez jawnego, nowego uzasadnienia różnicy. Maksymalnie 1-3 kandydatów TOTAL (nie per failure mode); jeśli więcej się kwalifikuje, wybierz najsilniejszy evidence_class i najniższy koszt testu. Jeśli ŻADEN kandydat nie spełnia rygorystycznych kryteriów (CAN_TEST_NOW, nie duplikat względem DO_NOT_REDISCOVER, celuje w DOKŁADNIE JEDEN z trzech powyższych problemów, tani causal contrast możliwy do zbudowania na już-zamrożonym kodzie AAMR), zwróć zero kandydatów — to jest poprawny, oczekiwany wynik (WAITING_FOR_RESEARCH), nie porażka.",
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

  console.log("ARR_2026_08_25_001_RUN_ID=" + run.id);
  console.log("status=" + run.status);
  console.log("memoryEnabled=" + isMemoryEnabled());
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => process.exit(0));
