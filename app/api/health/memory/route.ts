import { NextResponse } from "next/server";
import { env, isMemoryEnabled } from "@/lib/utils/env";
import { getResearchMemoryProvider } from "@/lib/research-memory";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Diagnostics only — never called by agent code. Reports whether Research
 * Memory is on, which provider, and whether it's reachable, without ever
 * touching Hindsight Cloud (there's no cloud code path to touch).
 */
export async function GET() {
  const enabled = isMemoryEnabled();
  if (!enabled) {
    return NextResponse.json({
      enabled: false,
      provider: env().RESEARCH_MEMORY_PROVIDER,
      status: "disabled",
      storage: "local",
      cloud: "disabled",
    });
  }

  const provider = getResearchMemoryProvider();
  if (!provider) {
    return NextResponse.json({ enabled: true, provider: null, status: "unhealthy", storage: "local", cloud: "disabled" });
  }

  const [health, stats] = await Promise.all([provider.healthCheck(), provider.getStats()]);
  return NextResponse.json({
    enabled: true,
    provider: provider.name,
    status: health.ok ? "healthy" : "unhealthy",
    message: health.message,
    latencyMs: health.latencyMs,
    storage: "local",
    cloud: "disabled",
    records: stats.totalRecords,
  });
}
