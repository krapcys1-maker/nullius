import { describe, it, expect } from "vitest";
import { z } from "zod";
import { extractJsonObject, safeGenerateJSON, SafeJsonError } from "@/lib/models/safe-json";

describe("extractJsonObject", () => {
  it("returns clean JSON when input is already JSON", () => {
    expect(extractJsonObject(`{"a":1}`)).toBe(`{"a":1}`);
  });
  it("strips ```json fences", () => {
    expect(extractJsonObject("```json\n{\n  \"a\": 1\n}\n```")).toContain('"a"');
  });
  it("finds embedded JSON object inside prose", () => {
    const out = extractJsonObject("Here you go:\n{\"a\":1,\"b\":[2,3]}\nthanks");
    expect(out).toBe('{"a":1,"b":[2,3]}');
  });
  it("returns null on no JSON", () => {
    expect(extractJsonObject("no json here")).toBe(null);
  });
});

describe("safeGenerateJSON repair flow", () => {
  it("validates good output without retry", async () => {
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async () => ({ text: '{"x": "ok"}', latencyMs: 1, model: "fake-1", provider: "fake" }),
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;
    const result = await safeGenerateJSON({
      provider,
      schema: z.object({ x: z.string() }),
      userPrompt: "give me JSON",
    });
    expect(result.data.x).toBe("ok");
    expect(result.attempts).toBe(1);
  });

  it("repairs once when first reply is invalid JSON", async () => {
    let call = 0;
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async () => {
        call++;
        return {
          text: call === 1 ? "not json" : '{"x":"ok"}',
          latencyMs: 1,
          model: "fake-1",
          provider: "fake",
        };
      },
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;
    const r = await safeGenerateJSON({
      provider,
      schema: z.object({ x: z.string() }),
      userPrompt: "give me JSON",
    });
    expect(r.data.x).toBe("ok");
    expect(r.attempts).toBe(2);
  });

  it("throws SafeJsonError after exhausting retries", async () => {
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async () => ({ text: "still bad", latencyMs: 1, model: "fake-1", provider: "fake" }),
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;
    await expect(
      safeGenerateJSON({
        provider,
        schema: z.object({ x: z.string() }),
        userPrompt: "give me JSON",
        maxRetries: 1,
      }),
    ).rejects.toBeInstanceOf(SafeJsonError);
  });
});

describe("safeGenerateJSON failure diagnostics classification", () => {
  function fakeProvider(text: string, stopReason: string, completionTokens = 3000) {
    return {
      name: "fake",
      model: "fake-1",
      generateJSON: async () => ({
        text,
        latencyMs: 1,
        model: "fake-1",
        provider: "fake",
        stopReason,
        completionTokens,
      }),
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;
  }

  async function getDiagnostics(provider: any, schema = z.object({ x: z.string() })) {
    try {
      await safeGenerateJSON({ provider, schema, userPrompt: "give me JSON", maxRetries: 0, maxTokens: 3000 });
      throw new Error("expected safeGenerateJSON to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(SafeJsonError);
      return (err as InstanceType<typeof SafeJsonError>).diagnostics!;
    }
  }

  it("classifies a length-capped empty reply as TRUNCATED_BEFORE_JSON (the pilot v0 failure mode)", async () => {
    // 36/36 GenerationAgent calls in pilot v0 hit exactly this: finish
    // reason "length" (DeepSeek's ceiling marker) with no usable JSON.
    const d = await getDiagnostics(fakeProvider("", "length"));
    expect(d.classification).toBe("TRUNCATED_BEFORE_JSON");
    expect(d.wasEmpty).toBe(true);
    expect(d.maxTokens).toBe(3000);
    expect(d.completionTokens).toBe(3000);
  });

  it("classifies length-capped malformed JSON as TRUNCATED_BEFORE_JSON too", async () => {
    const d = await getDiagnostics(fakeProvider('{"hypotheses": [{"title": "cut off mid-str', "length"));
    expect(d.classification).toBe("TRUNCATED_BEFORE_JSON");
    expect(d.containedExtractableJson).toBe(false);
  });

  it("classifies a normal stop with no JSON as MODEL_IGNORED_FORMAT", async () => {
    const d = await getDiagnostics(fakeProvider("Sure, here is my analysis in prose.", "stop"));
    expect(d.classification).toBe("MODEL_IGNORED_FORMAT");
  });

  it("classifies a normal stop with malformed JSON as JSON_INVALID", async () => {
    // Balanced braces (so extractJsonObject finds and returns it) but a
    // trailing comma makes it invalid JSON syntax.
    const d = await getDiagnostics(fakeProvider('{"x": "value",}', "stop"));
    expect(d.classification).toBe("JSON_INVALID");
    expect(d.containedExtractableJson).toBe(true);
    expect(d.parseError).toBeTruthy();
  });

  it("classifies valid-but-wrong-shape JSON as SCHEMA_MISMATCH", async () => {
    const d = await getDiagnostics(fakeProvider('{"wrongField": 123}', "stop"));
    expect(d.classification).toBe("SCHEMA_MISMATCH");
    expect(d.validationIssues?.length).toBeGreaterThan(0);
  });
});

describe("a retry after a length truncation gets more room, not the same wall", () => {
  /**
   * Run cmtfahu4h (V12, 2026-08-30): VerificationAgent, finishReason "length",
   * completionTokens 9000 of maxTokens 9000, attempts 2. Both attempts hit
   * exactly the ceiling.
   *
   * maxTokens was fixed for the whole call, so the retry asked for the same
   * output budget the model had just proved insufficient — and the repair path
   * made it worse, prepending the truncated output so the retry carried MORE
   * input against the SAME ceiling. The outcome was decided before the second
   * request was sent, and it cost two of the run's twenty-five iterations.
   */
  function truncatingProvider(succeedAtLeast: number) {
    const seen: number[] = [];
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async (opts: { maxTokens?: number; userPrompt: string }) => {
        seen.push(opts.maxTokens ?? -1);
        if ((opts.maxTokens ?? 0) >= succeedAtLeast) {
          return { text: '{"x":"ok"}', latencyMs: 1, model: "fake-1", provider: "fake", stopReason: "stop" };
        }
        // Truncated: no closing brace, cut off at the ceiling.
        return {
          text: '{"x":"tru',
          latencyMs: 1,
          model: "fake-1",
          provider: "fake",
          stopReason: "length",
          completionTokens: opts.maxTokens,
        };
      },
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;
    return { provider, seen };
  }

  it("raises the ceiling on the retry instead of re-sending the same one", async () => {
    // Succeeds only above the configured 1000, so the first attempt must
    // truncate and only an escalated retry can pass.
    const { provider, seen } = truncatingProvider(1001);

    const result = await safeGenerateJSON({
      provider,
      schema: z.object({ x: z.string() }),
      userPrompt: "give me JSON",
      maxTokens: 1000,
    });

    expect(result.data.x).toBe("ok");
    expect(seen[0]).toBe(1000);
    expect(seen[1]).toBeGreaterThan(seen[0]);
  });

  it("sends the original prompt on a length retry, not the truncated repair prompt", async () => {
    const prompts: string[] = [];
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async (opts: { maxTokens?: number; userPrompt: string }) => {
        prompts.push(opts.userPrompt);
        if (prompts.length > 1) {
          return { text: '{"x":"ok"}', latencyMs: 1, model: "fake-1", provider: "fake", stopReason: "stop" };
        }
        return { text: '{"x":"tru', latencyMs: 1, model: "fake-1", provider: "fake", stopReason: "length" };
      },
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;

    await safeGenerateJSON({
      provider,
      schema: z.object({ x: z.string() }),
      userPrompt: "ORIGINAL PROMPT",
      maxTokens: 500,
    });

    // Feeding the truncated text back spends input budget on re-describing a
    // failure that was only ever about output budget.
    expect(prompts[1]).toBe("ORIGINAL PROMPT");
    expect(prompts[1]).not.toContain("tru");
  });

  it("still repairs normally when the failure was not a truncation", async () => {
    const prompts: string[] = [];
    const provider = {
      name: "fake",
      model: "fake-1",
      generateJSON: async (opts: { userPrompt: string }) => {
        prompts.push(opts.userPrompt);
        if (prompts.length > 1) {
          return { text: '{"x":"ok"}', latencyMs: 1, model: "fake-1", provider: "fake", stopReason: "stop" };
        }
        return { text: "not json at all", latencyMs: 1, model: "fake-1", provider: "fake", stopReason: "stop" };
      },
      generateText: async () => ({ text: "", latencyMs: 1, model: "fake-1", provider: "fake" }),
      healthCheck: async () => ({ ok: true, message: "ok" }),
    } as any;

    await safeGenerateJSON({
      provider,
      schema: z.object({ x: z.string() }),
      userPrompt: "ORIGINAL PROMPT",
      maxTokens: 500,
    });

    expect(prompts[1]).not.toBe("ORIGINAL PROMPT");
  });

  it("stops escalating at the cap rather than growing without bound", async () => {
    // Never succeeds, so every allowed retry runs.
    const { provider, seen } = truncatingProvider(Number.MAX_SAFE_INTEGER);

    await expect(
      safeGenerateJSON({
        provider,
        schema: z.object({ x: z.string() }),
        userPrompt: "give me JSON",
        maxTokens: 1000,
        maxRetries: 5,
      }),
    ).rejects.toBeInstanceOf(SafeJsonError);

    expect(Math.max(...seen)).toBeLessThanOrEqual(2000);
  });
});
