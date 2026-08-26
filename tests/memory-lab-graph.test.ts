import { describe, it, expect } from "vitest";
import { buildDeterministicEdges, expandViaGraph, recordNodeId, runNodeId } from "@/lib/memory-lab/graph";
import type { RecallResultItem } from "@/lib/research-memory/types";

describe("Memory Lab — B1 deterministic graph edges (pure)", () => {
  it("produces no edges for records with neither runId nor supersedes", () => {
    const edges = buildDeterministicEdges([{ dedupHash: "a", runId: null, supersedes: null }]);
    expect(edges).toEqual([]);
  });

  it("produces a PART_OF edge to a run-hub node for every record sharing a runId", () => {
    const edges = buildDeterministicEdges([
      { dedupHash: "a", runId: "run-1", supersedes: null },
      { dedupHash: "b", runId: "run-1", supersedes: null },
      { dedupHash: "c", runId: "run-2", supersedes: null },
    ]);
    const partOf = edges.filter((e) => e.edgeType === "PART_OF");
    expect(partOf).toHaveLength(3);
    expect(partOf.map((e) => e.targetNode)).toEqual([runNodeId("run-1"), runNodeId("run-1"), runNodeId("run-2")]);
    expect(partOf.every((e) => e.creationMethod === "DETERMINISTIC_EDGE")).toBe(true);
  });

  it("produces a SUPERSEDES edge only when the canonical supersedes field is explicitly set", () => {
    const edges = buildDeterministicEdges([{ dedupHash: "new", runId: null, supersedes: "old" }]);
    const sup = edges.filter((e) => e.edgeType === "SUPERSEDES");
    expect(sup).toHaveLength(1);
    expect(sup[0].sourceNode).toBe(recordNodeId("new"));
    expect(sup[0].targetNode).toBe(recordNodeId("old"));
  });

  it("returns real (empty) output on the corpus this task measured — 0/102 records have supersedes set", () => {
    const records = Array.from({ length: 102 }, (_, i) => ({ dedupHash: `r${i}`, runId: "run-x", supersedes: null }));
    const edges = buildDeterministicEdges(records);
    expect(edges.filter((e) => e.edgeType === "SUPERSEDES")).toHaveLength(0);
    expect(edges.filter((e) => e.edgeType === "PART_OF")).toHaveLength(102);
  });

  it("every edge carries provenance and at least one sourceRecordId — no unexplained associations", () => {
    const edges = buildDeterministicEdges([
      { dedupHash: "a", runId: "run-1", supersedes: "b" },
    ]);
    for (const e of edges) {
      expect(e.provenance).toBeTruthy();
      expect(e.sourceRecordIds.length).toBeGreaterThan(0);
    }
  });
});

function item(id: string, content = "x"): RecallResultItem {
  return { record: { id, memoryType: "VERIFIED_EVIDENCE", content, timestamp: "2026-01-01T00:00:00Z" } };
}

describe("Memory Lab — B1 graph-overlay expansion (pure)", () => {
  it("returns exactly the semantic items unchanged when there are no edges", () => {
    const semantic = [item("a")];
    const { items, graphExpansions } = expandViaGraph(semantic, [], new Map());
    expect(items).toEqual(semantic);
    expect(graphExpansions).toBe(0);
  });

  it("expands to a 1-hop neighbor reachable from an activated node", () => {
    const semantic = [item("a")];
    const neighbor = item("b");
    const edges = [{ sourceNode: recordNodeId("a"), targetNode: recordNodeId("b") }];
    const byNode = new Map([[recordNodeId("b"), neighbor]]);

    const { items, graphExpansions } = expandViaGraph(semantic, edges, byNode);
    expect(graphExpansions).toBe(1);
    expect(items.map((i) => i.record.id)).toEqual(["a", "b"]);
  });

  it("never duplicates a record that's already in the semantic result", () => {
    const semantic = [item("a"), item("b")];
    const edges = [{ sourceNode: recordNodeId("a"), targetNode: recordNodeId("b") }];
    const byNode = new Map([[recordNodeId("b"), item("b")]]);

    const { items, graphExpansions } = expandViaGraph(semantic, edges, byNode);
    expect(graphExpansions).toBe(0);
    expect(items).toHaveLength(2);
  });

  it("respects maxExpansion instead of pulling in every reachable neighbor", () => {
    const semantic = [item("a")];
    const edges = [
      { sourceNode: recordNodeId("a"), targetNode: recordNodeId("b") },
      { sourceNode: recordNodeId("a"), targetNode: recordNodeId("c") },
      { sourceNode: recordNodeId("a"), targetNode: recordNodeId("d") },
    ];
    const byNode = new Map([
      [recordNodeId("b"), item("b")],
      [recordNodeId("c"), item("c")],
      [recordNodeId("d"), item("d")],
    ]);

    const { graphExpansions } = expandViaGraph(semantic, edges, byNode, { maxExpansion: 2 });
    expect(graphExpansions).toBe(2);
  });

  it("skips a neighbor that isn't itself a retrievable record (e.g. a run-hub node)", () => {
    const semantic = [item("a")];
    const edges = [{ sourceNode: recordNodeId("a"), targetNode: runNodeId("run-1") }];
    const { items, graphExpansions } = expandViaGraph(semantic, edges, new Map());
    expect(graphExpansions).toBe(0);
    expect(items).toHaveLength(1);
  });
});
