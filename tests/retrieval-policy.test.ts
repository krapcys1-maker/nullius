import { describe, it, expect } from "vitest";
import { isLikelyBiomedical, allocateSourceQuotas } from "@/lib/agents/scientist/retrieval-policy";
import type { SourceId } from "@/lib/sources";

// Pilot v0 regression: PubMed alone consumed the entire 25-source budget
// across its own queries before OpenAlex/Crossref were ever attempted, even
// though both were "enabled". See docs/postmortems/2026-08-24-pilot-v0.md.

describe("isLikelyBiomedical", () => {
  it("[J] classifies the seeded demo project's domain as biomedical (existing behavior preserved)", () => {
    expect(isLikelyBiomedical({ domain: "General biology", constraints: {} })).toBe(true);
  });

  it("detects biomedical relevance from populated domainEntities even with a generic domain label", () => {
    expect(
      isLikelyBiomedical({
        domain: "unspecified",
        constraints: { domainEntities: { genes: ["TP53"], diseases: [], compounds: [] } },
      }),
    ).toBe(true);
  });

  it("classifies pilot v0's actual run as non-biomedical", () => {
    // The exact domain/constraints InitializerAgent produced for pilot v0.
    expect(
      isLikelyBiomedical({
        domain: "AI / machine learning — LLM agent memory",
        constraints: {
          domainEntities: { genes: [], diseases: [], pathways: [], proteins: [], compounds: [], organisms: [] },
        },
      }),
    ).toBe(false);
  });

  it("treats an unspecified domain with no entities as non-biomedical", () => {
    expect(isLikelyBiomedical({ domain: null, constraints: {} })).toBe(false);
    expect(isLikelyBiomedical({})).toBe(false);
  });
});

describe("allocateSourceQuotas", () => {
  const ALL: SourceId[] = ["pubmed", "openalex", "crossref"];

  it("[H] allocated quotas always sum to exactly the total budget", () => {
    for (const budget of [0, 1, 2, 3, 5, 7, 25, 100, 101]) {
      for (const biomedical of [true, false]) {
        const q = allocateSourceQuotas(ALL, budget, biomedical);
        const sum = Object.values(q).reduce((a, b) => a + b, 0);
        expect(sum).toBe(budget);
      }
    }
  });

  it("[G] no single source can claim the entire budget when multiple sources are enabled", () => {
    const q = allocateSourceQuotas(ALL, 25, false);
    for (const id of ALL) {
      expect(q[id]).toBeLessThan(25);
    }
    // Reproduces pilot v0's exact scenario: general/AI domain, 25 slots, all
    // 3 literature sources enabled — PubMed must not get all 25.
    expect(q.pubmed).toBeLessThan(25);
    expect(q.openalex).toBeGreaterThan(0);
    expect(q.crossref).toBeGreaterThan(0);
  });

  it("every enabled source gets at least 1 slot when the budget covers all of them", () => {
    const q = allocateSourceQuotas(ALL, 25, false);
    for (const id of ALL) expect(q[id]).toBeGreaterThanOrEqual(1);
  });

  it("a single enabled source still gets the full budget (no starvation among a set of 1)", () => {
    const q = allocateSourceQuotas(["pubmed"], 10, false);
    expect(q.pubmed).toBe(10);
  });

  it("[I] domain policy flips priority: biomedical favors PubMed, general favors OpenAlex/Crossref", () => {
    const biomedicalQuotas = allocateSourceQuotas(ALL, 100, true);
    const generalQuotas = allocateSourceQuotas(ALL, 100, false);

    expect(biomedicalQuotas.pubmed).toBeGreaterThan(generalQuotas.pubmed);
    expect(biomedicalQuotas.pubmed).toBeGreaterThan(biomedicalQuotas.openalex);
    expect(biomedicalQuotas.pubmed).toBeGreaterThan(biomedicalQuotas.crossref);

    expect(generalQuotas.openalex).toBeGreaterThan(generalQuotas.pubmed);
    expect(generalQuotas.openalex + generalQuotas.crossref).toBeGreaterThan(generalQuotas.pubmed * 2);
  });

  it("returns an empty allocation for zero enabled sources or zero budget", () => {
    expect(allocateSourceQuotas([], 25, false)).toEqual({});
    expect(allocateSourceQuotas(ALL, 0, false)).toEqual({});
  });

  it("only allocates to sources actually passed as enabled", () => {
    const q = allocateSourceQuotas(["openalex", "crossref"], 20, false);
    expect(q.pubmed).toBeUndefined();
    expect((q.openalex ?? 0) + (q.crossref ?? 0)).toBe(20);
  });
});
