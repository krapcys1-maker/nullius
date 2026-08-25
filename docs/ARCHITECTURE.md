# Architecture

A supervisor picks the next action from durable state. There is no in-memory plan: every
decision is derived from rows, so a worker restart changes nothing.

```
Initializer → Literature retrieval → Generation → Reflection → Proximity
           → Verification → Ranking → Evolution → Completion → MetaReview
```

That is the nominal order. What makes it a research process rather than a pipeline is
that it does not have to go forwards.

## Staleness

Verification is stale when sources arrived after it last completed. Ranking is stale
when *evidence rows* arrived after it last completed — keyed on evidence, not on
retrieval, because retrieval that stores nothing new changes nothing.

A stale stage re-runs. Bounded at 3 passes so a run cannot loop on it.

## The inquiry loop

Agents emit `recommendation` events carrying `queries`. Retrieval reads back which of
those have already been issued from the durable tool-call log and runs the rest.

The subtle failure here is worth stating because it is easy to reintroduce: the
supervisor and the retrieval agent must use **one** definition of "still to search". An
earlier version had the supervisor check `queries.length > 0` while retrieval skipped
anything already in the log. A spent recommendation therefore looked actionable
forever: schedule, issue nothing, recommendation still standing, schedule again.

## Coverage gating

Required evidence classes imply required providers. Demanding `CODE_VERIFIED`
mechanically obliges searching a code host. MetaReview cannot return "no qualifying
candidate exists" until every required provider was actually searched — if one was
not, the verdict is overridden to `INCOMPLETE_SOURCE_COVERAGE`, and the override is
recorded as a visible event rather than a silent rewrite.

Verdict vocabulary:

```
CANDIDATES_FOUND
NO_CANDIDATES_IN_SEARCHED_SOURCES
ZERO_QUALIFYING_CANDIDATES        (only when coverage is complete)
INCOMPLETE_SOURCE_COVERAGE
RETRIEVAL_FAILED
EVIDENCE_NOT_VERIFIED
```

## Circuit breaking

Consecutive same-fingerprint failures open a circuit. That alone is not enough: one
root cause can present with two signatures and alternate between them, resetting the
counter on every flip. A run-level failure budget, independent of fingerprint, is the
backstop.

## Budget

Two independent limits. In-process, a pre-dispatch estimator refuses to start a task it
cannot afford — checking spend *already incurred* is too late, because a multi-call
agent step can overshoot between supervisor ticks. External, a separate process polls
actual cost and force-cancels at a hard ceiling regardless of what the harness thinks.

## Memory

Recall once at run start, cached in its own table, injected into generation as its own
reserved prompt section — not through a shared context budget, where it competes with
objectives and plans and silently loses.

Retention distinguishes what the evidence showed:

```
supports              → VERIFIED_EVIDENCE
contradicts           → NEGATIVE_EVIDENCE
unsupported + source  → OPEN_QUESTION, marked "asserted but unverified"
unsupported, no source→ not retained (the model restating its own invention)
```

Epistemic class follows the source: a repository-backed claim is `REPO_CLAIM`, a
paper-backed one is `PAPER_CLAIM`, a sourceless one is `HYPOTHESIS`. Never
`PAPER_CLAIM` for something no paper backs.

## Forensics

Every number in a report is read from durable state — tool calls, task outputs,
evidence rows, events — never from an agent's summary of its own work. This is not
paranoia. A report once claimed a provider "ran 0 times" because a log file was
grepped; the calls were there, in the database, where the logger actually writes.
