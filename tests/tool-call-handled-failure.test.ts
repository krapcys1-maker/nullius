import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/db/prisma", () => ({
  prisma: { toolCall: { create: vi.fn().mockResolvedValue({}) } },
}));
vi.mock("@/lib/utils/logger", () => ({ logger: { warn: vi.fn() } }));

import { logToolCall } from "@/lib/tools/registry";
import { prisma } from "@/lib/db/prisma";

const ctx = { runId: "r1", sessionId: "s1", taskId: "t1", agentName: "LiteratureRetrievalAgent" };
const rowFor = (n = 0) => vi.mocked(prisma.toolCall.create).mock.calls[n][0].data as Record<string, unknown>;

/**
 * Run cmtfahu4h (V12, 2026-08-30) issued 39 GitHub searches against an expired
 * token. All 39 returned "HTTP 401: Bad credentials". All 39 were written to
 * ToolCall with error = NULL, because the adapter caught its own transport
 * error and returned {failures:[…], documents:[]} instead of throwing — so
 * logToolCall's catch block never ran.
 *
 * GitHub is the only source that can produce CODE_VERIFIED evidence. The run
 * concluded "no code-verified candidates found" when the truthful statement
 * was "the only source that could have produced one was unreachable". Run
 * cmtf8woru (V11) had already done this 35 times without anyone noticing,
 * because the obvious audit query — count the rows where error IS NOT NULL —
 * answers zero.
 */
describe("a handled provider failure is recorded as a failure", () => {
  beforeEach(() => vi.mocked(prisma.toolCall.create).mockClear());

  it("writes the failure into the error column when the adapter returned it instead of throwing", async () => {
    await logToolCall(ctx, "github.search", { query: "q" }, async () => ({
      failures: [{ source: "github.search_repositories", message: "HTTP 401: Bad credentials" }],
      documents: [],
    }));

    const row = rowFor();
    expect(row.error).toContain("401");
    expect(row.error).toContain("github.search_repositories");
  });

  it("keeps the output when a failure was handled, so the detail is not destroyed", async () => {
    // The pre-existing row wrote `output: error ? null : output`. Once handled
    // failures set `error`, that expression blanks exactly the rows whose
    // output carries the failure detail — and any documents fetched before
    // the failure.
    await logToolCall(ctx, "openalex.search", { query: "q" }, async () => ({
      failures: [{ source: "openalex", message: "HTTP 429" }],
      documents: [{ id: "doc-1" }],
    }));

    const row = rowFor();
    expect(row.output).not.toBeNull();
    expect((row.output as { documents: unknown[] }).documents).toHaveLength(1);
  });

  it("leaves error null on a clean call", async () => {
    await logToolCall(ctx, "pubmed.search", { query: "q" }, async () => ({
      failures: [],
      documents: [{ id: "doc-1" }],
    }));

    expect(rowFor().error).toBeNull();
  });

  it("still records a thrown error, with a null output", async () => {
    await expect(
      logToolCall(ctx, "crossref.search", { query: "q" }, async () => {
        throw new Error("socket hang up");
      }),
    ).rejects.toThrow("socket hang up");

    const row = rowFor();
    expect(row.error).toBe("socket hang up");
    expect(row.output).toBeNull();
  });

  it("ignores tools whose result is not a source-adapter shape", async () => {
    await logToolCall(ctx, "some.other.tool", {}, async () => ({ ok: true }));
    expect(rowFor().error).toBeNull();
  });
});
