# Contributing

The most useful contributions here are not features. They are demonstrations that
something the system claims is wrong.

## The house rule

Every change that touches an evidence decision must come with a test that **fails when
the fix is reverted**.

This is not ceremony. While building this, a fix was written for the evidence gate, the
whole suite stayed green — and reverting the fix *also* left it green. The gate had no
test at all; every existing test passed mechanism terms in directly, so the engine was
covered and its fuel was not. The defect it was meant to catch would have shipped.

So: write the fix, revert it, watch your test fail, restore it, watch it pass. Then
open the PR.

## Good first contributions

**Break the relevance gate.** Find a query that pulls in an unrelated domain. There is
a known one in the issues (turn-level conversation memory retrieving turn-level traffic
prediction). More cases make the gate better; a general fix would be excellent.

**Break the evidence gate.** Find a repository that gets `CODE_VERIFIED` without
implementing the mechanism. Every such case is a real bug and interesting on its own.

**Improve recall.** The agent finds mechanism families more reliably than specific
systems. If you know a retrieval strategy that would surface prior art the current
query-variant approach misses, that is the highest-value area.

## What a good bug report contains

- the query or goal that triggered it
- what the system concluded
- what the evidence actually supports
- the file and line, if you have it

"It seems wrong" is fine as a starting point, but the durable state — tool-call log,
task output, evidence rows — is where the answer lives, and citing it makes a report
actionable immediately.

## Style

Comments explain *why*, not *what*. If a constant has a strange value, the comment says
what happened that made it that value. Most of the constants here have such a story,
and losing it means someone eventually "cleans it up" and reintroduces the bug.
