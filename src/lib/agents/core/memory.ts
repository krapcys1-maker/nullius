import type { MemoryType } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

export interface WriteMemoryInput {
  runId: string;
  sessionId: string;
  memoryType: MemoryType;
  title: string;
  content: string;
  payload?: unknown;
  importanceScore?: number;
}

export async function writeMemory(input: WriteMemoryInput) {
  return prisma.agentMemory.create({
    data: {
      runId: input.runId,
      sessionId: input.sessionId,
      memoryType: input.memoryType,
      title: input.title,
      content: input.content,
      payload: (input.payload ?? undefined) as any,
      importanceScore: input.importanceScore ?? 0.5,
    },
  });
}

export interface ReadMemoryQuery {
  runId: string;
  types?: MemoryType[];
  limit?: number;
}

export async function readMemory({ runId, types, limit = 60 }: ReadMemoryQuery) {
  // `types: []` means "no memory type qualifies", and the previous spread
  // (`types && types.length ? {...} : {}`) dropped the filter entirely for that
  // case, turning a request for nothing into a request for everything. A caller
  // that computes its type list — the only reason to pass one — would get an
  // unfiltered read exactly when its computation found no matching type, and
  // there is no return value that distinguishes the two.
  if (types && types.length === 0) return [];
  return prisma.agentMemory.findMany({
    where: {
      runId,
      ...(types ? { memoryType: { in: types } } : {}),
    },
    orderBy: [{ importanceScore: "desc" }, { createdAt: "desc" }],
    take: limit,
  });
}

/**
 * Outcome of assembling the memory context block, so callers (and tests) can
 * see what was left out rather than having to infer it from a string.
 */
export interface ContextBlockResult {
  /** The rendered block. Empty ONLY when the run has no memory at all. */
  text: string;
  /** AgentMemory rows considered (capped by MEMORY_READ_LIMIT). */
  totalItems: number;
  /** Rows that appear in `text`, whole or truncated. */
  includedItems: number;
  /** Subset of `includedItems` whose content was cut to fit. */
  truncatedItems: number;
  /** Rows that did not fit at all; their titles are named in the notice. */
  omittedItems: number;
}

const MEMORY_READ_LIMIT = 40;
/** Below this there is no room to say anything useful about an entry. */
const MIN_ITEM_CHARS = 80;
const TRUNCATION_MARK = " … [truncated]";

/**
 * Build a compact context block from memory for use as agent prompt prefix.
 *
 * The budget rules here exist because the previous loop
 *
 *     if (used + line.length > maxChars) break;
 *
 * had three separate ways to report an absence of room as an absence of
 * memory, and no way at all to report that it had done so:
 *
 * 1. `break`, not `continue` — one oversized entry discarded every remaining
 *    entry, including small ones that would have fitted. This is the mechanism
 *    behind pilot V2's `MEMORY_INTEGRATION_FAILURE`: a 2868-char recalled block
 *    at importance 0.90 exceeded what was left of 4000 chars and took the rest
 *    of the run's memory with it (docs/postmortems/2026-08-24-pilot-v2-memory.md §2).
 *    That was worked around by giving recalled memory its own reserved slot;
 *    the defect in this function was never fixed, and still applies to every
 *    other memory row.
 *
 * 2. A single oversized FIRST entry returned "". MetaReviewAgent writes its
 *    executiveSummary as a `final_summary` memory at importanceScore 1.0 — the
 *    highest value written anywhere, so it sorts first — and executive
 *    summaries routinely run to thousands of characters. On any run where
 *    MetaReview has already produced a report (a resume, a re-report, a
 *    post-limit partial), one summary longer than `maxChars` made this return
 *    the empty string, which generation.ts renders as the literal text
 *    "(empty)". The objective, the plan, the completion criteria and every
 *    recorded blocker were dropped, and the prompt asserted the run had no
 *    durable context at all.
 *
 * 3. Nothing anywhere recorded that anything was dropped. A truncated block and
 *    a complete one are byte-identical in kind, so no downstream check could
 *    tell them apart.
 *
 * The rules below: no single entry may take more than a quarter of the body
 * budget (so one long memory can never monopolise the block), an entry that
 * does not fit is truncated and marked rather than dropped, an entry with no
 * room left is named in the notice rather than vanishing, and the notice itself
 * has reserved space so the block can always state its own incompleteness.
 */
export async function buildContextBlockDetailed(
  runId: string,
  maxChars = 6000,
): Promise<ContextBlockResult> {
  const items = await readMemory({ runId, limit: MEMORY_READ_LIMIT });
  const result: ContextBlockResult = {
    text: "",
    totalItems: items.length,
    includedItems: 0,
    truncatedItems: 0,
    omittedItems: 0,
  };
  if (items.length === 0) return result;

  // Held back so the incompleteness notice can always be written. A budget with
  // no room to say "entries were dropped" reintroduces the silent drop on the
  // last line of the function.
  const noticeReserve = Math.min(320, Math.floor(maxChars / 4));
  const bodyBudget = Math.max(0, maxChars - noticeReserve);
  const perItemCap = Math.max(MIN_ITEM_CHARS, Math.floor(bodyBudget / 4));

  const lines: string[] = [];
  const omittedTitles: string[] = [];
  let used = 0;

  for (const m of items) {
    const full = `- [${m.memoryType}] ${m.title}: ${m.content}`;
    const room = Math.min(perItemCap, bodyBudget - used);
    if (room < MIN_ITEM_CHARS) {
      result.omittedItems++;
      omittedTitles.push(m.title);
      continue;
    }
    if (full.length <= room) {
      lines.push(full);
      used += full.length + 1;
      result.includedItems++;
      continue;
    }
    const line = full.slice(0, Math.max(1, room - TRUNCATION_MARK.length)) + TRUNCATION_MARK;
    lines.push(line);
    used += line.length + 1;
    result.includedItems++;
    result.truncatedItems++;
  }

  if (result.truncatedItems > 0 || result.omittedItems > 0) {
    const essential =
      `- [context_notice] INCOMPLETE CONTEXT: ${result.omittedItems} of ${result.totalItems} memory ` +
      `entries omitted and ${result.truncatedItems} truncated to fit the budget. ` +
      `A fact missing here is unknown, not absent.`;
    const roomForNotice = Math.max(0, maxChars - used);
    const withTitles = omittedTitles.length
      ? `${essential} Omitted: ${omittedTitles.slice(0, 12).join("; ")}.`
      : essential;
    lines.push(withTitles.length <= roomForNotice ? withTitles : essential.slice(0, roomForNotice));
  }

  result.text = lines.join("\n");
  return result;
}

/**
 * String-only form of {@link buildContextBlockDetailed}, kept for existing
 * callers. Returns "" only when the run genuinely has no memory rows.
 */
export async function buildContextBlock(runId: string, maxChars = 6000): Promise<string> {
  const { text } = await buildContextBlockDetailed(runId, maxChars);
  return text;
}
