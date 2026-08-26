import { ModelRouter, PURPOSE_TIER } from "@/lib/models/router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ModelHealthCheck } from "@/components/settings/health-check";

export const dynamic = "force-dynamic";

const REASONING_PURPOSES = Object.entries(PURPOSE_TIER)
  .filter(([, tier]) => tier === "reasoning")
  .map(([purpose]) => purpose);
const FLASH_PURPOSES = Object.entries(PURPOSE_TIER)
  .filter(([, tier]) => tier === "flash")
  .map(([purpose]) => purpose);

function pluralizePurposes(n: number): string {
  return `${n} purpose${n === 1 ? "" : "s"}`;
}

export default async function ModelsSettings() {
  const status = ModelRouter.status();
  const providers = [
    {
      key: "anthropic" as const,
      label: "Anthropic",
      configured: status.anthropic.configured,
      model: status.anthropic.model,
      flashModel: status.anthropic.flashModel,
      envSnippet: `LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=...\nANTHROPIC_MODEL=${status.anthropic.model}\nANTHROPIC_FLASH_MODEL=${status.anthropic.flashModel}`,
    },
    {
      key: "deepseek" as const,
      label: "DeepSeek",
      configured: status.deepseek.configured,
      model: status.deepseek.model,
      flashModel: status.deepseek.flashModel,
      envSnippet: `LLM_PROVIDER=deepseek\nDEEPSEEK_API_KEY=...\nDEEPSEEK_BASE_URL=${status.deepseek.baseUrl}\nDEEPSEEK_MODEL=${status.deepseek.model}\nDEEPSEEK_FLASH_MODEL=${status.deepseek.flashModel}`,
    },
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-3xl mx-auto px-8 py-10 space-y-6">
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">Models</h1>
          <p className="text-sm text-muted-foreground mt-1">
            ResearchOS routes every agent purpose through a provider abstraction. The active
            provider is selected by <code className="mono text-[12px]">LLM_PROVIDER</code> and all
            configuration is read from environment variables — restart the worker after editing them.
          </p>
        </header>

        {providers.map((p) => (
          <Card key={p.key}>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>{p.label}</CardTitle>
                <div className="flex items-center gap-2">
                  {status.active === p.key && <Badge variant="outline">active</Badge>}
                  <Badge variant={p.configured ? "success" : "warning"}>
                    {p.configured ? "configured" : "needs key"}
                  </Badge>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-sm text-muted-foreground mb-3">
                {status.active === p.key
                  ? "Every agent purpose routes through this provider, split across two tiers by cost/capability."
                  : "Not active. Set LLM_PROVIDER below and restart the worker to switch to this provider."}
              </div>
              {status.active === p.key && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-4">
                  <div className="border border-border rounded-md p-2 bg-card/40">
                    <div className="text-xs text-muted-foreground mb-1">reasoning · {pluralizePurposes(REASONING_PURPOSES.length)}</div>
                    <Badge variant="outline" className="mono">{p.model}</Badge>
                  </div>
                  <div className="border border-border rounded-md p-2 bg-card/40">
                    <div className="text-xs text-muted-foreground mb-1">flash · {pluralizePurposes(FLASH_PURPOSES.length)}</div>
                    <Badge variant="outline" className="mono">{p.flashModel}</Badge>
                  </div>
                </div>
              )}
              {status.active === p.key && <ModelHealthCheck />}
              <pre className="mt-4 text-[11px] mono bg-black/40 border border-border rounded-md p-3 overflow-x-auto">
                {`# .env\n${p.envSnippet}`}
              </pre>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
