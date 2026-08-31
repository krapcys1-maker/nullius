import { describe, it, expect, vi } from "vitest";

// Must be set before the first `env()` call in this file's module graph.
process.env.LLM_PROVIDER = "deepseek";
process.env.DEEPSEEK_API_KEY = "test-deepseek-key-0000000000";
process.env.DEEPSEEK_BASE_URL = "https://api.deepseek.com";
process.env.DEEPSEEK_MODEL = "deepseek-v4-pro";

import { DeepSeekProvider } from "@/lib/models/deepseek";

function fakeCompletion(
  overrides: Partial<{
    content: string;
    finish_reason: string;
    prompt_tokens: number;
    completion_tokens: number;
  }> = {},
) {
  // A STREAM, not a single completion object.
  //
  // The provider now sets `stream: true`, because a buffered call died at
  // ~60s of silence while deepseek-v4-pro was still reasoning — eleven of
  // V16's twenty-eight calls, every one between 60.4s and 60.7s. A mock that
  // still returned one finished object would keep passing while the real
  // client returned something this code cannot iterate, which is the exact
  // shape of defect this suite exists to catch.
  //
  // Deliberately emitted as three separate chunks, matching the real wire
  // format: content arrives split, `finish_reason` lands on the last chunk
  // that still has a choice, and `usage` arrives on a final chunk carrying no
  // choices at all. A single fat chunk would let the reader get away with
  // assuming all three travel together.
  const content = overrides.content ?? "hello";
  const head = content.slice(0, Math.ceil(content.length / 2));
  const tail = content.slice(head.length);

  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: head }, finish_reason: null }] };
      yield { choices: [{ delta: { content: tail }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: overrides.finish_reason ?? "stop" }] };
      yield {
        choices: [],
        usage: {
          prompt_tokens: overrides.prompt_tokens ?? 10,
          completion_tokens: overrides.completion_tokens ?? 5,
        },
      };
    },
  };
}

/** Builds a DeepSeekProvider with its private OpenAI client swapped for a spy. */
function providerWithFakeClient(createImpl: (...args: unknown[]) => Promise<unknown>) {
  const provider = new DeepSeekProvider();
  (provider as unknown as { client: unknown }).client = {
    chat: { completions: { create: createImpl } },
  };
  return provider;
}

describe("DeepSeekProvider — construction", () => {
  it("uses DEEPSEEK_MODEL from env when no model is passed explicitly", () => {
    const provider = new DeepSeekProvider();
    expect(provider.model).toBe("deepseek-v4-pro");
    expect(provider.name).toBe("deepseek");
  });

  it("throws a clear error when DEEPSEEK_API_KEY is not set", async () => {
    const original = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    vi.resetModules();
    try {
      const mod = await import("@/lib/models/deepseek");
      expect(() => new mod.DeepSeekProvider()).toThrow(/DEEPSEEK_API_KEY/);
    } finally {
      process.env.DEEPSEEK_API_KEY = original;
      vi.resetModules();
    }
  });
});

describe("DeepSeekProvider — message translation", () => {
  it("maps system+user prompt into OpenAI-style chat messages", async () => {
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion({ content: "hi there" });
    });
    const res = await provider.generateText({ systemPrompt: "You are terse.", userPrompt: "Say hi." });
    expect(captured.messages).toEqual([
      { role: "system", content: "You are terse." },
      { role: "user", content: "Say hi." },
    ]);
    expect(res.text).toBe("hi there");
  });

  it("omits the system message when no systemPrompt is given", async () => {
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion();
    });
    await provider.generateText({ userPrompt: "hey" });
    expect(captured.messages).toEqual([{ role: "user", content: "hey" }]);
  });

  it("maps stopSequences to `stop` and passes maxTokens/temperature through", async () => {
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion();
    });
    await provider.generateText({
      userPrompt: "hey",
      stopSequences: ["\n\n"],
      maxTokens: 123,
      temperature: 0.9,
    });
    expect(captured.stop).toEqual(["\n\n"]);
    expect(captured.max_tokens).toBe(123);
    expect(captured.temperature).toBe(0.9);
  });

  it("passes the abort signal through as the second SDK argument", async () => {
    let capturedOpts: any;
    const provider = providerWithFakeClient(async (_params: any, opts: any) => {
      capturedOpts = opts;
      return fakeCompletion();
    });
    const ac = new AbortController();
    await provider.generateText({ userPrompt: "hey", signal: ac.signal });
    expect(capturedOpts?.signal).toBe(ac.signal);
  });
});

describe("DeepSeekProvider — JSON mode", () => {
  it("enables json_object response_format and appends the JSON-only instruction", async () => {
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion({ content: '{"ok":true}' });
    });
    const res = await provider.generateJSON({ systemPrompt: "Base rules.", userPrompt: "give json" });
    expect(captured.response_format).toEqual({ type: "json_object" });
    expect(captured.messages[0].content).toContain("Base rules.");
    expect(captured.messages[0].content).toContain("single JSON object");
    expect(res.text).toBe('{"ok":true}');
  });

  it("generateText (non-JSON path) does not set response_format", async () => {
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion();
    });
    await provider.generateText({ userPrompt: "hey" });
    expect(captured.response_format).toBeUndefined();
  });
});

describe("DeepSeekProvider — response normalization", () => {
  it("maps prompt_tokens/completion_tokens/finish_reason to the provider-agnostic shape", async () => {
    const provider = providerWithFakeClient(async () =>
      fakeCompletion({ prompt_tokens: 42, completion_tokens: 7, finish_reason: "length" }),
    );
    const res = await provider.generateText({ userPrompt: "hey" });
    expect(res.promptTokens).toBe(42);
    expect(res.completionTokens).toBe(7);
    expect(res.stopReason).toBe("length");
    expect(res.provider).toBe("deepseek");
    expect(res.model).toBe("deepseek-v4-pro");
  });
});

describe("DeepSeekProvider — errors and health", () => {
  it("re-throws AbortError as-is (no error log, no swallow)", async () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    const provider = providerWithFakeClient(async () => {
      throw abortErr;
    });
    await expect(provider.generateText({ userPrompt: "hey" })).rejects.toBe(abortErr);
  });

  it("healthCheck reports ok on a trivial reply containing 'ok'", async () => {
    const provider = providerWithFakeClient(async () => fakeCompletion({ content: "OK!" }));
    const health = await provider.healthCheck();
    expect(health.ok).toBe(true);
  });

  it("healthCheck requests enough max_tokens to survive reasoning overhead", async () => {
    // Regression guard: deepseek-v4-pro spends part of max_tokens on an
    // internal reasoning_content field before the visible content. A budget
    // as low as 16 was observed (live) to be entirely consumed by reasoning,
    // leaving empty visible text and a false-negative health check.
    let captured: any;
    const provider = providerWithFakeClient(async (params: any) => {
      captured = params;
      return fakeCompletion({ content: "ok" });
    });
    await provider.healthCheck();
    expect(captured.max_tokens).toBeGreaterThanOrEqual(64);
  });

  it("healthCheck reports failure (not a throw) when the call rejects", async () => {
    const provider = providerWithFakeClient(async () => {
      throw new Error("network down");
    });
    const health = await provider.healthCheck();
    expect(health.ok).toBe(false);
    expect(health.message).toContain("network down");
  });
});

describe("DeepSeekProvider — cost estimate", () => {
  it("estimateCostUsd scales linearly with token counts and stays positive", () => {
    const provider = new DeepSeekProvider();
    const cost = provider.estimateCostUsd!(1000, 1000);
    expect(cost).toBeGreaterThan(0);
    expect(provider.estimateCostUsd!(2000, 2000)).toBeCloseTo(cost * 2, 6);
  });
});
