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
