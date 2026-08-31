/**
 * V20 — the first run whose repository searches can return anything.
 *
 * BUILD UNDER TEST: 8afc274. Worker restarted after it; every earlier worker
 * killed and zero confirmed alive first.
 *
 * WHY V19 WAS STOPPED at 40 minutes and $0.3251. Its inspection pipeline was
 * sound and its search vocabulary finally covered all three failure modes —
 * both confirmed live in its own stored rows. It still could not have
 * succeeded, because of twenty GitHub repository searches it issued, NINETEEN
 * returned zero results. The queries were English sentences sent to an index
 * that matches names, descriptions and topics and ANDs every term:
 *
 *   "code-verified implementations of bitemporal memory extraction with
 *    epoch-day normalization"                                        -> 0
 *   "measured evaluations of multi-anchor retrieval fusion compared to
 *    top-1-anchored escalation"                                      -> 0
 *   "existing LLM agent memory systems code"                         -> 1
 *
 * The only one that returned anything was the shortest. That run required
 * CODE_VERIFIED — obtainable ONLY by reading repository code — and finished
 * with one repository out of sixteen sources, a Semantic Kernel mirror. The
 * emptiness was structural, and three runs in a row read it as "no such code
 * exists".
 *
 * FIXED SINCE V19 (8afc274): queries are reduced to at most three terms, with
 * hyphens split and this system's own evidence vocabulary removed —
 * "code-verified" and "external benchmark" are internal class names no
 * repository description contains. The cap is measured, not chosen: four
 * terms returned 0 live, three returned 2, two returned 5. Re-measured after
 * the fix, four of six previously-empty queries now return results.
 *
 * WHAT THIS RUN IS ACTUALLY TESTING. Earlier runs already NAMED candidates for
 * all three modes — Golem and HIPPMEM for mode A, BRIDGE and HippoRAG and PPNP
 * for mode B, INITE Brain for mode C — and asserted CODE_VERIFIED for them in
 * hypothesis prose while their own ledgers recorded REPO_CLAIM. The model had
 * real leads; the pipeline correctly refused to certify what it had not read.
 * Those names sit in this run's recalled memory, and "graphiti" and "hipporag"
 * resolve to getzep/graphiti and OSU-NLP-Group/HippoRAG on the live API. So
 * the question is no longer whether candidates exist. It is whether this
 * pipeline can now retrieve one, read its code, and say so honestly.
 *
 * PREREGISTERED — V19's fourteen carried forward unchanged, plus one the
 * query fix makes testable:
 *
 *  P1. >= 1 repository named in the final report was opened to depth
 *      CODE_INSPECTED or deeper.
 *  P2. >= 1 claim reaches CODE_VERIFIED. Zero a fourth time is a FAILURE.
 *  P3. EXTERNAL_MEASURED count is 0, a pass only if P2 passes alongside it.
 *  P4. retainRunOutputs retains >= 1 canonical memory record.
 *  P5. No circuit-breaker trip.
 *  P6. No provider marked completed having issued zero queries.
 *  P7. Cost <= the $2.50 cap and NO model call records a null cost.
 *  P8. audit-run.ts reports zero CRITICAL failures.
 *  P9. Zero calls fail with "terminated".
 * P10. Zero calls fail with "no visible content".
 * P11. Every record written to Memory A also appears in Memory B, field for
 *      field by dedupHash.
 * P12. The recalled context contains content earlier runs wrote, and is NOT
 *      exactly 8043 characters.
 * P13. Every stored code inspection carries its caveat fields.
 * P14. At most ONE rank-1 entry per tournament in the Ranking rows.
 * P15. NEW — this run retrieves >= 5 distinct GitHub repositories. V19 got 1
 *      out of 16 sources, V17 got 3 out of 23. Below 5 the inspection stage
 *      has too little to work with for P1 and P2 to mean anything, and a
 *      failure there would be about retrieval rather than about the world.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that retrieves the right repositories, reads their code and still finds no
 * qualifying candidate satisfies every prediction here. What is no longer
 * acceptable is concluding absence without having looked.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V19 header retained below for provenance.
 */

/**
 * V19 — the first run where a negative result has to be earned.
 *
 * BUILD UNDER TEST: ef4d9b4. Worker restarted after it; every earlier worker
 * killed and zero confirmed alive first.
 *
 * WHY V18 WAS STOPPED at three minutes and $0.0084: it would have spent eight
 * hours confirming a defect already measured. Of the 18 records V17 wrote to
 * memory, ONE reached the next run's prompt, and three consecutive runs
 * produced a context block of exactly 8043 characters — 2000 tokens x 4 plus
 * the truncation marker. The block was saturated every time.
 *
 * FIXED SINCE V17, each from measurement rather than judgement:
 *
 *   d619bf1  the prior-context block trimmed by characters, cutting whatever
 *            sat at the limit. Now drops whole RECORDS, takes from the largest
 *            section first, and states what it omitted. Budget 2000 -> 6000.
 *   d619bf1  deriveMechanismTerms drained each plan query in turn until its
 *            12-phrase budget ran out. In V17 the first TWO of ten queries
 *            took all twelve slots and the remaining eight contributed
 *            nothing — including every query for the retrieval-anchor and
 *            temporal failure modes. Every repository was searched with one
 *            mode's vocabulary, and the report then returned
 *            NO_CANDIDATE_FOUND for the other two: negatives about targets
 *            whose words never reached a line of code. Now round-robin;
 *            measured on V17's own queries, mode B goes 0 -> 3 phrases,
 *            mode C 0 -> 5, and the term list 4 -> 16 words.
 *   bf449db  coverage reported COMPLETE for evidence classes the pipeline
 *            cannot produce. Requiring CODE_VERIFIED obliged searching github,
 *            and github having been searched discharged it — but a github
 *            search yields REPO_CLAIM. V17 required CODE_VERIFIED and
 *            EXTERNAL_MEASURED (the latter unproducible by construction), was
 *            told "all required sources were searched", and on that basis
 *            three NO_CANDIDATE_FOUND verdicts passed the gate with zero
 *            repositories read.
 *   ef4d9b4  six caveats marking a search as partial were computed and dropped
 *            before persistence. V17 opened 12 of 48 files in its best
 *            candidate and skipped that repo's 336 KB implementation; the
 *            record showed neither.
 *   ef4d9b4  three ranking tournaments spliced into one ordered list — 16 rows
 *            with three rank-1 entries, one hypothesis at four different ranks
 *            in the same ten lines, feeding MetaReview's prompt.
 *   de1210f  VerificationAgent 9000 -> 20000 tokens. 22 of its 35 calls landed
 *            AT the old ceiling and four returned nothing at all.
 *
 * PREREGISTERED — V18's twelve carried forward unchanged, plus two the
 * partial-search work makes testable:
 *
 *  P1. >= 1 repository named in the final report was opened to depth
 *      CODE_INSPECTED or deeper.
 *  P2. >= 1 claim reaches CODE_VERIFIED. V16 and V17 both produced zero. Zero
 *      a third time is a FAILURE, and would mean the token budget and the
 *      vocabulary were not the binding constraints after all.
 *  P3. EXTERNAL_MEASURED count is 0, counting as a pass only if P2 passes
 *      alongside it. Both prior runs satisfied it vacuously.
 *  P4. retainRunOutputs retains >= 1 canonical memory record.
 *  P5. No circuit-breaker trip.
 *  P6. No provider marked completed having issued zero queries.
 *  P7. Cost <= the $2.50 cap and NO model call records a null cost.
 *  P8. audit-run.ts reports zero CRITICAL failures.
 *  P9. Zero calls fail with "terminated".
 * P10. Zero calls fail with "no visible content".
 * P11. Every record written to Memory A also appears in Memory B, field for
 *      field by dedupHash. Matching COUNTS are not agreement.
 * P12. This run's recalled context contains content V17 wrote, and the block
 *      is NOT exactly 8043 characters.
 * P13. NEW — every stored code inspection carries its caveat fields, and a
 *      partial search is distinguishable from an exhaustive one.
 * P14. NEW — the Ranking rows this run leaves behind contain at most ONE
 *      rank-1 entry per tournament, and MetaReview's prompt shows one
 *      hypothesis per rank.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that opens the right repositories, reads their code and still finds no
 * qualifying candidate satisfies every prediction here. What is no longer
 * acceptable is reaching that conclusion without having looked.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V18 header retained below for provenance.
 */

/**
 * V18 — first run with the verification budget set from measurement, and the
 * first with both memory banks live.
 *
 * BUILD UNDER TEST: bd00744. Worker restarted after it; every earlier worker
 * killed and zero confirmed alive first.
 *
 * WHAT V17 SETTLED. Streaming removed the sixty-second failure completely:
 * zero "terminated" errors against eleven in V16, a final report where V16
 * had none, 379 evidence rows against 31, 18 memory records against 0, and
 * no null-cost calls against 11. Six of its predictions passed.
 *
 * WHAT V17 DID NOT SETTLE, and why. Two predictions failed — no repository
 * reached CODE_INSPECTED, and no claim reached CODE_VERIFIED — off a single
 * measurable cause. VerificationAgent, the agent that opens and reads
 * repository code, had a 9000-token budget that deepseek-v4-pro shares
 * between its chain of thought and its answer. Twenty-two of its
 * thirty-five calls landed AT that ceiling and four returned nothing at all:
 * 9000 tokens billed, zero characters of content. Peak observed usage was
 * 11558 — 128% of the cap. So all three retrieved repositories stopped at
 * README_READ and nothing could rise above REPO_CLAIM.
 *
 * CHANGED SINCE V17:
 *   - VerificationAgent 9000 -> 20000, and RankingAgent 6000 -> 9000, taken
 *     from scripts/audit-token-headroom.ts rather than chosen. The other
 *     seven agents ran at 24-80% of their caps with nothing at the ceiling
 *     and are untouched: raising everything "to be safe" would have buried
 *     the two that needed it.
 *   - MEMORY_LAB_ENABLED=true. V17 wrote 18 records to Memory A and zero
 *     reached Memory B, because the Postgres-to-Postgres mirror was switched
 *     off — disabled, not broken. A parity experiment across banks that do
 *     not hold the same facts measures the gap, not the mechanism. The PAID
 *     Hindsight index sync stays off; it needs its own separate flag.
 *
 * PREREGISTERED — V17's list carried forward unchanged, plus the memory
 * questions this run is the first able to answer:
 *
 *  P1. >= 1 repository named in the final report was opened by THIS run to
 *      depth CODE_INSPECTED or deeper. V17: zero, all three stopped at
 *      README_READ.
 *  P2. >= 1 claim reaches CODE_VERIFIED. V16 and V17 both produced zero.
 *      Zero a third time is a FAILURE, not a partial success, and it would
 *      mean the token budget was not the binding constraint after all.
 *  P3. EXTERNAL_MEASURED count is 0, and it only counts as a pass if P2
 *      passes alongside it. Both prior runs satisfied P3 vacuously, by
 *      nothing climbing the ladder at all.
 *  P4. retainRunOutputs retains >= 1 canonical memory record.
 *  P5. No circuit-breaker trip.
 *  P6. No provider marked completed having issued zero queries.
 *  P7. Cost <= the $2.50 cap and NO model call records a null cost.
 *  P8. audit-run.ts reports zero CRITICAL failures.
 *  P9. Zero calls fail with "terminated".
 * P10. Zero calls fail with "no visible content". V17 had four, all
 *      VerificationAgent at its ceiling. This is the direct test of the
 *      budget change.
 * P11. NEW — every record this run writes to Memory A also appears in
 *      Memory B, field for field, compared by dedupHash. Matching COUNTS are
 *      not agreement: two banks can hold the same number of rows and differ
 *      on every field in them.
 * P12. NEW — this run's recalled prior-context block contains content that
 *      V17 wrote. Both earlier runs recalled exactly 8043 characters, which
 *      is consistent with them reading only the legacy seed. This is the
 *      test of whether the system actually carries knowledge forward between
 *      runs, as opposed to merely writing it down.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that opens the right repositories, reads their code and still finds no
 * qualifying candidate satisfies every prediction here.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V17 header retained below for provenance.
 */

/**
 * V17 — the same run, on a provider that no longer dies at sixty seconds.
 *
 * BUILD UNDER TEST: a3e3565 (only src/lib/models/deepseek.ts differs from V16's
 * af0b6c1 for anything this run executes). Worker restarted after it; every
 * earlier worker killed and zero confirmed alive first.
 *
 * WHY V16 FAILED, in one line: eleven of its twenty-eight model calls were
 * torn down between 60.4s and 60.7s while deepseek-v4-pro reasoned in silence
 * on a buffered connection. VerificationAgent — the agent that inspects code —
 * died four times in a row and opened the circuit breaker, so the run reached
 * its end with zero repositories opened, no claim above REPO_CLAIM, and no
 * final report at all. Five of eight predictions failed off that one cause.
 *
 * FIXED SINCE V16 (a3e3565):
 *   - calls stream, so bytes flow while the model reasons and no intermediary
 *     can mistake a long answer for a hung one.
 *   - stream_options.include_usage restores token counts; V16 recorded no cost
 *     for 11 of 28 calls and capped spend against an incomplete sum.
 *   - healthCheck streams too, so the probe uses the transport it vouches for.
 *   - an empty answer whose whole budget went to reasoning now THROWS with the
 *     numbers attached, instead of returning "" and surfacing downstream as a
 *     JSON schema error.
 *
 * PREREGISTERED — carried over unchanged from V16 so the comparison is honest,
 * plus two this run is uniquely able to test:
 *
 *  P1. >= 1 repository named in the final report was opened by THIS run to
 *      depth CODE_INSPECTED or deeper.
 *  P2. >= 1 claim reaches CODE_VERIFIED. V16 produced zero. Zero again is a
 *      FAILURE, not a partial success.
 *  P3. EXTERNAL_MEASURED claim count is 0. V16 also produced 0 — but VACUOUSLY,
 *      because nothing climbed the ladder at all. This time the number only
 *      means anything if P2 is satisfied alongside it.
 *  P4. retainRunOutputs retains >= 1 canonical memory record. V16 wrote none,
 *      because retain runs inside MetaReview and MetaReview never completed.
 *  P5. No circuit-breaker trip.
 *  P6. No provider marked completed having issued zero queries.
 *  P7. Total model cost <= the $2.50 cap, and NO model call records a null
 *      cost. V16 had 11 nulls; include_usage is supposed to have ended that,
 *      and this is the check that says whether it did.
 *  P8. audit-run.ts reports zero CRITICAL failures, having actually found a
 *      report, tasks and sources.
 *  P9. NEW — zero calls fail with "terminated". This is the direct test of the
 *      fix. One is a regression.
 * P10. NEW — for every agent, record whether it hit finish_reason "length".
 *      NOT a pass/fail: it is the measurement that decides the token budgets,
 *      which were deliberately left untouched rather than guessed at.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that opens the right repositories, reads their code and still finds no
 * qualifying candidate satisfies every prediction here.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V16 header retained below for provenance.
 */

/**
 * V16 — the first run after four audit rounds, and the first with memory on.
 *
 * BUILD UNDER TEST: af0b6c1 — 942 tests, tsc clean, working tree clean at that commit.
 * The only change after it is this line: pinning the hash necessarily makes
 * the header's own commit a child of the build it names. No source file under
 * src/ differs between af0b6c1 and the tree this run executes.
 * WORKER: started after that commit; every earlier worker killed and zero
 * confirmed alive first. A run whose source changes mid-flight measures
 * nothing — V6 looked like a dead guard and was a moved file.
 *
 * WHY THIS RUN EXISTS. Fifteen runs have been launched and none answered the
 * question. The honest reason to run again is not that the code looks better;
 * it is that four rounds of reading code cannot establish that a RUN works,
 * because auditing reads the code and a run executes it. Every claim made so
 * far is about components. This is the first end-to-end test.
 *
 * WHAT CHANGED SINCE V15 — the items that bear on these predictions:
 *
 *   ee9c112  findCorroboratingCode granted CODE_VERIFIED from a docstring plus
 *            a loose substring: "knowledge" matched inside "acknowledged", and
 *            `from knowledge_base import KB` corroborated "bitemporal knowledge
 *            graph". The strongest class obtainable without reproducing
 *            anything was reachable by coincidence.
 *   ee9c112  depthByRepo, keyed by repository, promoted EVERY claim citing that
 *            repo — including claims the inspected code said nothing about.
 *   eb0b970  buildContextBlock used `break` where it needed `continue`, so one
 *            oversized memory entry discarded every remaining entry; when it
 *            sorted first the function returned "", rendered to the prompt as
 *            the literal "(empty)". Resumed runs told a paid call the run had
 *            no objective, no plan and no criteria.
 *   eb0b970  buildSkillsBlock printed "the user has enabled the following
 *            skills — honor them" above an EMPTY list.
 *   eb0b970  DomainRetrievalAgent's verifier could not fail: every branch
 *            returned passed:true.
 *   eb0b970  verifyTask returned passed:true for an agent with no registered
 *            verifier, inside the function written to catch exactly that.
 *   eb0b970  getProviderCoverage listed only required-or-already-recorded
 *            providers, so a provider enabled and NEVER SEARCHED appeared
 *            nowhere — invisible to the fallback written to catch it.
 *   23db79d  REJECTED_HYPOTHESIS and FINAL_HYPOTHESIS shared one prompt section
 *            with nothing marking which was which, and the renderer dropped
 *            rejectionReason entirely. A later run read a refuted idea as a
 *            prior finding, with no stated cause.
 *
 * The V15 inflation is the reason predictions 2 and 3 are split. V15 satisfied
 * its own "at least one claim reaches CODE_VERIFIED or EXTERNAL_MEASURED" — by
 * promoting eighteen architectural descriptions to EXTERNAL_MEASURED, which is
 * the defect, not the result. A prediction a bug can satisfy is not a
 * prediction. So this run must clear CODE_VERIFIED on its own, and must NOT
 * produce inflated EXTERNAL_MEASURED alongside it.
 *
 * PREREGISTERED — numeric, falsifiable, written and committed before launch:
 *
 *  P1. At least 1 repository named in the final report was opened by THIS run
 *      to depth CODE_INSPECTED or deeper.
 *  P2. At least 1 claim reaches CODE_VERIFIED. No claim in 29 final reports
 *      ever did so honestly. If the run produces a report with a verdict and
 *      ZERO CODE_VERIFIED claims, that is a FAILURE, not a partial success:
 *      it would mean the evidence-class fix works on stored data and not on a
 *      live run.
 *  P3. EXTERNAL_MEASURED claim count is 0. An offline replay of V15's real
 *      stored rows under this build produced 0, against 18 before the
 *      per-claim cap. A non-zero count here means the cap does not hold on a
 *      live run, and each one must be checked by hand before it is believed.
 *  P4. retainRunOutputs retains >= 1 canonical memory record. This write path
 *      was inert for five runs because RESEARCH_MEMORY_ENABLED was unset;
 *      it is now true, and this is the first run to exercise it.
 *  P5. No circuit-breaker trip.
 *  P6. No provider marked completed having issued zero queries, and coverage
 *      does not read COMPLETE while an enabled evidence-capable provider was
 *      never searched.
 *  P7. Total model cost <= the $2.50 cap, and audit-run.ts's cost figure equals
 *      getModelCostUsd's for the same run. Historical runs cost $0.30-$0.90.
 *  P8. scripts/audit-run.ts reports zero CRITICAL failures — and does so having
 *      actually found a report, tasks and sources. That script once printed
 *      "All checks passed" for a run with none of the three, because every
 *      check was a falsifier and none a precondition.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that opens the right repositories, reads their code, and still finds no
 * qualifying candidate is a RESULT. Predictions 1-3 are about whether the
 * evidence ladder can be climbed at all, never about where this question
 * lands on it. Reporting zero qualifying candidates, with the ladder climbed
 * and the classes honest, satisfies every prediction here.
 *
 * HOW THIS RUN CAN STILL MISLEAD, stated in advance so it cannot be explained
 * away afterwards: P8 passing is the weakest of the eight. An audit script is
 * code, and this project's entire failure mode is code that reports success it
 * did not earn. P1-P4 are checked against durable rows by hand, not by that
 * script.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V15 header retained below for provenance.
 */

/**
 * V15 — the first run on a system whose 12 critical defects are all fixed.
 *
 * BUILD UNDER TEST: nullius b8bcf8b, working tree clean, CI green.
 * WORKER: fresh, started after b8bcf8b; workers predating it were killed and
 * zero confirmed alive first. GitHub verified live at the exact endpoint the
 * pipeline uses: GET /search/repositories -> HTTP 200.
 *
 * WHAT CHANGED SINCE V14. A five-agent audit of all 19,319 lines found ~60
 * defects, every one the same shape: an absence of signal recorded as a signal
 * of absence. All 12 critical ones are fixed, plus six more triaged as able to
 * falsify or kill a run. The ones that bear directly on this run:
 *
 *   bd4705d  inspection opened the 3 most RECENTLY RETRIEVED repositories, not
 *            the most relevant — across 39 runs, 108 repos were fetched and 15
 *            ever opened. This is why no claim in 29 reports ever exceeded
 *            REPO_CLAIM. Now ranked by mechanism vocabulary, cap 3 -> 6, and
 *            the take:30 recency truncation feeding it is gone.
 *   bd4705d  five of seven adapters never checked HTTP status; a 403 became
 *            "searched, found nothing" and the provider was then skipped for
 *            the rest of the run.
 *   643356a  a run without an explicit cost cap had NO cost cap; unknown costs
 *            summed as zero in both the in-run gate and the external guard;
 *            the run lock was never re-verified after acquisition.
 *   643356a  a pass that issued zero queries marked its provider "completed",
 *            so coverage reported COMPLETE for a provider that never answered.
 *   2bcb9d2  docstring bodies counted as code, granting CODE_VERIFIED to prose.
 *   b8bcf8b  VerificationAgent had no decline sentinel — the same circuit-breaker
 *            death that ended V7 and V8, in the one agent still missing it.
 *
 * PREREGISTERED:
 *  1. At least one repository named in the report is one the run actually
 *     opened. V14 retrieved SeCom, hippograph-pro and inite-brain-service,
 *     opened none of them, and then reported that only REPO_CLAIM evidence
 *     existed for SeCom — true solely because nobody looked.
 *  2. At least one claim reaches CODE_VERIFIED or EXTERNAL_MEASURED. No claim
 *     in 29 final reports ever has.
 *  3. No circuit-breaker trip, and no provider marked completed with zero
 *     queries issued.
 *
 * NOT PREDICTED: that the answer for any failure mode turns positive. A run
 * that opens the right repositories, reads their code, and still finds no
 * qualifying candidate is a RESULT — and after fourteen runs it would be the
 * first one worth believing. Prediction 2 is about whether the ladder can be
 * climbed at all, not about where this question lands on it.
 *
 * No source file may be touched, and no worker started or killed, until this
 * reaches a terminal state.
 */

/*
 * V14 header retained below for provenance.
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
import { buildQueryPlan } from "../src/lib/agents/scientist/query-variants";

const USER_ID = "cmt72l3tv0000x1ub4m3d2km9"; // demo@researchos.local
const PROJECT_ID = "cmt73vt6x0001ty02fpf8a2so"; // "AAMR — LLM Memory Mechanisms"

/**
 * The three failure modes, described by symptom and mechanism family only.
 * Synonyms are generic technique vocabulary (the kind of terms that appear in
 * any retrieval/memory paper), never the name of a specific known project.
 */
import { FAILURE_MODES } from "./v16-failure-modes";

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
