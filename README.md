# nullius

*nullius in verba* — "take nobody's word for it." The Royal Society's motto, and the
design constraint for an autonomous research agent that is not allowed to tell you it
verified something it did not.

This repository documents the architecture, the failure modes, and the fixes from
building one. It is a field report, not a framework release: the interesting part is
not that the agent searches — every agent searches — but everything that had to be
built to stop it from *overstating what it found*.

---

## The one bug, wearing four costumes

Every serious defect found while building this turned out to be the same mistake:

> **confusing "we did not find it" with "it is not there."**

It showed up in four different subsystems, and each time it looked like a new problem.

**In search.** The pipeline required code-level evidence, never queried a code host,
and then reported that no qualifying candidate existed. A verdict about the world,
drawn from a hole in its own coverage.

**In code inspection.** Search terms were derived from the *research goal*, which is a
task description. The highest-frequency words of "identify systems that address
**exactly** one of three **failure** modes with measured **evidence**" are
`["failure", "exactly", "loss", "remedy", "evidence"]`. Searching source code for
those granted `CODE_VERIFIED` to a literature-search engine, because one C++ file
contained the word *"exactly"*.

**In the verdict.** A finding was justified by the first matching line rather than the
strongest one: a docstring bullet on line 700 got cited while the actual
implementation sat at line 2191 in the same match list.

**In memory.** This one was the worst, because it compounded. Evidence marked
`unsupported` (we found no source backing this) was stored in the same bucket as
`contradicts` (a source argues against this), then recalled to every later run under
the heading **PRIOR NEGATIVE RESULTS**. Across the whole history there were 111
`unsupported` rows and **zero** `contradicts`. So 100% of what memory offered as
"things that already failed" was merely unverified — including true statements like
*"HippoRAG constructs an OpenIE knowledge graph from the agent's memory corpus"*,
which the system was told, run after run, had been tried and failed.

Absence of evidence is not evidence of absence. An agent that cannot hold that
distinction will confidently report a negative result it has not earned.

---

## What the system does about it

### Evidence classes, and a gate that enforces them

```
REPO_ARTIFACT_VERIFIED  implementation + eval scripts + result artifacts, all read
CODE_VERIFIED           a named symbol in a named file, read and quoted
EXTERNAL_MEASURED       a benchmark number someone else measured, actually retrieved
REPO_CLAIM              a repository describing itself (README)
PAPER_CLAIM             a paper's own abstract
INFERENCE               reasoning over the above
HYPOTHESIS              asserted, unverified
```

The classes are not labels the model chooses. `CODE_VERIFIED` requires either a
multi-word mechanism phrase or **two distinct mechanism-specific terms** matched in
source that was actually fetched and read — and the verdict must name the file, the
line, the enclosing symbol, and the term that matched. A class nobody can trace back
to "where exactly I saw this" is not auditable, so it is not granted.

### Three outcomes, never two

```
CODE_VERIFIED      we looked and found it
CODE_NOT_VERIFIED  we looked and did not find it — NOT proof it does not exist
INSPECTION_FAILED  we could not look at all (rate limit, network, missing repo)
```

Collapsing the second and third is how a 403 becomes a research finding.

### New evidence invalidates old conclusions

When follow-up retrieval brings in sources after verification ran, verification goes
stale and re-runs. When new evidence lands after ranking, ranking goes stale and
re-runs. Observed end to end:

```
Verification → Ranking → follow-up retrieval → Verification #2
             → new evidence → Ranking #2
```

This is the difference between a research process and a report generator. New
information forces reconsideration of an earlier conclusion instead of being appended
to the end.

### The inquiry loop

An agent that says "to judge this I need evidence on X" must actually get X. Reflection
and proximity agents emit follow-up queries; a shared module decides which are still
unanswered by reading the durable tool-call log, so "there is new work" and "work
actually gets issued" cannot drift apart.

A real example of the follow-ups a run generated on its own, after finding candidates:

```
BRIDGE implementation and code for query-seeded Personalized PageRank in retrieval
PPNP code for personalized propagation on graphs
INITE Brain bitemporal memory storage implementation
```

That is the system going back to a specific finding and asking whether the mechanism
is *implemented* or merely *described*.

---

## What is still wrong

Kept public deliberately. See [Issues](../../issues) for the live list.

- The topical relevance gate admits noise. A query about conversational **turn-level**
  memory granularity retrieved a paper on **turn-level traffic flow prediction at road
  intersections**.
- A successful code inspection does not raise the evidence class of the hypothesis it
  supports — the inspection reports `CODE_VERIFIED`, the coverage counter stays at
  zero, and the final verdict correctly but unhelpfully says nothing was verified.
- The multi-term path of the evidence gate reports which terms matched but not where,
  so that half of the verdict is not directly checkable.
- Nothing protects the memory bank from concurrent operations. An admin rebuild can
  delete a bank while a run is reading from it.

---

## Built on

- [`arnavbathla/ai-scientist`](https://github.com/arnavbathla/ai-scientist) — the
  multi-agent research pipeline this started from
- **DeepSeek** — model provider, with a flash tier for cheap structured calls
- **Hindsight** — persistent semantic memory, self-hosted
- **BullMQ + Redis** — durable job orchestration with deterministic job ids
- **Prisma + PostgreSQL** — every run, task, source, claim and verdict is a row, so
  forensics read state rather than agent prose
- Sources: OpenAlex, Crossref, PubMed, GitHub

---

## Status

Working and validated against live runs: orchestration, the inquiry loop,
staleness-driven re-verification and re-ranking, code-inspection execution, honest
failure recording, budget discipline.

Fixed but not yet re-validated on a live run: the evidence gate, durable provenance,
the memory classifier.

Weak: recall. The agent finds mechanism families reliably and specific known systems
unreliably.

**Contributions welcome** — especially on the relevance gate and on recall. See
[CONTRIBUTING.md](CONTRIBUTING.md).
