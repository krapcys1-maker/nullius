import { prisma } from "@/lib/db/prisma";
import { writeMemory } from "@/lib/agents/core/memory";
import { logToolCall } from "@/lib/tools/registry";
import { isProcessWork } from "@/lib/agents/core/mechanism-terms";
import { SOURCE_REGISTRY, DEFAULT_SOURCE_CONFIG, dedupeDocuments, type SourceId } from "@/lib/sources";
import type { NormalizedDocument } from "@/lib/sources/types";
import type { AgentInvocation, AgentExecResult } from "./context";

/**
 * Why this pass legitimately did no work.
 *
 * Same contract as GenerationAgent/RankingAgent/EvolutionAgent (see
 * src/lib/agents/core/verification.ts): only an explicit sentinel makes a
 * zero-result pass verifiable as a success. A bare `stored: 0` must keep
 * failing, because "every ChEMBL call returned HTTP 500" and "this run has no
 * compound to look up" produce the identical number.
 */
export type DomainDecline = "no_domain_sources" | "no_domain_entities";

interface DomainOutput {
  attempted: string[];
  stored: number;
  failures: { source: string; message: string }[];
  /** How many searches this pass actually sent. Distinguishes "searched and found nothing" from "sent nothing". */
  queriesIssued: number;
  declinedReason?: DomainDecline;
}

const DOMAIN_SOURCES: SourceId[] = ["chembl", "uniprot", "alphafold"];

/**
 * DomainRetrievalAgent
 *
 * Pulls ChEMBL / UniProt / AlphaFold data when those sources are enabled and
 * the constraints contain entities the tools can act on (proteins/compounds).
 * When there is nothing actionable it declines explicitly (`declinedReason`)
 * rather than returning a bare zero, so the supervisor doesn't keep
 * rescheduling it *and* the verifier can still fail a pass that broke.
 */
export async function runDomainRetrieval(ctx: AgentInvocation): Promise<AgentExecResult<DomainOutput>> {
  const cfg = (ctx.run.sourceConfig as Record<string, { enabled?: boolean; maxResults?: number }> | null) ?? {};
  const constraints = (ctx.run.constraints as Record<string, unknown> | null) ?? {};
  const entities = (constraints?.domainEntities ?? {}) as Record<string, string[] | undefined>;
  const goal = ctx.run.normalizedGoal ?? ctx.run.researchGoal;

  const queries: Partial<Record<SourceId, string[]>> = {
    chembl: dedupe(
      [
        ...((entities.compounds as string[] | undefined) ?? []),
        ...((entities.proteins as string[] | undefined) ?? []),
      ].slice(0, 4),
    ),
    uniprot: dedupe(
      [
        ...((entities.proteins as string[] | undefined) ?? []),
        ...((entities.genes as string[] | undefined) ?? []),
      ].slice(0, 4),
    ),
    alphafold: dedupe(((entities.proteins as string[] | undefined) ?? []).slice(0, 3)),
  };

  // Fallback: use the goal as a query for ChEMBL / UniProt when no entities
  // were named — but ONLY when the goal reads as a subject, not as an
  // instruction.
  //
  // Unconditionally, this fallback searched ChEMBL's molecule index and
  // UniProt's protein index for the first 80 characters of an English task
  // description ("Identify mechanisms that remedy retrieval anchor failure
  // in..."). Those return nothing, reliably — and the pass then recorded
  // `attempted: ["chembl","uniprot"], stored: 0, failures: []`, which reads as
  // "we searched the chemistry and protein databases and there is nothing
  // there" when the truth is "this run never had a compound or protein to look
  // up". It also made `attempted` non-empty on every run with those sources
  // enabled, so the decline path below could never be reached.
  //
  // This is the same root pattern as the CODE_VERIFIED and query-leak defects:
  // task-meta prose used as domain vocabulary. isProcessWork() is the filter
  // this repository already uses for it (see mechanism-terms.ts). A goal that
  // genuinely names its subject — "BRD4 inhibitors in triple-negative breast
  // cancer" — still passes through.
  const goalQuery = goal.slice(0, 80).trim();
  const goalIsUsableAsQuery = goalQuery.length > 0 && !isProcessWork(goalQuery);
  if (goalIsUsableAsQuery) {
    if ((queries.chembl?.length ?? 0) === 0) queries.chembl = [goalQuery];
    if ((queries.uniprot?.length ?? 0) === 0) queries.uniprot = [goalQuery];
  }

  const attempted: string[] = [];
  const failures: { source: string; message: string }[] = [];
  const collected: NormalizedDocument[] = [];
  let enabledCount = 0;
  let queriesIssued = 0;

  for (const sid of DOMAIN_SOURCES) {
    const sCfg = { ...DEFAULT_SOURCE_CONFIG[sid], ...(cfg?.[sid] ?? {}) };
    if (!sCfg.enabled) continue;
    enabledCount++;
    const qList = queries[sid] ?? [];
    if (qList.length === 0) continue;
    attempted.push(sid);
    for (const q of qList) {
      queriesIssued++;
      try {
        const result = await logToolCall(
          {
            runId: ctx.run.id,
            sessionId: ctx.session.id,
            taskId: ctx.task.id,
            agentName: "DomainRetrievalAgent",
          },
          `${sid}.search`,
          { query: q, limit: sCfg.maxResults },
          () => SOURCE_REGISTRY[sid].search({ query: q, limit: sCfg.maxResults }),
        );
        for (const f of result.failures) failures.push(f);
        for (const d of result.documents) collected.push(d);
      } catch (err) {
        failures.push({ source: sid, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  const fresh = dedupeDocuments(collected);
  if (fresh.length > 0) {
    await prisma.sourceDocument.createMany({
      data: fresh.map((d) => ({
        runId: ctx.run.id,
        sourceType: d.sourceType,
        title: d.title.slice(0, 1000),
        authors: (d.authors ?? []) as unknown as object,
        abstract: d.abstract?.slice(0, 12_000),
        url: d.url?.slice(0, 1000),
        doi: d.doi?.slice(0, 200),
        pmid: d.pmid?.slice(0, 50),
        year: d.year,
        raw: d.raw as unknown as object,
      })),
    });
  }

  if (fresh.length > 0) {
    await writeMemory({
      runId: ctx.run.id,
      sessionId: ctx.session.id,
      memoryType: "source_summary",
      title: `Domain retrieval added ${fresh.length} documents`,
      content: fresh
        .slice(0, 20)
        .map((d) => `- ${d.sourceType.toUpperCase()} — ${d.title.slice(0, 240)}`)
        .join("\n"),
      payload: { attempted, failures },
      importanceScore: 0.5,
    });
  }

  // A decline is only earned when nothing was searchable in the first place.
  // Once a single query went out, this pass's outcome is decided by what the
  // providers actually did — and the verifier reads that from the ToolCall
  // rows, not from here.
  const declinedReason: DomainDecline | undefined =
    attempted.length > 0 ? undefined : enabledCount === 0 ? "no_domain_sources" : "no_domain_entities";

  return {
    output: { attempted, stored: fresh.length, failures, queriesIssued, declinedReason },
    summary:
      declinedReason === "no_domain_sources"
        ? "Domain retrieval declined: no domain sources enabled."
        : declinedReason === "no_domain_entities"
          ? "Domain retrieval declined: no compounds/proteins/genes named, and the goal is not usable as a database query."
          : `Domain retrieval added ${fresh.length} documents from ${attempted.join(", ")} (${queriesIssued} quer${queriesIssued === 1 ? "y" : "ies"}, ${failures.length} failure(s)).`,
  };
}

function dedupe(arr: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of arr) {
    const k = s.trim();
    if (!k) continue;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}
