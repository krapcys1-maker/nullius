# Where to start

Every item here is a real defect or a real gap, found by reading data from
actual runs. None of them is invented to give newcomers something to do, and
none needs you to understand the whole system first.

The house rule applies to all of them: a change touching an evidence decision
needs a test that **fails when the change is reverted**. See
[CONTRIBUTING.md](../CONTRIBUTING.md).

---

## Good first issues

### 1. Semantic deduplication of memory records

**Difficulty: moderate. No pipeline knowledge needed.**

The memory bank dedupes by hashing content. Identical strings collapse;
restatements do not. After a clean rebuild the bank holds 242 records drawn
from 32 sources — roughly seven memories per source, most of them the same
claim in different words. One repository alone accounted for fourteen.

Real pairs, from one source each:

```
"Bitemporal storage directly addresses temporal representation loss."
"Bitemporal storage directly addresses temporal representation issues."

"Reciprocal Rank Fusion can fuse alternative expansion points."
"Reciprocal Rank Fusion can re-rank search results from multiple queries."

"Sparse BM25 retrieval is a viable retention mechanism for long context."
"Sparse BM25 retrieval is effective for long conversations."
```

Two of them do not even agree: one says a repository provides *bitemporal graph
storage*, the other *bitemporal node storage*.

The interesting part is what to do when two records disagree. Silently keeping
one would be this project's recurring bug again — collapsing a distinction that
was real. A disagreement between two readings of the same source is a finding,
not noise.

Start at `src/lib/research-memory/dedup.ts`.

---

### 2. Make a successful code inspection raise the hypothesis's evidence class

**Difficulty: moderate. Touches the evidence ladder — read
[docs/EVIDENCE_CLASSES.md](EVIDENCE_CLASSES.md) first.**

Code inspection works: it opens repository files, finds a mechanism at a named
file, line and symbol, and refuses when the match is only prose. That verdict
then goes nowhere. The hypothesis it supports keeps whatever class it already
had, so the capability is decorative in the final report.

This is [issue #2](../../issues/2).

---

### 3. Protect the memory bank from concurrent operations

**Difficulty: moderate. Backend, no research domain knowledge needed.**

Nothing stops two writers touching the bank at once. A rebuild running while a
run retains its outputs is undefined behaviour today.

This is [issue #3](../../issues/3).

---

## Where the system is actually weak

Larger, and more valuable. Take one if you want to change what the agent can
do rather than fix what it gets wrong.

### 4. Retrieval runs out of things to search

A recent run completed 26 steps and last learned anything at step 10. Passes 6
through 13 fetched zero documents each — not filtered out, never found.

Part of that is now fixed: the follow-up requests were process prose being
posted to search engines verbatim ("No candidate has been assigned a justified
evidence class…"), and those are filtered. A stagnation detector also stops the
loop paying for steps that teach it nothing.

Neither makes retrieval find more. Once the planned queries are spent, the
system has no way to derive new ones from what it just learned. A mechanism it
discovered at step 4 should be able to seed a search at step 8; today it
cannot.

Start at `src/lib/agents/scientist/query-variants.ts`.

### 5. The relevance gate is lexical

A query about conversational **turn-level** memory once retrieved a paper on
**turn-level traffic flow prediction at road intersections**. Anchoring on the
run's domain helped; it is still term overlap.

This is [issue #1](../../issues/1). Note that a stricter gate is not obviously
better: in one run the gate rejected 42 of 56 retrieved documents. Over-filtering
and under-filtering look identical from the outside — the run finds nothing
either way — so any change here needs to show which of the two it moved.

### 6. Break the evidence gate

The standing invitation. Point the real inspector at a real repository and read
what it concludes:

```ts
import { inspectRepository, describeInspection } from "./src/lib/sources/code-inspection";

const r = await inspectRepository("owner/name", {
  phrases: ["personalized pagerank", "spreading activation"],
  terms: ["pagerank", "propagation"],
});
console.log(describeInspection(r));
for (const m of r.matches) console.log(m.file, m.line, JSON.stringify(m.snippetLine));
```

Set `GITHUB_TOKEN` first — unauthenticated GitHub allows 60 API calls an hour
and one inspection spends more.

Then ask what no test can: **is the cited line actually an implementation?**

Both directions matter. A false positive is embarrassing. A false negative is
invisible, and the entire verdict vocabulary exists so that "we did not find
it" never quietly becomes "it is not there".

---

## Why the bugs here look like this

Every serious defect found so far has been the same mistake wearing a new
costume: a real distinction gets computed, and then collapsed at the boundary.

- Search: a required source was never queried, and the run reported that no
  candidate existed.
- Code inspection: a docstring bullet was graded as an implementation, while
  the gate's own reason string said it was prose.
- Memory: 77 records sat in a bucket named `VERIFIED_EVIDENCE` while carrying
  classes that verify nothing — the labels have since been corrected.
- Retrieval: gap statements about the run were posted to academic search
  engines as query strings.

If you find something that looks like a different bug, check whether it is this
one again. It usually is.
