import { createHash } from "node:crypto";
import type { MemoryRecordInput, MemoryRecord } from "./types";

/**
 * Stable dedup identity (spec §17): sourceId + memoryType + a normalized
 * identity for the claim/result itself. Deliberately does NOT dedup purely
 * by sourceId+memoryType — two different findings from the same paper (or
 * two different experiment results) must stay distinct records. The claim
 * content itself is part of the identity precisely so different findings
 * from the same source don't collapse into one.
 *
 * Exposed as a tag (`dedup:<hash>`) on retain so a provider can check for an
 * existing record with the same identity via tag lookup before writing a
 * duplicate — no separate index needed.
 */
export function computeDedupKey(record: Pick<MemoryRecordInput, "memoryType" | "sourceId" | "content">): string {
  const normalizedContent = record.content.trim().toLowerCase().replace(/\s+/g, " ");
  const parts = [record.memoryType, record.sourceId ?? "", normalizedContent].join("|");
  return createHash("sha256").update(parts).digest("hex").slice(0, 24);
}

export function dedupTag(dedupKey: string): string {
  return `dedup:${dedupKey}`;
}

const DEDUP_TAG_PREFIX = "dedup:";

/**
 * Recovers a recalled record's stable canonical dedupHash from its own
 * `dedup:<hash>` tag — the SAME identity retain()/computeDedupKey() use —
 * rather than `record.id`, which is Hindsight's own internal memory-node
 * id: opaque, and *bank-scoped*, so it is never comparable across two
 * different banks (confirmed live: comparing Memory A's and Memory B's
 * `record.id`s directly always shows zero overlap, even for semantically
 * identical content, because each bank mints its own independent ids —
 * see docs/memory-lab/ARCHITECTURE.md §Known limitations). Falls back to
 * `record.id` only if no dedup tag survived (still bank-scoped, but
 * better than nothing rather than dropping the record from a comparison
 * entirely).
 */
export function canonicalRecordId(record: Pick<MemoryRecord, "id" | "tags">): string {
  const tag = record.tags?.find((t) => t.startsWith(DEDUP_TAG_PREFIX));
  return tag ? tag.slice(DEDUP_TAG_PREFIX.length) : record.id;
}
