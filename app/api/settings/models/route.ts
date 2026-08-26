import { NextResponse } from "next/server";
import { requireUserId, withApiErrors } from "@/lib/auth/session";
import { ModelRouter, PURPOSE_TIER } from "@/lib/models/router";

export const dynamic = "force-dynamic";

const PURPOSES = Object.keys(PURPOSE_TIER);

/**
 * Settings — Models.
 *
 * The model layer is fully driven by env (`LLM_PROVIDER` plus per-provider
 * `ANTHROPIC_*` / `DEEPSEEK_*` vars, each with a reasoning and a flash model —
 * see PURPOSE_TIER). PATCH is intentionally a no-op that surfaces guidance to
 * the user, because writing API keys to the database would be a regression
 * in security.
 */
export const GET = withApiErrors(async () => {
  await requireUserId();
  const status = ModelRouter.status();
  return NextResponse.json({
    active: status.active,
    purposeTiers: PURPOSE_TIER,
    providers: {
      anthropic: {
        label: "Anthropic",
        configured: status.anthropic.configured,
        model: status.anthropic.model,
        flashModel: status.anthropic.flashModel,
        purposes: status.active === "anthropic" ? PURPOSES : [],
      },
      deepseek: {
        label: "DeepSeek",
        configured: status.deepseek.configured,
        model: status.deepseek.model,
        flashModel: status.deepseek.flashModel,
        baseUrl: status.deepseek.baseUrl,
        purposes: status.active === "deepseek" ? PURPOSES : [],
      },
    },
  });
});

export const PATCH = withApiErrors(async () => {
  await requireUserId();
  return NextResponse.json(
    {
      ok: true,
      message:
        "Model provider configuration is read from environment variables (.env). Restart the worker after changing them.",
    },
    { status: 200 },
  );
});
