import { NextResponse } from "next/server";
import { ModelRouter } from "@/lib/models/router";
import { env, hasActiveProviderKey } from "@/lib/utils/env";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Health-checks whichever provider LLM_PROVIDER currently selects. Response
 * shape is provider-neutral (`provider`/`configured`/`message`/`error`) so
 * switching LLM_PROVIDER doesn't require a client change.
 */
export async function GET() {
  const active = env().LLM_PROVIDER;
  if (!hasActiveProviderKey()) {
    return NextResponse.json({ ok: false, provider: active, configured: false }, { status: 503 });
  }
  const provider = ModelRouter.for("supervisorPlanning");
  try {
    const health = await provider.healthCheck();
    return NextResponse.json({ provider: active, configured: true, ...health });
  } catch (err) {
    return NextResponse.json(
      { ok: false, provider: active, configured: true, error: err instanceof Error ? err.message : String(err) },
      { status: 503 },
    );
  }
}
