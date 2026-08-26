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

## Setting up to work on this

```bash
git clone https://github.com/krapcys1-maker/nullius.git
cd nullius
corepack enable && corepack prepare pnpm@9.12.0 --activate
pnpm install
pnpm db:generate
```

`pnpm db:generate` is a separate step on purpose. Under pnpm, the `prisma generate`
that runs during `postinstall` sometimes writes the client where the runtime does not
look, and you get eighteen test files failing with `@prisma/client did not initialize`.
Running it once more, standalone, puts it in the right place. This was found by
cloning the published repository into an empty directory and following the README —
which is a habit worth keeping, since a long-lived `node_modules` hides it completely.

At this point 388 of the 477 tests already run:

```bash
pnpm test
```

For the rest, and for anything that touches the queue or persistence:

```bash
docker compose up -d
pnpm db:migrate
pnpm test          # all 477
```

Before opening a PR: `pnpm typecheck` and `pnpm test`. CI runs both on a clean
machine, plus a job that fails if the "388 with no services" number stops being true —
so a README claim cannot rot quietly.

To run the thing itself you need a model API key in `.env`; see the README. Nothing in
the test suite needs one.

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

## Conduct

[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). It is one page and comes down to: be decent
to people, be ruthless with claims. Showing that someone is wrong is the work here and
is never a reason to think less of them.

## Security

Do not open a public issue for anything involving credentials, data access, or escaping
the budget ceiling. [SECURITY.md](SECURITY.md) has the private reporting link — and a
short account of two credential leaks in this project's own tooling, which is worth
reading before you paste a config file anywhere.
