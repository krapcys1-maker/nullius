# Evidence classes

The point of a class is that it can be revoked. If every claim is "verified", the word
means nothing; the hierarchy only helps if a claim can *fail* to reach a level and be
reported honestly at the level it did reach.

## The ladder

| Class | What it requires | What it does NOT mean |
|---|---|---|
| `REPO_ARTIFACT_VERIFIED` | Implementation read, plus eval scripts and result artifacts present and read | That the results reproduce |
| `CODE_VERIFIED` | A named symbol in a named file, fetched and read, quoted with its line | That the code is correct or that it works |
| `EXTERNAL_MEASURED` | A benchmark number someone else measured, actually retrieved and read | That the measurement is sound |
| `REPO_CLAIM` | A repository describing itself in its README | Anything about the code |
| `PAPER_CLAIM` | A paper's own abstract | That the paper's claim replicates |
| `INFERENCE` | Reasoning over the above | Evidence |
| `HYPOTHESIS` | Asserted; no source | Evidence |

Star counts, download numbers and repository popularity are **not** evidence of
efficacy and may not be cited as support at any level.

## Why `REPO_CLAIM` exists as a separate rung

A README is the repository's own marketing. It is real evidence that the authors
*claim* a mechanism, and no evidence that the code implements it. Collapsing this into
`CODE_VERIFIED` is the single easiest way to make an agent sound rigorous while being
wrong.

A concrete case: a memory service's README described bitemporal storage with two
clocks per fact. That is a genuine `REPO_CLAIM`. The inspection then opened files and
found `src/eval/scenarios/bitemporal.scenarios.ts`, which exercises a
`(validFrom, validUntil, recordedAt, retractedAt)` coordinate system — that is
`CODE_VERIFIED` for *the eval scenarios existing*. It is still not evidence about the
storage layer, which was never read. Three different statements, three different
classes, one repository.

## The gate

`CODE_VERIFIED` is granted only when one of these holds:

1. A **multi-word mechanism phrase** matched — `"personalized pagerank"`,
   `"spreading activation"`, `"valid time"`. Specific enough to stand alone.
2. **Two distinct mechanism-specific terms** matched. One incidental word cannot carry
   a verdict.

Terms are drawn from mechanism vocabulary — the retrieval plan's queries and the
hypotheses' own mechanism text — never from the research goal, which is a task
description whose frequent words are process vocabulary.

Two further filters apply to what counts as a term at all:

- **Meta words** (`failure`, `exactly`, `evidence`, `candidate`, `verify`, `remedy`)
  describe the assignment, not any mechanism.
- **Generic domain words** (`memory`, `time`, `graph`, `level`, `retrieval`, `session`)
  are fine *inside* a phrase and worthless alone. In a repository about agent memory,
  `memory` and `time` co-occur in essentially every file.

Matching is whole-token. `fusion` must not match `confusion` — it did, once, and was
offered as mechanism evidence.

### Prose does not count on its own

A match inside a comment or a docstring is the repository describing itself. That is
`REPO_CLAIM`, one rung down. It counts toward `CODE_VERIFIED` only when a non-comment
line **in the same file** uses a distinctive word of the matched term — and then the
verdict cites that code line, not the comment. The comment is how the site was found;
the site is the evidence.

The distinction is not "comments are worthless". A `# personalized pagerank over the
candidate graph` sitting directly above `nx.pagerank(graph, personalization=seeds)` is
an annotation of a real implementation, and refusing it would trade an overclaim for a
false negative — the same error facing the other way. What does not count is a feature
list in a docstring above a body that does nothing.

This rule was added after the gate granted `CODE_VERIFIED` to
`OSU-NLP-Group/HippoRAG` on `HippoRAG.py:700` — the line
`- Personalized PageRank based re-ranking`, a bullet in the docstring of `retrieve`.
HippoRAG does implement personalized PageRank, at line 2168, which that inspection had
not read. A verdict that happens to be true about the world, reached from evidence that
does not support it, is still a broken instrument.

## Provenance is mandatory

A granted class carries, in durable storage:

```
repo, file, line, enclosing symbol, matched term, surrounding snippet,
searched terms, and the reason the verdict was reached
```

Without those a class is unfalsifiable. An early version stored only file, line and
symbol — dropping the matched term — and the stored verdict could not explain itself.
The record has to answer "where exactly did you see this?" months later, to someone
who was not there.

## Depth, separately from class

```
REPO_FOUND → README_READ → CODE_INSPECTED → BENCHMARK_FOUND → LOCALLY_REPRODUCED
```

Depth records how far the investigation got. Class records what the evidence supports.
They are related but not the same: an inspection can reach `BENCHMARK_FOUND` depth
(eval and result artifacts exist in the tree) while the claim it was checking stays at
`REPO_CLAIM`, because those artifacts were listed and never opened.
