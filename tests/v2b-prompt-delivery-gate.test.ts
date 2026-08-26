import { describe, it, expect, vi } from "vitest";

/**
 * [SANITY GATE] Memory-integration validation campaign, §13 "Strong prompt
 * delivery test" — before spending money on pilot V2b, prove a real S0
 * record is traceable all the way through: recall -> cached
 * ResearchRunMemoryContext -> GenerationAgent's actual, real userPrompt
 * string. Also covers §28's "real-prompt-contains-memory" and
 * "recall-exactly-once" minimum tests, exercised end to end rather than
 * against mocked helpers.
 *
 * Deliberately NOT a fully-mocked unit test: tests/generation-maxtokens.test.ts
 * already proves the calibrated maxTokens value with prisma/pipeline-bridge
 * fully mocked, which is exactly the kind of test that would NOT have
 * caught pilot V2's real bug (recalled memory computed correctly but never
 * actually spliced into the prompt array). This test mocks only the
 * unavoidable boundary — the LLM call itself (@/lib/agents/core/prompt),
 * plus two trivial infra deps (@/lib/models/router, @/lib/agents/core/events)
 * — and lets prisma, @/lib/agents/core/memory, and
 * @/lib/research-memory/pipeline-bridge run for real, against the real
 * local Postgres + Hindsight containers. It inspects the literal string
 * GenerationAgent would have submitted to the model.
 *
 * Requires RESEARCH_MEMORY_ENABLED=true, Hindsight running with the S0
 * seed present (scripts/seed-research-memory.ts against a bank matching
 * data/research-memory/v2b-seed-s0.json). Skips — does not fail — when
 * memory is disabled, so `pnpm test`/CI without the Docker memory stack up
 * stays green; run explicitly with the memory env vars set to actually
 * exercise the gate (see docs/RESEARCH_MEMORY_ARCHITECTURE.md).
 */

vi.mock("@/lib/models/router", () => ({
  ModelRouter: { for: vi.fn().mockReturnValue({ name: "fake", model: "fake-1" }) },
}));
vi.mock("@/lib/agents/core/events", () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }));
const { runAgentJsonMock } = vi.hoisted(() => ({
  runAgentJsonMock: vi.fn().mockRejectedValue(new Error("intentional test short-circuit — prompt already captured")),
}));
vi.mock("@/lib/agents/core/prompt", () => ({ runAgentJson: runAgentJsonMock }));

import { prisma } from "@/lib/db/prisma";
import { runGeneration } from "@/lib/agents/scientist/generation";
import { ensureRunMemoryContext } from "@/lib/research-memory/pipeline-bridge";
import { isMemoryEnabled } from "@/lib/utils/env";

const V2B_RESEARCH_GOAL =
  "Zbadaj, jakie mechanizmy pamięci LLM są regime-specific i jakie kombinacje mechanizmów z niezależnych systemów wyglądają obiecująco, ale nie były razem testowane.";
const TEST_RUN_ID = "v2b-sanity-gate-prompt-delivery-test";

describe.skipIf(!isMemoryEnabled())("[SANITY GATE] V2b: prior memory reaches GenerationAgent's real prompt", () => {
  it("traces a real S0 record through recall -> cached context -> the final GenerationAgent userPrompt, and recall does not repeat", async () => {
    await prisma.researchRunMemoryContext.deleteMany({ where: { runId: TEST_RUN_ID } }); // idempotent re-run of this gate

    // --- Recall + cache (what InitializerAgent does at run start) ---
    await ensureRunMemoryContext(TEST_RUN_ID, V2B_RESEARCH_GOAL);
    const cached = await prisma.researchRunMemoryContext.findUnique({ where: { runId: TEST_RUN_ID } });
    expect(cached, "ensureRunMemoryContext produced no row — recall returned nothing, or memory is misconfigured").toBeTruthy();
    expect((cached!.recordIds as string[]).length).toBeGreaterThan(0); // RECALL_COUNT>0
    expect(cached!.contextText.length).toBeGreaterThan(0); // MEMORY_CONTEXT_CHARS>0
    expect(cached!.tokenEstimate).toBeGreaterThan(0); // MEMORY_CONTEXT_TOKEN_ESTIMATE>0

    // --- fix C: RECALL_ONLY_ONCE_PER_RUN — a second call must not re-recall ---
    const recalledAtFirst = cached!.recalledAt.getTime();
    await ensureRunMemoryContext(TEST_RUN_ID, V2B_RESEARCH_GOAL);
    const afterSecondCall = await prisma.researchRunMemoryContext.findUnique({ where: { runId: TEST_RUN_ID } });
    expect(afterSecondCall!.recalledAt.getTime()).toBe(recalledAtFirst);

    // A real, traceable marker: a substantive line straight from the cached
    // context (not a hand-picked guess at what recall would return).
    const marker = extractDistinctiveMarker(cached!.contextText);

    // --- Construct the REAL GenerationAgent prompt ---
    const baseRun = {
      id: TEST_RUN_ID,
      researchGoal: V2B_RESEARCH_GOAL,
      normalizedGoal: null,
      domain: null,
      constraints: {},
      maxHypotheses: 8,
    } as unknown as import("@prisma/client").ResearchRun;
    const baseSession = { id: "s-sanity-gate", runId: TEST_RUN_ID } as unknown as import("@prisma/client").AgentSession;

    await expect(
      runGeneration({
        run: baseRun,
        session: baseSession,
        task: { id: "t-sanity-gate", runId: TEST_RUN_ID, sessionId: "s-sanity-gate" },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("intentional test short-circuit");

    expect(runAgentJsonMock).toHaveBeenCalledTimes(1);
    const finalPrompt: string = runAgentJsonMock.mock.calls[0][0].userPrompt;

    // GENERATION_PROMPT_CONTAINS_MEMORY=true
    expect(finalPrompt).toContain("PRIOR RESEARCH MEMORY");
    expect(finalPrompt).toContain(marker);
    // GENERATION_PROMPT_MEMORY_SECTION_HASH matches the prepared context:
    // the section embedded in the final prompt is byte-identical to what
    // was cached, not a re-derived or partial copy.
    expect(finalPrompt).toContain(cached!.contextText);

    await prisma.researchRunMemoryContext.deleteMany({ where: { runId: TEST_RUN_ID } }); // cleanup
  }, 30000);
});

function extractDistinctiveMarker(contextText: string): string {
  const lines = contextText.split("\n").filter((l) => l.startsWith("- ") && l.length > 50);
  if (lines.length === 0) throw new Error("no substantive recalled line found in cached context to use as a marker");
  return lines[0].slice(2, 50);
}
