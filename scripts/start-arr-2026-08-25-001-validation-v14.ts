/**
 * V14 — the answer run, with the one defect that falsified V13's answer fixed.
 *
 * BUILD UNDER TEST: nullius f6ae34d, working tree clean.
 * WORKER: fresh, started after f6ae34d; the three workers from V13 were killed
 * and zero confirmed alive first.
 *
 * WHAT V13 ESTABLISHED. All four of its predictions held: GitHub coverage
 * COMPLETE with 9 stored documents (V11/V12: zero, all 74 calls HTTP 401),
 * 11 code inspections (V11/V12: zero), 0 process-work queries out of 45, and
 * zero task failures. The instrument works.
 *
 * WHY ITS ANSWER WAS STILL WRONG, in one place. V13 reported NO_CANDIDATE_FOUND
 * for all three failure modes and — because source coverage was COMPLETE —
 * the per-target gate correctly left those negatives standing as real
 * findings. For modes A and C that reading holds: only README-level support
 * existed. For mode B it does not. Inspection reached BENCHMARK_FOUND on
 * artemMprokhorov/hippograph-pro, matching reciprocal rank fusion in real code
 * at src/rrf_fusion.py:22, and the claim ledger could not see it:
 * maxEvidenceClassForSource() read the stored README and the provider name and
 * capped every GitHub source at REPO_CLAIM. The report then said "no code was
 * read" while eleven inspections had run. That is issue #2, open since
 * 2026-08-25, fixed in f6ae34d.
 *
 * So V13's negative for B was an artifact, and its negatives for A and C were
 * not. This run exists to find out which of those survives.
 *
 * ONE PARAMETER CHANGED FROM V13, and it is a correction of my own mistake.
 * V13 raised maxIterations 25 -> 40 to give the run room, and it still stopped
 * at 25 — because the binding limit was maxRuntimeMinutes, which I left at 60.
 * I turned the wrong knob and the extra iterations were never reachable.
 * Runtime now 60 -> 150, cost cap 1.5 -> 2.5 to match (V13 spent $0.44 for 67
 * minutes, so 150 minutes should land near $1.00).
 *
 * PREREGISTERED:
 *  1. At least one claim in the ledger reaches CODE_VERIFIED or
 *     EXTERNAL_MEASURED. Every run in this series so far has topped out at
 *     REPO_CLAIM, and V13 proved the evidence for better existed and could not
 *     reach the ledger.
 *  2. The run reaches more than 25 iterations — i.e. runtime was genuinely the
 *     binding limit in V13 and is no longer.
 *  3. GitHub coverage COMPLETE, zero SUSPECT queries, zero circuit-breaker
 *     trips: the V13 properties do not regress.
 *
 * NOT PREDICTED: that the verdict for any failure mode turns positive. If B
 * still comes back NO_CANDIDATE_FOUND *after* the evidence reaches the ledger,
 * that is the answer and it is a real one. Prediction 1 is about whether the
 * ladder can be climbed at all, not about where this particular question lands
 * on it. A run that reaches CODE_VERIFIED on some claim and still finds no
 * qualifying candidate for the three modes would confirm both the fix and the
 * negative result — that is a coherent and useful outcome, not a
 * contradiction.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V13 — THE FIRST RUN INTENDED TO ANSWER THE QUESTION, not to test the tool.
 *
 * BUILD UNDER TEST: nullius 4c5e203, working tree clean.
 * WORKER: fresh `tsx src/workers/index.ts`, PIDs 35344/41964/40776, started
 * after the newest fix (safe-json.ts, mtime 08:42:39). Three workers from
 * 07:07:39 — predating all four fixes — were found and killed first; zero
 * confirmed alive before this one started.
 * GITHUB: verified live immediately before launch, against the exact endpoint
 * the pipeline uses: GET /search/repositories -> HTTP 200.
 *
 * Every prior run in this series was really a test of the instrument. V7 and
 * V8 died on a circuit breaker that mistook a correct decline for a
 * malfunction. V9 was void — a stale worker ran pre-fix code. V10 and V11
 * spent 40% and 47% of their searches on the pipeline's own todo list. V11 and
 * V12 made every GitHub call against an expired token and recorded all of them
 * as clean.
 *
 * Four fixes since, all revert-verified and CI-green:
 *   d089e81  a handled provider failure is recorded as a failure
 *   7288201  replay harness — recorded provider responses, offline
 *   04a0174  coverage gate applied per target, not only per run
 *   4c5e203  a length-truncated retry gets more room, not the same wall
 *
 * TWO PARAMETERS CHANGED, deliberately and disclosed: maxIterations 25 -> 40
 * and maxModelCostUsd 1.0 -> 1.5. Every healthy run so far stopped at the
 * iteration limit rather than at a natural end, so 25 was measuring the limit,
 * not the question. V12 spent $0.32 for 25 iterations; 40 should land near
 * $0.55, and with GitHub actually answering there is more real work to do.
 * This makes V13 a worse controlled experiment and a better attempt at an
 * answer — which is the trade this run is for.
 *
 * PREREGISTERED:
 *  1. GitHub coverage is `completed`, not `failed`, and the run stores at
 *     least one github SourceDocument. V11 and V12 both stored zero.
 *  2. At least one code inspection runs (a task whose output carries a
 *     non-empty codeInspections array). Zero in V11 and V12; ten in V10.
 *  3. Zero SUSPECT queries from scripts/audit-query-leak.ts, and zero
 *     process-work strings on a hand read of the full query list.
 *  4. No task fails with a Ranking/Evolution verification fingerprint, and no
 *     task fails with TRUNCATED_BEFORE_JSON at the same ceiling twice.
 *
 * NOT PREDICTED — and this is the point of stating it now: that any candidate
 * reaches CODE_VERIFIED, or that the answer for failure modes A and C is
 * positive. A run that searches honestly and returns "no qualifying candidate
 * for A" is a RESULT, not a failure, and must not be read as one. What would
 * falsify the work is a run that cannot tell the two apart — and that is
 * exactly what predictions 1 and 2 test.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V12 — identical request, goal, query plan, sources and budget as V5-V11.
 *
 * BUILD UNDER TEST: nullius dc1eed8, working tree clean.
 * WORKER UNDER TEST: fresh `tsx src/workers/index.ts`, PIDs 14460/40036/38272,
 * created 2026-08-30 07:07:39 local — after completion.ts's mtime of 06:54:24.
 * Three stale workers created 06:23:03 (i.e. predating the fix) were found and
 * killed first; zero were confirmed alive before this one started. See memory
 * pin-the-build-before-measuring.md — a live-but-stale worker is how V9's
 * result was voided.
 *
 * WHAT V11 SETTLED. The Ranking/Evolution sentinel fix is holding: V10 and V11
 * both ran to max_iterations (25/25) with zero failed tasks and no circuit
 * breaker. V11 cost $0.29.
 *
 * WHAT V11 EXPOSED, and what this run tests. V11's Prediction 1 held in its
 * literal wording — no query matched the three markers added after V10 — and
 * that turned out to be nearly meaningless. The leak did not stop; it changed
 * register again, for the ninth time. V11 spent 40 of its 86 search calls
 * (47%, worse than V10's 40%) on six process-work topics, each dispatched
 * twice (verbatim + keyword-extracted):
 *
 *   "Complete evolution passes and final ranking according to the evidence hierarchy."
 *   "Exclude any candidate using rejected designs or unsupported claims."
 *   "Expand the source corpus beyond the four stored sources to support ..."
 *   "Final candidate list (0-3) with explicit evidence class and exact failure-mode mapping"
 *   "Final report including references, falsification criteria, limitations, open questions ..."
 *   "Verification that each candidate is an existing measured or code-verified system ..."
 *
 * Every one of those is a near-verbatim echo of this pipeline's own checklist,
 * which completion.ts prints into the CompletionAssessorAgent prompt
 * ("Source corpus sufficient or limitations explicit", "Final report will
 * include references, falsification criteria, next steps, limitations, open
 * questions"). The model was asked for "missingWork" with no statement of what
 * that field is for, so it returned the checklist, and the checklist was
 * dispatched to PubMed.
 *
 * THE FIX UNDER TEST: completion.ts now asks for `externalKnowledgeGaps` as a
 * field separate from `missingWork`, with an explicit prompt description of
 * the difference (internal steps for the pipeline vs. facts that must be found
 * outside), and the query-generating code reads the new field. isProcessWork()
 * remains as defense-in-depth. This is a change of what the model is asked
 * for, not another regex over what it happens to say — nine rounds of the
 * latter is the evidence that the latter does not converge.
 *
 * PREREGISTERED:
 *  1. `tsx scripts/audit-query-leak.ts <runId>` reports 0 SUSPECT queries.
 *     This is the real test and it is deliberately strict: the SUSPECT signal
 *     is independent of isProcessWork(), so unlike V11's prediction it cannot
 *     be satisfied by the leak merely changing wording. It catches 10 of
 *     V11's 12 leaked strings, so a repeat of V11 fails this outright.
 *  2. Process-work share of search calls drops below 10% (V10: 40%, V11: 47%),
 *     counted by hand from `--all` — because the heuristic missed 2 of V11's
 *     12, a clean automated report is necessary but not sufficient.
 *  3. No circuit-breaker trip on RankingAgent/EvolutionAgent (regression
 *     check on the V10 fix, not the question here).
 *
 * NOT PREDICTED: verifiedArtifacts > 0, a different final verdict, or more
 * evidence rows. Freeing ~45% of the search budget should help the run get
 * further, but whether it reaches the code-reading step within 25 iterations
 * depends on mechanisms this change does not touch. If it happens it is an
 * observation, not a confirmed prediction — and if the verdict stays
 * EVIDENCE_NOT_VERIFIED that does not falsify anything above.
 *
 * No source file may be touched, and no worker process started or killed,
 * until this reaches a terminal state.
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
    maxIterations: 40,
    maxRuntimeMinutes: 150,
    maxSources: 30,
    maxHypotheses: 6,
    maxModelCostUsd: 2.5,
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
