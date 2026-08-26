import { env, isMemoryEnabled } from "@/lib/utils/env";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { MemoryHealthCheck } from "@/components/settings/health-check";

export const dynamic = "force-dynamic";

export default async function MemorySettings() {
  const enabled = isMemoryEnabled();
  const cfg = env();

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-8 py-10 space-y-6">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">Research Memory</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Local, persistent, cross-run knowledge store backed by self-hosted{" "}
            <a href="https://github.com/vectorize-io/hindsight" target="_blank" rel="noreferrer" className="underline">
              Hindsight
            </a>
            . No agent reads or writes memory yet — see{" "}
            <code className="mono text-[12px]">docs/RESEARCH_MEMORY_ARCHITECTURE.md</code>.
          </p>
        </header>

        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle>Status</CardTitle>
              <Badge variant={enabled ? "success" : "muted"}>{enabled ? "Enabled" : "Disabled"}</Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <dl className="grid grid-cols-2 gap-y-2 text-sm">
              <dt className="text-muted-foreground">Provider</dt>
              <dd className="mono">{cfg.RESEARCH_MEMORY_PROVIDER} (local)</dd>
              <dt className="text-muted-foreground">Storage</dt>
              <dd>Local disk (bind-mounted)</dd>
              <dt className="text-muted-foreground">Cloud</dt>
              <dd>
                <Badge variant="muted">Disabled</Badge>
              </dd>
              <dt className="text-muted-foreground">Recall limit</dt>
              <dd className="mono">{cfg.RESEARCH_MEMORY_RECALL_LIMIT} records</dd>
              <dt className="text-muted-foreground">Context token budget</dt>
              <dd className="mono">{cfg.RESEARCH_MEMORY_CONTEXT_TOKEN_BUDGET}</dd>
            </dl>
            {enabled && <MemoryHealthCheck />}
            <pre className="mt-2 text-[11px] mono bg-black/40 border border-border rounded-md p-3 overflow-x-auto">
              {`# .env
RESEARCH_MEMORY_ENABLED=${enabled}
RESEARCH_MEMORY_PROVIDER=${cfg.RESEARCH_MEMORY_PROVIDER}
HINDSIGHT_BASE_URL=${cfg.HINDSIGHT_BASE_URL}
HINDSIGHT_DATA_PATH=${cfg.HINDSIGHT_DATA_PATH}`}
            </pre>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Pilot V1</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            Pilot V1 must run with memory off, so it measures the pipeline fixes alone. This
            instance is currently{" "}
            <span className={enabled ? "text-amber-400" : "text-emerald-400"}>
              {enabled ? "ENABLED — do not launch Pilot V1 against this config" : "disabled, as required for Pilot V1"}
            </span>
            .
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>What gets written</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground space-y-1">
            <div>Verified evidence, verified negative evidence, final hypotheses that survived critique/ranking, rejected hypotheses with a stated reason, open questions, run summaries, and explicitly-imported AAMR results.</div>
            <div className="pt-1">Never: raw sources, pre-verification evidence, generation drafts, or reasoning traces — enforced by a write gate in the provider itself.</div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
