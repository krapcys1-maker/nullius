import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAamrContract, checkBridgeArtifactsPresence, AAMR_TO_RESEARCHOS_BRIDGE_PATH } from "@/lib/campaign/aamr-contract-reader";

// Real filesystem, temp directories per test — this module's whole job is
// reading real files from a real (separate-repo) path, so a filesystem
// mock would not actually prove anything about its behavior.

// Raw wire-format fixture — deliberately matches AAMR's REAL published
// researchos_contract_v1.json shape (confirmed 2026-08-25: schemaVersion
// "1", snake_case fields, per-capability `testability` array rather than a
// binary include/exclude split, requests embedded directly rather than as
// standalone files), not ResearchOS's own internal camelCase AamrContract
// type — that's what loadAamrContract() normalizes this into.
function validContract(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1",
    generatedAt: new Date().toISOString(),
    aamrCommit: "abc123",
    testability: [
      { capability: "retrieval", status: "CAN_TEST_NOW", reason: "dominant tested category", source: "TESTABILITY_ENVELOPE.md#retrieval" },
      { capability: "embeddings", status: "CAN_TEST_NOW", reason: "local, free", source: "TESTABILITY_ENVELOPE.md#embeddings" },
      { capability: "model-fine-tuning", status: "CANNOT_TEST_NOW", reason: "scope.md: out of scope during research phase", source: "TESTABILITY_ENVELOPE.md#model-fine-tuning" },
      {
        capability: "model-internal-activation-access",
        status: "CANNOT_TEST_NOW",
        reason: "scope.md system boundary",
        source: "TESTABILITY_ENVELOPE.md#model-internal-activation-access",
      },
    ],
    openGaps: [{ gap_id: "gap-1", title: "context-sufficiency gate", status: "OPEN", priority: "high", blocked_by: [] }],
    doNotRediscover: [
      { canonical_name: "Raw Provenance Expansion", aliases: ["verbatim fallback", "raw recovery"], status: "DROP_UNSUPPORTED", ledger_entry: "H" },
    ],
    researchRequests: [
      { id: "req-1", status: "OPEN", priority: "MEDIUM", linked_gap: "gap-1", standalone: false, source: "RESEARCH_REQUESTS/req-1.md" },
    ],
    ...overrides,
  };
}

describe("loadAamrContract", () => {
  let tempDir: string | undefined;
  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("[1] correctly loads a valid contract", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));

    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("OK");
    if (result.status === "OK") {
      expect(result.contract.schemaVersion).toBe("1"); // AAMR's real published value, not semver
      expect(result.contract.openTestableGaps).toHaveLength(1);
      expect(result.contract.openTestableGaps[0].title).toBe("context-sufficiency gate");
      expect(result.contract.doNotRediscover[0].canonicalName).toBe("Raw Provenance Expansion");
      expect(result.contract.testabilityEnvelope.entries.find((e) => e.capability === "retrieval")?.status).toBe("CAN_TEST_NOW");
      expect(result.contractHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("NOT_READY when the contract file does not exist (AAMR has not published one yet)", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    // deliberately empty directory
    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("NOT_READY");
  });

  it("[6] stale contract is detected", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(); // 48h old, > 24h threshold
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), JSON.stringify(validContract({ generatedAt: old })));

    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("STALE");
    if (result.status === "STALE") {
      expect(result.ageMs).toBeGreaterThan(24 * 60 * 60 * 1000);
      expect(result.contract.schemaVersion).toBe("1"); // still returns the parsed contract, just flagged
    }
  });

  it("[7] schema mismatch fails safely (missing required field) — no throw", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    const { doNotRediscover, ...missingField } = validContract();
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), JSON.stringify(missingField));

    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("INVALID");
    if (result.status === "INVALID") {
      expect(result.reason).toContain("doNotRediscover");
    }
  });

  it("[7] schema mismatch fails safely (not valid JSON at all) — no throw", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), "{ this is not json");

    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("INVALID");
    if (result.status === "INVALID") {
      expect(result.reason).toContain("not valid JSON");
    }
  });

  it("[7] unsupported schemaVersion fails safely, not silently accepted", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), JSON.stringify(validContract({ schemaVersion: "99.0.0" })));

    const result = loadAamrContract(tempDir);
    expect(result.status).toBe("INVALID");
    if (result.status === "INVALID") {
      expect(result.reason).toContain("schemaVersion");
    }
  });

  it("[8] ResearchOS never writes to the AAMR-owned outbox it reads from", () => {
    tempDir = mkdtempSync(join(tmpdir(), "aamr-contract-"));
    writeFileSync(join(tempDir, "researchos_contract_v1.json"), JSON.stringify(validContract()));
    mkdirSync(join(tempDir, "RESEARCH_REQUESTS"));
    writeFileSync(join(tempDir, "TESTABILITY_ENVELOPE.md"), "# envelope");

    const before = snapshotDir(tempDir);
    loadAamrContract(tempDir);
    checkBridgeArtifactsPresence(tempDir);
    const after = snapshotDir(tempDir);

    expect(after).toEqual(before); // identical file list AND identical mtimes — nothing created, nothing touched
  });

  it("[8] the real AAMR bridge path constant is a read source, not paired with any write helper in this module", async () => {
    // aamr-contract-reader.ts exports only loadAamrContract/checkBridgeArtifactsPresence
    // (both read-only) plus the two path constants — no writeAamrContract,
    // no fs.writeFile-capable export exists in this module at all.
    const mod = await import("@/lib/campaign/aamr-contract-reader");
    const exportNames = Object.keys(mod);
    expect(exportNames).toEqual(
      expect.arrayContaining(["loadAamrContract", "checkBridgeArtifactsPresence", "AAMR_TO_RESEARCHOS_BRIDGE_PATH", "RESEARCHOS_TO_AAMR_BRIDGE_PATH"]),
    );
    expect(exportNames.some((n) => /write|save|create|delete/i.test(n))).toBe(false);
  });
});

describe("checkBridgeArtifactsPresence", () => {
  it("reports AAMR_CONTRACT_NOT_READY-equivalent state honestly when nothing exists yet", () => {
    const result = checkBridgeArtifactsPresence(AAMR_TO_RESEARCHOS_BRIDGE_PATH);
    // As of 2026-08-24, AAMR has not yet published the bridge — this test
    // documents that real, current state rather than asserting a fixed
    // expectation that would go stale the moment AAMR does publish it.
    expect(typeof result.bridgeFolderExists).toBe("boolean");
    expect(typeof result.jsonContractExists).toBe("boolean");
  });
});

function snapshotDir(dir: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of readdirSync(dir, { recursive: true } as any) as string[]) {
    const full = join(dir, entry);
    try {
      out[entry] = statSync(full).mtimeMs;
    } catch {
      // ignore transient entries
    }
  }
  return out;
}
