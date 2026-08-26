/**
 * B1 — associative graph overlay (contract §8-11).
 *
 * A UTILITY-WEIGHTED ASSOCIATIVE MEMORY GRAPH, not a biological-synapse
 * simulation. It answers a different question than Hindsight's own
 * semantic recall:
 *   Hindsight (semantic):  "What is similar in meaning to this query?"
 *   Graph (associative):   "What is associated with what was just activated?"
 *
 * Scope, deliberately minimal for B1 (contract §7: "preferuj minimalną
 * zmianę"; §12: no learned weighting yet): only DETERMINISTIC_EDGE is
 * implemented. MODEL_PROPOSED_EDGE and MEASURED_UTILITY_EDGE are typed
 * (`EdgeCreationMethod`) so the schema doesn't need to change when they're
 * built, but no code path produces them yet — same pattern this codebase
 * already uses for AAMR_VALID_RESULT / provenance (typed, gated, not wired
 * until an explicit future task).
 *
 * Two deterministic edge families on the real corpus today:
 *  - PART_OF (record -> run): every canonical record that carries a runId
 *    is linked to a synthetic EXPERIMENT node for that run. Chosen over a
 *    pairwise CO_OCCURS_WITH clique (every record in a run linked to every
 *    other) because that's O(n^2) edges per run for zero extra information
 *    — the hub node carries the same "these co-occurred" fact in O(n).
 *  - SUPERSEDES (record -> record): only when CanonicalMemoryRecord.supersedes
 *    is explicitly set by the author. On the corpus this was built against
 *    (2026-08-25 snapshot), that's 0 of 102 records — see
 *    docs/memory-lab/READINESS.md. The function still returns real (empty)
 *    output rather than fabricating edges.
 */
import { prisma } from "@/lib/db/prisma";
import type { RecallResultItem } from "@/lib/research-memory/types";

export type GraphNodeType =
  | "PERSON"
  | "CONCEPT"
  | "MECHANISM"
  | "PAPER"
  | "REPO"
  | "EXPERIMENT"
  | "FAILURE"
  | "DECISION"
  | "QUESTION"
  | "RESULT"
  | "OTHER";

export type GraphEdgeType =
  | "SIMILAR_TO"
  | "CO_OCCURS_WITH"
  | "PART_OF"
  | "CAUSED_BY"
  | "SUPPORTS"
  | "CONTRADICTS"
  | "SUPERSEDES"
  | "DEPENDS_ON"
  | "USED_WITH"
  | "FAILED_WITH"
  | "DERIVED_FROM";

export type EdgeCreationMethod = "DETERMINISTIC_EDGE" | "MODEL_PROPOSED_EDGE" | "MEASURED_UTILITY_EDGE";

export interface GraphEdgeInput {
  sourceNode: string;
  targetNode: string;
  edgeType: GraphEdgeType;
  creationMethod: EdgeCreationMethod;
  semanticStrength?: number;
  cooccurrenceStrength?: number;
  causalConfidence?: number;
  utilityStrength?: number;
  sourceRecordIds: string[];
  provenance: string;
  confidence?: number;
}

export interface SnapshotRecordLike {
  dedupHash: string;
  runId: string | null;
  supersedes: string | null;
}

export function recordNodeId(dedupHash: string): string {
  return `record:${dedupHash}`;
}

export function runNodeId(runId: string): string {
  return `run:${runId}`;
}

/** Pure function — no I/O, no LLM, fully deterministic and unit-testable. */
export function buildDeterministicEdges(records: SnapshotRecordLike[]): GraphEdgeInput[] {
  const edges: GraphEdgeInput[] = [];

  for (const r of records) {
    if (r.runId) {
      edges.push({
        sourceNode: recordNodeId(r.dedupHash),
        targetNode: runNodeId(r.runId),
        edgeType: "PART_OF",
        creationMethod: "DETERMINISTIC_EDGE",
        cooccurrenceStrength: 1,
        sourceRecordIds: [r.dedupHash],
        provenance: `same runId ${r.runId}`,
        confidence: 1,
      });
    }
    if (r.supersedes) {
      edges.push({
        sourceNode: recordNodeId(r.dedupHash),
        targetNode: recordNodeId(r.supersedes),
        edgeType: "SUPERSEDES",
        creationMethod: "DETERMINISTIC_EDGE",
        causalConfidence: 1,
        sourceRecordIds: [r.dedupHash, r.supersedes],
        provenance: "canonical supersedes field",
        confidence: 1,
      });
    }
  }

  return edges;
}

export async function persistGraphEdges(bankId: string, edges: GraphEdgeInput[]): Promise<number> {
  for (const e of edges) {
    await prisma.memoryLabGraphEdge.upsert({
      where: { bankId_sourceNode_targetNode_edgeType: { bankId, sourceNode: e.sourceNode, targetNode: e.targetNode, edgeType: e.edgeType } },
      create: { bankId, ...e },
      update: { ...e },
    });
  }
  return edges.length;
}

/** Deletes every edge for one bank — used by the rebuild/portability test (contract §26) and by resetting a variant without touching another bank's graph. */
export async function destroyGraph(bankId: string): Promise<number> {
  const { count } = await prisma.memoryLabGraphEdge.deleteMany({ where: { bankId } });
  return count;
}

export async function getGraphEdges(bankId: string) {
  return prisma.memoryLabGraphEdge.findMany({ where: { bankId } });
}

export interface GraphOverlayOptions {
  /** Max additional records pulled in via 1-hop expansion. */
  maxExpansion?: number;
}

/**
 * B1 recall = semantic recall (Hindsight, via the normal provider.recall())
 * UNION a bounded 1-hop graph expansion from the nodes semantic recall
 * activated. Graph never REPLACES semantic retrieval — see the module
 * docblock. Pure/sync given already-loaded edges + already-run semantic
 * items, so it's directly unit-testable without a live Hindsight call.
 */
export function expandViaGraph(
  semanticItems: RecallResultItem[],
  edges: { sourceNode: string; targetNode: string }[],
  allRecordsByNodeId: Map<string, RecallResultItem>,
  options?: GraphOverlayOptions,
): { items: RecallResultItem[]; graphExpansions: number } {
  const maxExpansion = options?.maxExpansion ?? 10;
  const activatedIds = new Set(semanticItems.map((i) => recordNodeId(i.record.id)));
  const alreadyIncluded = new Set(activatedIds);
  const expanded: RecallResultItem[] = [];

  for (const edge of edges) {
    if (expanded.length >= maxExpansion) break;
    const isForward = activatedIds.has(edge.sourceNode);
    const neighborId = isForward ? edge.targetNode : activatedIds.has(edge.targetNode) ? edge.sourceNode : null;
    if (!neighborId || alreadyIncluded.has(neighborId)) continue;
    const candidate = allRecordsByNodeId.get(neighborId);
    if (!candidate) continue; // e.g. a run-hub node itself, not a retrievable record
    alreadyIncluded.add(neighborId);
    expanded.push(candidate);
  }

  return { items: [...semanticItems, ...expanded], graphExpansions: expanded.length };
}
