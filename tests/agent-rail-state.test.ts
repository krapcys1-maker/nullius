import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentRail, AGENT_RAIL, agentRailState } from "@/components/run/agent-rail";

// The app compiles JSX with Next's automatic runtime, so agent-rail.tsx does
// not import React. Vitest's esbuild uses the classic transform, which emits a
// bare `React.createElement` resolved from the global scope — supplying it here
// lets the component render without changing the shared vitest config.
// `createElement` is only reached when a component actually renders, which is
// after this line runs.
(globalThis as unknown as { React: typeof React }).React = React;

/**
 * The run rail rendered a dead run as a finished one.
 *
 * `const done = completed.has(a.key) || isTerminal;` — and isTerminal includes
 * "failed" and "cancelled". A run that died at Generation therefore drew all
 * twelve agents in the completed style, identical to a run that finished all
 * twelve. The rail is what anyone looks at first to see how far a run got, and
 * it answered "all the way" precisely on the runs where the answer mattered.
 *
 * `completed` is built in run-view.tsx from tasks with status "completed", so
 * it is the only evidence in the component that an agent ran at all.
 */

const ALL_KEYS = AGENT_RAIL.map((a) => a.key);
const state = (args: Partial<Parameters<typeof agentRailState>[0]> & { agentKey: string; status: string }) =>
  agentRailState({
    agentName: `${args.agentKey}Agent`,
    currentPhase: null,
    completed: new Set<string>(),
    phases: [],
    ...args,
  });

describe("agentRailState", () => {
  it("does not call an agent done just because the run is over", () => {
    for (const status of ["failed", "cancelled", "completed", "completed_with_limit"]) {
      expect(
        state({ agentKey: "Generation", status }),
        `a "${status}" run reported Generation as done without a completed task`,
      ).toBe("never_ran");
    }
  });

  it("marks an agent done only on the evidence of its own completed task", () => {
    expect(state({ agentKey: "Generation", status: "failed", completed: new Set(["Generation"]) })).toBe("done");
    expect(state({ agentKey: "Generation", status: "running", completed: new Set(["Generation"]) })).toBe("done");
  });

  it("distinguishes an agent still waiting its turn from one that never got one", () => {
    // Same absence of a completed task; the run being over is what separates
    // "hasn't happened yet" from "is never going to".
    expect(state({ agentKey: "MetaReview", status: "running" })).toBe("pending");
    expect(state({ agentKey: "MetaReview", status: "failed" })).toBe("never_ran");
  });

  it("shows the current phase as active only while the run is live", () => {
    expect(state({ agentKey: "Generation", status: "running", currentPhase: "generation", phases: ["generation"] })).toBe(
      "active",
    );
    // A run that died mid-phase has no active agent — it has an unfinished one.
    expect(state({ agentKey: "Generation", status: "failed", currentPhase: "generation", phases: ["generation"] })).toBe(
      "never_ran",
    );
  });

  it("keeps a deliberately skipped agent distinct from one that silently never ran", () => {
    expect(
      state({ agentKey: "DomainRetrieval", status: "failed", disabled: new Set(["DomainRetrievalAgent"]) }),
    ).toBe("disabled");
  });
});

describe("AgentRail rendering", () => {
  const render = (status: string, completed: string[]) =>
    renderToStaticMarkup(
      React.createElement(AgentRail, { currentPhase: null, status, completed: new Set(completed) }),
    );

  it("a run that died at Generation does not render as a clean run", () => {
    // This is the defect in one assertion: with `done = completed.has(key) ||
    // isTerminal`, these two markups were byte-identical.
    const died = render("failed", ["Initializer", "Supervisor", "LiteratureRetrieval"]);
    const clean = render("completed", ALL_KEYS);
    expect(died).not.toBe(clean);
  });

  it("names the agents that never ran, in words rather than only in colour", () => {
    const died = render("failed", ["Initializer", "Supervisor", "LiteratureRetrieval"]);
    const doneCount = died.match(/data-agent-state="done"/g)?.length ?? 0;
    const neverRanCount = died.match(/data-agent-state="never_ran"/g)?.length ?? 0;

    expect(doneCount).toBe(3);
    expect(neverRanCount).toBe(AGENT_RAIL.length - 3);
    expect(died).toContain("did not run");
  });

  it("a genuinely complete run still shows every agent as done", () => {
    const clean = render("completed", ALL_KEYS);
    expect(clean.match(/data-agent-state="done"/g)?.length ?? 0).toBe(AGENT_RAIL.length);
    expect(clean).not.toContain("did not run");
  });
});
