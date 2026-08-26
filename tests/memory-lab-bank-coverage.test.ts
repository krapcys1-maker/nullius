import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.MEMORY_LAB_HINDSIGHT_BASE_URL = "http://127.0.0.1:8888";

import { bankHasDedupHash, checkBankCoverage } from "@/lib/memory-lab/bank-admin";

describe("Memory Lab — bankHasDedupHash / checkBankCoverage (pure $0 diagnostics)", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });

  it("returns true when the tag lookup finds a matching item", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [{ id: "x" }] }) }) as unknown as typeof fetch;
    const present = await bankHasDedupHash("researchos_memlab_b0", "hash-1");
    expect(present).toBe(true);
    global.fetch = originalFetch;
  });

  it("returns false when the tag lookup finds nothing", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [] }) }) as unknown as typeof fetch;
    const present = await bankHasDedupHash("researchos_memlab_b0", "hash-1");
    expect(present).toBe(false);
    global.fetch = originalFetch;
  });

  it("fails closed (false) on an unreachable bank — a coverage check must never silently report false coverage as true", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 }) as unknown as typeof fetch;
    const present = await bankHasDedupHash("researchos_memlab_b0", "hash-1");
    expect(present).toBe(false);
    global.fetch = originalFetch;
  });

  it("scopes the lookup to the given bankId in the URL, never a hardcoded bank", async () => {
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: string) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response;
    }) as unknown as typeof fetch;

    await bankHasDedupHash("researchos_memlab_b1", "hash-1");
    expect(calls[0]).toContain("/banks/researchos_memlab_b1/memories/list");
    expect(calls[0]).not.toContain("/banks/researchos/");
    global.fetch = originalFetch;
  });

  it("checkBankCoverage partitions present/missing correctly across multiple hashes", async () => {
    global.fetch = vi.fn(async (url: string) => {
      const present = String(url).includes("hash-present");
      return { ok: true, status: 200, json: async () => ({ items: present ? [{ id: "x" }] : [] }) } as Response;
    }) as unknown as typeof fetch;

    const result = await checkBankCoverage("researchos_memlab_b0", ["hash-present-1", "hash-missing-1", "hash-present-2"]);
    expect(result.checked).toBe(3);
    expect(result.present).toEqual(["hash-present-1", "hash-present-2"]);
    expect(result.missing).toEqual(["hash-missing-1"]);
    global.fetch = originalFetch;
  });
});
