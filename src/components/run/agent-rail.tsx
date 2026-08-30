"use client";
import { cn } from "@/lib/utils/cn";

const AGENTS: { key: string; label: string; agentName: string; phases: string[] }[] = [
  { key: "Initializer", label: "Initializer", agentName: "InitializerAgent", phases: ["initializing"] },
  { key: "Supervisor", label: "Supervisor", agentName: "SupervisorAgent", phases: ["supervising"] },
  { key: "LiteratureRetrieval", label: "Literature retrieval", agentName: "LiteratureRetrievalAgent", phases: ["literature_retrieval"] },
  { key: "DomainRetrieval", label: "Domain retrieval", agentName: "DomainRetrievalAgent", phases: ["domain_retrieval"] },
  { key: "Generation", label: "Generation", agentName: "GenerationAgent", phases: ["generation"] },
  { key: "Proximity", label: "Proximity", agentName: "ProximityAgent", phases: ["clustering"] },
  { key: "Reflection", label: "Reflection", agentName: "ReflectionAgent", phases: ["reflection"] },
  { key: "Verification", label: "Verification", agentName: "VerificationAgent", phases: ["verification"] },
  { key: "Ranking", label: "Ranking", agentName: "RankingAgent", phases: ["ranking"] },
  { key: "Evolution", label: "Evolution", agentName: "EvolutionAgent", phases: ["evolution"] },
  { key: "CompletionAssessor", label: "Completion", agentName: "CompletionAssessorAgent", phases: ["completion_assessment"] },
  { key: "MetaReview", label: "Meta review", agentName: "MetaReviewAgent", phases: ["meta_review", "final_report"] },
];

export const AGENT_RAIL = AGENTS;

/**
 * What the rail says about one agent.
 *
 * "never_ran" is the state this component did not have. `done` was computed as
 * `completed.has(a.key) || isTerminal`, and isTerminal includes "failed" and
 * "cancelled" — so a run that died at Generation rendered all twelve agents in
 * the completed style, pixel-for-pixel identical to a run that genuinely
 * finished all twelve. The rail is the first thing anyone looks at to find out
 * how far a run got, and on exactly the runs where that question matters it
 * answered "all the way".
 *
 * Terminal status is not evidence that an agent ran. The only evidence is the
 * agent's own completed task, which is what `completed` carries.
 */
export type AgentRailState = "disabled" | "active" | "done" | "never_ran" | "pending";

export function agentRailState(args: {
  agentKey: string;
  agentName: string;
  currentPhase?: string | null;
  status: string;
  completed: Set<string>;
  disabled?: Set<string>;
  phases: string[];
}): AgentRailState {
  const { agentKey, agentName, currentPhase, status, completed, disabled, phases } = args;
  if (disabled?.has(agentName)) return "disabled";
  const terminal = isTerminalStatus(status);
  if (!terminal && phases.includes(currentPhase ?? "")) return "active";
  // Genuine completion only — never inferred from the run being over.
  if (completed.has(agentKey)) return "done";
  return terminal ? "never_ran" : "pending";
}

export function isTerminalStatus(status: string): boolean {
  return ["completed", "completed_with_limit", "failed", "cancelled"].includes(status);
}

export function AgentRail({
  currentPhase,
  status,
  completed,
  disabled,
  onToggleDisable,
}: {
  currentPhase?: string | null;
  status: string;
  completed: Set<string>;
  disabled?: Set<string>;
  onToggleDisable?: (agentName: string, nextDisabled: boolean) => void;
}) {
  const isTerminal = isTerminalStatus(status);
  return (
    <div className="flex flex-col gap-0">
      {AGENTS.map((a, idx) => {
        const state = agentRailState({
          agentKey: a.key,
          agentName: a.agentName,
          currentPhase,
          status,
          completed,
          disabled,
          phases: a.phases,
        });
        const isDisabled = state === "disabled";
        return (
          <div key={a.key} className="flex items-stretch gap-3 group" data-agent-state={state}>
            <div className="relative flex flex-col items-center w-3">
              <span
                className={cn(
                  "h-2 w-2 rounded-full mt-3",
                  state === "disabled"
                    ? "bg-zinc-800 opacity-50"
                    : state === "active"
                      ? "bg-primary pulse-dot"
                      : state === "done"
                        ? "bg-foreground"
                        : // never_ran is hollow: the run is over and this step
                          // has nothing behind it. Distinct from the solid dot
                          // of a step that ran, and from the filled grey of one
                          // still waiting its turn.
                          state === "never_ran"
                          ? "bg-transparent border border-dashed border-zinc-600"
                          : "bg-zinc-700",
                )}
              />
              {idx < AGENTS.length - 1 && (
                <span className="flex-1 w-px bg-border my-1" aria-hidden="true" />
              )}
            </div>
            <div className="pt-2 pb-3 flex-1 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div
                  className={cn(
                    "text-xs mono tracking-wider uppercase",
                    state === "disabled"
                      ? "text-muted-foreground/50 line-through"
                      : state === "active"
                        ? "text-primary"
                        : state === "done"
                          ? "text-foreground"
                          : "text-muted-foreground",
                  )}
                >
                  {a.label}
                </div>
                <div className="text-[10px] mono text-muted-foreground/80 mt-0.5">
                  {/* Said in words, not only in colour: a status conveyed by a
                      dot alone is one nobody reads on the run that matters. */}
                  {state === "never_ran" ? "did not run" : a.phases.join(", ")}
                </div>
              </div>
              {onToggleDisable && !isTerminal && (
                <button
                  onClick={() => onToggleDisable(a.agentName, !isDisabled)}
                  className="text-[10px] mono text-muted-foreground/70 hover:text-foreground opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                  title={isDisabled ? "Re-enable agent" : "Skip / disable agent"}
                >
                  {isDisabled ? "enable" : "skip"}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
