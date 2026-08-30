"use client";
import { useEffect, useState, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { cn } from "@/lib/utils/cn";

export interface UiEvent {
  id: string;
  agentName: string;
  eventType: string;
  title: string;
  message: string;
  createdAt: string;
  payload?: any;
}

const EVENT_COLORS: Record<string, string> = {
  task_started: "border-l-primary",
  task_completed: "border-l-emerald-400",
  task_failed: "border-l-red-400",
  task_aborted: "border-l-amber-400",
  step_skipped: "border-l-amber-400",
  user_message: "border-l-primary",
  config_updated: "border-l-indigo-400",
  hypothesis_created: "border-l-purple-400",
  evidence_created: "border-l-sky-400",
  debate_round: "border-l-indigo-400",
  ranking_updated: "border-l-indigo-400",
  completion_assessed: "border-l-emerald-400",
  final_report_ready: "border-l-emerald-400",
  recommendation: "border-l-purple-400/50",
  checkpoint: "border-l-zinc-400/40",
  budget_limit: "border-l-amber-400",
  session_completed: "border-l-emerald-400",
  session_failed: "border-l-red-400",
  session_paused: "border-l-amber-400",
  session_cancelled: "border-l-zinc-500",
};

/**
 * Event types that mean something went wrong. A type that is not in
 * EVENT_COLORS falls back to a neutral grey border — the same treatment a
 * `checkpoint` gets — so any failure event added after this map was written
 * renders as routine. Matching on the type's own shape catches those: a
 * colour map is a lookup table that silently defaults to "fine".
 */
const FAILURE_PATTERN = /(fail|error|abort|cancel|timeout|denied|refus|breaker|degrad|stall|stagnat)/i;
const WARNING_PATTERN = /(skip|limit|pause|warn|declin|incomplete|partial|stale)/i;

export function borderClassFor(eventType: string): string {
  const known = EVENT_COLORS[eventType];
  if (known) return known;
  if (FAILURE_PATTERN.test(eventType)) return "border-l-red-400";
  if (WARNING_PATTERN.test(eventType)) return "border-l-amber-400";
  return "border-l-zinc-700";
}

export function EventStream({ events, runIsTerminal }: { events: UiEvent[]; runIsTerminal?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);

  useEffect(() => {
    if (stick && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [events, stick]);

  return (
    <div
      ref={ref}
      onScroll={() => {
        if (!ref.current) return;
        const atBottom =
          ref.current.scrollHeight - ref.current.scrollTop - ref.current.clientHeight < 40;
        setStick(atBottom);
      }}
      className="h-full overflow-y-auto pr-2"
    >
      <AnimatePresence initial={false}>
        {events.map((e) => (
          <motion.div
            key={e.id}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18 }}
            className={cn(
              "border-l-2 pl-3 pr-2 py-2 mb-1 bg-card/30 hover:bg-card transition-colors rounded-r-sm",
              borderClassFor(e.eventType),
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] mono uppercase tracking-wider text-muted-foreground">
                {e.agentName} · {e.eventType.replace(/_/g, " ")}
              </div>
              <div className="text-[10px] mono text-muted-foreground/70">
                {new Date(e.createdAt).toLocaleTimeString()}
              </div>
            </div>
            <div className="text-sm tracking-tight mt-0.5">{e.title}</div>
            {e.message && (
              <div className="text-xs text-muted-foreground mt-0.5 line-clamp-4">{e.message}</div>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
      {events.length === 0 &&
        // "Waiting for events…" asserts that events are still coming. For a
        // run that has already ended, an empty stream means the events were
        // never written or could not be loaded — the opposite of waiting, and
        // it used to render with identical words.
        (runIsTerminal ? (
          <div className="text-xs text-amber-400/80 p-4">
            This run has ended and no events were loaded. Not &ldquo;waiting&rdquo; — either nothing was recorded or the event stream
            could not be read.
          </div>
        ) : (
          <div className="text-xs text-muted-foreground p-4">Waiting for events…</div>
        ))}
    </div>
  );
}
