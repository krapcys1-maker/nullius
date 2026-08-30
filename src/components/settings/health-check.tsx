"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export function ModelHealthCheck() {
  const [state, setState] = useState<"idle" | "checking" | "ok" | "fail">("idle");
  const [message, setMessage] = useState<string>("");

  const check = async () => {
    setState("checking");
    setMessage("");
    try {
      const res = await fetch("/api/health/models");
      const j = await res.json();
      if (res.ok && j.ok) {
        setState("ok");
        setMessage(j.message ?? "ok");
      } else {
        setState("fail");
        setMessage(j.error ?? j.message ?? "health check failed");
      }
    } catch (err) {
      setState("fail");
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Button variant="outline" size="sm" onClick={check} disabled={state === "checking"}>
        {state === "checking" ? "Checking..." : "Run health check"}
      </Button>
      {state === "ok" && <Badge variant="success">healthy</Badge>}
      {state === "fail" && <Badge variant="danger">failed</Badge>}
      {message && <span className="text-xs mono text-muted-foreground truncate max-w-md">{message}</span>}
    </div>
  );
}

/**
 * A health check has three outcomes, not two, and the third one is the whole
 * point of running it: the answer, the opposite answer, and "the question
 * could not be asked". Collapsing the third into either of the first two turns
 * a diagnostic into a source of false reassurance.
 *
 * "unreachable" is that third state. It is never a claim about the subsystem's
 * health — only about our ability to find out.
 */
export type HealthOutcome = "ok" | "fail" | "disabled" | "unreachable";

/**
 * Memory health, decided from the response rather than from the body alone.
 *
 * This used to read `res.json()` and branch on `!j.enabled` without ever
 * consulting `res.ok`. Any error response whose body lacks an `enabled` field
 * — a 500 from the route, a 502 from a proxy, a JSON error envelope — took the
 * `!j.enabled` branch and rendered the grey "disabled" badge: byte-for-byte
 * the display for memory being intentionally switched off. The one screen
 * whose job is to tell you whether Research Memory is working reported an
 * outage as a configuration choice.
 */
export async function checkMemoryHealth(
  fetchImpl: typeof fetch = fetch,
): Promise<{ state: HealthOutcome; message: string }> {
  try {
    const res = await fetchImpl("/api/health/memory");
    // Status first. A body cannot be trusted to describe a request that failed.
    if (!res.ok) {
      return { state: "unreachable", message: `health endpoint returned HTTP ${res.status}` };
    }
    const j = (await res.json()) as { enabled?: boolean; status?: string; message?: string };
    // Only a successful response may assert that memory is switched off.
    if (!j.enabled) return { state: "disabled", message: "" };
    if (j.status === "healthy") return { state: "ok", message: j.message ?? "ok" };
    return { state: "fail", message: j.message ?? "health check failed" };
  } catch (err) {
    // Network failure or an unparseable body: still "could not ask", never a
    // verdict on the subsystem.
    return { state: "unreachable", message: err instanceof Error ? err.message : String(err) };
  }
}

export function MemoryHealthCheck() {
  const [state, setState] = useState<"idle" | "checking" | HealthOutcome>("idle");
  const [message, setMessage] = useState<string>("");

  const check = async () => {
    setState("checking");
    setMessage("");
    const outcome = await checkMemoryHealth();
    setState(outcome.state);
    setMessage(outcome.message);
  };

  return (
    <div className="flex items-center gap-2">
      <Button variant="outline" size="sm" onClick={check} disabled={state === "checking"}>
        {state === "checking" ? "Checking..." : "Run health check"}
      </Button>
      {state === "ok" && <Badge variant="success">healthy</Badge>}
      {state === "fail" && <Badge variant="danger">unhealthy</Badge>}
      {state === "disabled" && <Badge variant="muted">disabled</Badge>}
      {state === "unreachable" && <Badge variant="warning">check failed</Badge>}
      {message && <span className="text-xs mono text-muted-foreground truncate max-w-md">{message}</span>}
    </div>
  );
}

export interface SourceHealthReport {
  state: "done" | "unreachable";
  results: Record<string, { ok: boolean; message: string }>;
  message: string;
}

/**
 * Source health for every provider.
 *
 * Two defects lived here. There was no `res.ok` check, so an error page that
 * happened to parse as JSON produced an empty result grid indistinguishable
 * from "no sources configured". Worse, the `catch` set state to "done" and
 * left `results` alone — so a re-check that failed outright kept rendering the
 * PREVIOUS run's green "ok" badges, freshly, as if they had just been
 * measured. A failed health check displayed healthy sources.
 *
 * Returning the results alongside the state is what makes that unrepresentable:
 * the caller assigns both together, so there is no path on which a stale grid
 * survives a new check.
 */
export async function checkSourceHealth(fetchImpl: typeof fetch = fetch): Promise<SourceHealthReport> {
  try {
    const res = await fetchImpl("/api/health/sources");
    if (!res.ok) {
      return { state: "unreachable", results: {}, message: `health endpoint returned HTTP ${res.status}` };
    }
    const j = (await res.json()) as { sources?: Record<string, { ok: boolean; message: string }> };
    return { state: "done", results: j.sources ?? {}, message: "" };
  } catch (err) {
    return { state: "unreachable", results: {}, message: err instanceof Error ? err.message : String(err) };
  }
}

export function SourceHealthCheck() {
  const [state, setState] = useState<"idle" | "checking" | "done" | "unreachable">("idle");
  const [results, setResults] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [message, setMessage] = useState<string>("");

  const check = async () => {
    setState("checking");
    setMessage("");
    const report = await checkSourceHealth();
    // Assigned unconditionally, on every outcome: a failed check must never
    // leave the last successful check's badges on screen.
    setResults(report.results);
    setMessage(report.message);
    setState(report.state);
  };

  return (
    <div>
      <Button variant="outline" size="sm" onClick={check} disabled={state === "checking"}>
        {state === "checking" ? "Pinging sources..." : "Run health check"}
      </Button>
      {state === "unreachable" && (
        <div className="mt-3 flex items-center gap-2">
          <Badge variant="warning">check failed</Badge>
          <span className="text-xs mono text-muted-foreground truncate max-w-md">
            {message || "could not reach the source health endpoint"}
          </span>
        </div>
      )}
      {state === "done" && (
        <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
          {Object.entries(results).map(([id, r]) => (
            <div key={id} className="border border-border rounded-md p-2 flex items-center justify-between bg-card/40">
              <div className="text-sm font-medium mono">{id}</div>
              <Badge variant={r.ok ? "success" : "danger"}>{r.ok ? "ok" : r.message?.slice(0, 24) ?? "fail"}</Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
