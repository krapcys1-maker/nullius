## What this changes

<!-- One or two sentences. What is different afterwards. -->

## Why

<!-- What went wrong, or what was missing. If there is an issue, link it. -->

Fixes #

---

## Checks

- [ ] `pnpm typecheck` clean
- [ ] `pnpm test` passes (Postgres + Redis up — see README for what runs without them)

## If this touches an evidence decision

Anything that changes what earns `CODE_VERIFIED`, what a verdict may say, what
reaches memory, or what counts as a relevant source:

- [ ] There is a test that **fails when this change is reverted**

Not "there is a test" — a test that *fails on revert*. The distinction is the reason
this box exists. A code-inspection gate in this repository once shipped with a full
green suite around it, and reverting the gate kept every test passing, because the
tests exercised the machinery and never the judgement. The engine was tested and its
fuel was not.

Say in the PR which test that is and what it asserts. If reverting is awkward to
demonstrate, describe the input that would have passed before and fails now.

## If this makes the system claim something new

- [ ] The claim is checked in code, not only in a prompt
- [ ] Failing to establish it produces a distinct outcome, not a silent downgrade

"We did not find it" and "it is not there" must remain different values all the way
to the output. Collapsing them is the bug this project keeps rediscovering.
