import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { ModelRouter } from "@/lib/models/router";
import { runAgentJson } from "@/lib/agents/core/prompt";
import { writeMemory } from "@/lib/agents/core/memory";
import { writeCheckpoint } from "@/lib/agents/core/checkpoint";
import { emitEvent } from "@/lib/agents/core/events";
import { ensureRunMemoryContext } from "@/lib/research-memory/pipeline-bridge";
import { COMPLETION_CRITERIA_MEMORY_TITLE } from "@/lib/agents/core/verification";
import { SOURCE_IDS } from "@/lib/sources";
import type { AgentInvocation, AgentExecResult } from "./context";

/**
 * Longest normalizedGoal persisted onto the run record.
 *
 * The slice was silent. `normalizedGoal` is not decoration: literature.ts uses
 * it as the fallback retrieval query when a run has no plan, and
 * verification.ts derives its code-inspection terms from it — so a goal cut
 * mid-sentence changes what gets searched and what counts as CODE_VERIFIED.
 * The `objective` memory row was written from the FULL string, so run.
 * normalizedGoal and the objective every agent reads could disagree with
 * nothing recording that they did.
 */
const MAX_PERSISTED_GOAL_CHARS = 4000;

/** Exported so tests can assert its source enum stays in sync with SourceId. */
export const InitSchema = z.object({
  normalizedGoal: z.string().min(8),
  domain: z.string().min(2),
  plan: z.array(z.string().min(4)).min(3),
  retrievalPlan: z.object({
    // Derived from SOURCE_IDS so a newly-added provider cannot silently drift
    // out of this schema. Hardcoding the literals here is what made the
    // InitializerAgent reject its own valid plan when "github" was added.
    sources: z.array(z.enum(SOURCE_IDS)).min(1),
    queries: z.array(z.string().min(2)).min(1),
  }),
  domainEntities: z.object({
    genes: z.array(z.string()).optional().default([]),
    proteins: z.array(z.string()).optional().default([]),
    diseases: z.array(z.string()).optional().default([]),
    pathways: z.array(z.string()).optional().default([]),
    compounds: z.array(z.string()).optional().default([]),
    organisms: z.array(z.string()).optional().default([]),
  }),
  completionCriteria: z.array(z.string().min(4)).min(5),
});

export type InitializerOutput = z.infer<typeof InitSchema>;

export async function runInitializer(ctx: AgentInvocation): Promise<AgentExecResult<InitializerOutput>> {
  // Research memory recall — no-op when disabled. Never injected into this
  // agent's own prompt (buildPrompt below is unchanged either way, keeping
  // InitializerAgent's prompt identical with memory on or off). Cached in
  // its own reserved table (ResearchRunMemoryContext), read directly by
  // GenerationAgent as its own prompt section — NOT via AgentMemory /
  // buildContextBlock's shared budget, which is what silently dropped it
  // in pilot V2. ensureRunMemoryContext() is also idempotent per run (a
  // second call here on an InitializerAgent retry is a no-op), so retries
  // never trigger a duplicate recall.
  await ensureRunMemoryContext(ctx.run.id, ctx.run.researchGoal);

  const provider = ModelRouter.for("supervisorPlanning");
  const userPrompt = buildPrompt(ctx);
  const { data } = await runAgentJson({
    provider,
    schema: InitSchema,
    systemPrompt: SYSTEM,
    userPrompt,
    // Calibrated 2026-08-25 from validation run #3's own failure data, at $0:
    // four consecutive InitializerAgent tasks failed at 1800, alternating
    // TRUNCATED_BEFORE_JSON (finishReason=length, completionTokens=1800/1800,
    // no JSON emitted) and SCHEMA_MISMATCH (completionCriteria truncated to 4
    // of the required 5) before the fifth succeeded. 1800 was the audit
    // outlier — every other agent sits at 4000-11000.
    //
    // InitSchema is not small: normalizedGoal + domain + plan(>=3) + a full
    // retrievalPlan (the model echoes the whole frozen query list) + six
    // domainEntities arrays + completionCriteria(>=5). On a reasoning model
    // the thinking budget is spent before any of that is emitted. 6000 gives
    // roughly 3x the observed truncation point, in line with ProximityAgent
    // (7500) which failed at the same 1800.
    maxTokens: 6000,
    temperature: 0.2,
    signal: ctx.signal,
    runId: ctx.run.id,
    ctx: { runId: ctx.run.id, sessionId: ctx.session.id, taskId: ctx.task.id, agentName: "InitializerAgent" },
  });

  // The domain the run will actually carry. `ctx.run.domain ?? data.domain`
  // keeps the user's value when they gave one — but `??` is not a blank check,
  // so an empty-string domain won over the model's answer and left the run
  // with no domain while the event log below reported the model's. Every
  // consumer (retrieval-policy's biomedical classification, the report header)
  // reads run.domain, so the effective value is the only one worth recording.
  const effectiveDomain = resolveEffectiveDomain(ctx.run.domain, data.domain);

  const goalTruncatedBy = Math.max(0, data.normalizedGoal.length - MAX_PERSISTED_GOAL_CHARS);

  // Persist normalization on the run record.
  await prisma.researchRun.update({
    where: { id: ctx.run.id },
    data: {
      normalizedGoal: data.normalizedGoal.slice(0, MAX_PERSISTED_GOAL_CHARS),
      domain: effectiveDomain,
      constraints: {
        ...((ctx.run.constraints as object | null) ?? {}),
        domainEntities: data.domainEntities,
        retrievalPlan: data.retrievalPlan,
      } as unknown as import("@prisma/client").Prisma.InputJsonValue,
    },
  });

  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "objective",
    title: "Normalized research objective",
    // Says so when the run record holds a shorter objective than this row
    // does. Both copies are load-bearing and they can now differ; a reader
    // that cannot tell which one it has is reading an unknown, not a fact.
    content: goalTruncatedBy > 0
      ? `${data.normalizedGoal}\n\n[NOTE: the run record's normalizedGoal column holds only the first ` +
        `${MAX_PERSISTED_GOAL_CHARS} characters of the above (${goalTruncatedBy} characters were cut). ` +
        `Anything derived from that column — fallback retrieval queries, code-inspection terms — was ` +
        `derived from the prefix, not from this full objective.]`
      : data.normalizedGoal,
    importanceScore: 0.95,
  });
  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "plan",
    title: "Initial research plan",
    content: data.plan.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    payload: { plan: data.plan },
    importanceScore: 0.9,
  });
  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "decision",
    title: "Retrieval plan",
    content: `Sources: ${data.retrievalPlan.sources.join(", ")}\nQueries: ${data.retrievalPlan.queries.join(" | ")}`,
    payload: data.retrievalPlan,
    importanceScore: 0.85,
  });
  await writeMemory({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    memoryType: "decision",
    title: COMPLETION_CRITERIA_MEMORY_TITLE,
    content: data.completionCriteria.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    payload: { completionCriteria: data.completionCriteria },
    importanceScore: 0.95,
  });

  await writeCheckpoint({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    checkpointType: "initialization",
    summary: "Initializer wrote plan, retrieval plan, and completion criteria.",
    state: data as unknown as Record<string, unknown>,
  });
  await emitEvent({
    runId: ctx.run.id,
    sessionId: ctx.session.id,
    taskId: ctx.task.id,
    agentName: "InitializerAgent",
    eventType: "info",
    title: "Run plan ready",
    // The domain the run HAS, not the one the model proposed and this function
    // then discarded in favour of the user's. Reporting `data.domain` made the
    // durable event log assert a domain the run does not carry whenever the
    // two differ, and this event is what an auditor reads afterwards.
    //
    // `sources planned` is stated as planned, not as configured: nothing reads
    // `retrievalPlan.sources` — literature.ts takes only `.queries` and gets
    // its provider list from run.sourceConfig — so this number describes the
    // model's intent and not what will be queried. See the audit note in the
    // report; making it authoritative is a supervisor change, not a fix here.
    message:
      `Domain=${effectiveDomain}. ${data.plan.length}-step plan. ` +
      `${data.retrievalPlan.queries.length} queries planned across ` +
      `${data.retrievalPlan.sources.length} proposed source(s) (providers actually queried come from sourceConfig).`,
    payload: { ...data, effectiveDomain },
  });

  return {
    output: data,
    summary: `Initialized run: domain=${effectiveDomain}; ${data.plan.length} plan steps; ${data.completionCriteria.length} completion criteria.`,
  };
}

const SYSTEM = `You are the ResearchOS InitializerAgent. You convert a user's free-text research goal
into structured, durable scaffolding for a long-horizon multi-agent run.

You must be specific and scientifically grounded. Plans should be high-level research strategy,
not protocols.

Return strict JSON.`;

/**
 * The domain the run will actually carry, exported so it can be asserted
 * without a paid call.
 *
 * A user-supplied domain wins — but only when the user actually supplied one.
 * `runDomain ?? modelDomain` treated "" and "   " as supplied, so a run
 * created with a blank domain field kept the blank and discarded the model's
 * answer, while the event log reported the model's. Two different domains, one
 * run, nothing saying which.
 */
export function resolveEffectiveDomain(runDomain: string | null | undefined, modelDomain: string): string {
  return runDomain?.trim() ? runDomain : modelDomain;
}

/** Exported so tests can assert what the paid prompt actually says. */
export function buildPrompt(ctx: AgentInvocation): string {
  // The run's constraints column is where THIS agent writes `domainEntities`
  // and `retrievalPlan`. On a retry — the failure mode this agent has a
  // documented history of, four consecutive failures before a fifth succeeded
  // (docs/postmortems/2026-08-25-validation-v3-frozen-result.md §3) — a
  // previous attempt's output is already sitting there, and rendering the raw
  // column labelled "User constraints" presents the model's own discarded
  // draft to it as something the user asked for. Only the keys the user can
  // actually set are shown under that label.
  const rawConstraints = (ctx.run.constraints as Record<string, unknown> | null) ?? {};
  const { domainEntities: _de, retrievalPlan: _rp, ...userConstraints } = rawConstraints;
  return [
    `Research goal: ${ctx.run.researchGoal}`,
    `User-provided domain: ${ctx.run.domain?.trim() ? ctx.run.domain : "(unspecified)"}`,
    `User constraints: ${JSON.stringify(userConstraints)}`,
    `Source config: ${JSON.stringify(ctx.run.sourceConfig ?? {})}`,
    "",
    // The source list below is interpolated from SOURCE_IDS for the same
    // reason InitSchema derives its enum from it. Fixing the schema and
    // leaving this literal hardcoded moves the drift one layer up instead of
    // removing it: a provider added to SOURCE_IDS would then be accepted by
    // the validator and never mentioned to the model, so the model could not
    // plan for a source the run has enabled. The 2026-08-25 incident was the
    // mirror image of that — the validator rejecting a provider the prompt
    // had advertised.
    "Schema:",
    `{
  "normalizedGoal": "Specific, falsifiable rewording of the user's goal.",
  "domain": "General biology" | "Drug discovery" | "Genetics" | "Protein science" | "Chemistry" | "Materials science" | "Aging research" | "Disease mechanism" | "Other" ,
  "plan": ["step 1 ...", "step 2 ...", "step 3 ...", ...],
  "retrievalPlan": {
    "sources": [${SOURCE_IDS.map((s) => `"${s}"`).join(", ")}],
    "queries": ["concrete search query string", "another search query", ...]
  },
  "domainEntities": {
    "genes": [...], "proteins": [...], "diseases": [...], "pathways": [...], "compounds": [...], "organisms": [...]
  },
  "completionCriteria": [
    "at least 3 distinct mechanism-grounded hypotheses ...",
    "evidence support drawn from retrieved sources ...",
    "..."
  ]
}`,
    "",
    "Return ONLY the JSON object.",
  ].join("\n");
}
