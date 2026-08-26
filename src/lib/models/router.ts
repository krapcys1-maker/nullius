import { AnthropicProvider } from "./anthropic";
import { DeepSeekProvider } from "./deepseek";
import type { ModelProvider, ModelPurpose } from "./provider";
import { env, hasAnthropicKey, hasDeepseekKey } from "@/lib/utils/env";

export type ModelTier = "flash" | "reasoning";

/**
 * Maps each research purpose to a cost/capability tier.
 *
 * "flash" = cheap/fast, for high-volume or mostly-mechanical work.
 * "reasoning" = the strong model, for planning, synthesis, critique, and
 * judging — anywhere a wrong call is expensive to unwind downstream.
 *
 * As of this mapping, 8 of 9 purposes are "reasoning": ResearchOS's current
 * agents (Generation, Reflection, Verification, Ranking, Evolution,
 * CompletionAssessor, MetaReview, Initializer) all do synthesis/critique/
 * judging work, not high-volume scanning. `literatureSynthesis` is the one
 * purpose not yet called by any agent — LiteratureRetrievalAgent only makes
 * plain HTTP calls to PubMed/OpenAlex/Crossref today, no LLM involved — but
 * it's pre-wired to "flash" for whenever an extraction/summarization agent
 * is added. See DEEPSEEK_MIGRATION.md for the full rationale.
 */
export const PURPOSE_TIER: Record<ModelPurpose, ModelTier> = {
  supervisorPlanning: "reasoning",
  literatureSynthesis: "flash",
  hypothesisGeneration: "reasoning",
  hypothesisCritique: "reasoning",
  claimVerification: "reasoning",
  debateJudge: "reasoning",
  hypothesisEvolution: "reasoning",
  completionAssessment: "reasoning",
  finalReport: "reasoning",
};

/**
 * ModelRouter
 *
 * Maps a research-purpose to a provider+tier. The active vendor is selected
 * globally by `LLM_PROVIDER` (anthropic | deepseek, default anthropic for
 * backward compatibility); within that vendor, each purpose routes to its
 * flash or reasoning model per PURPOSE_TIER.
 */
const _cache = new Map<string, ModelProvider>();

function providerForTier(tier: ModelTier): ModelProvider {
  const llmProvider = env().LLM_PROVIDER;
  const key = `${llmProvider}:${tier}`;
  const cached = _cache.get(key);
  if (cached) return cached;

  const instance =
    llmProvider === "deepseek"
      ? new DeepSeekProvider(tier === "flash" ? env().DEEPSEEK_FLASH_MODEL : env().DEEPSEEK_MODEL)
      : new AnthropicProvider(tier === "flash" ? env().ANTHROPIC_FLASH_MODEL : env().ANTHROPIC_MODEL);
  _cache.set(key, instance);
  return instance;
}

export const ModelRouter = {
  for(purpose: ModelPurpose): ModelProvider {
    return providerForTier(PURPOSE_TIER[purpose]);
  },

  /** Returns the active providers (one entry per unique provider+tier config actually in use). */
  listProviders(): ModelProvider[] {
    return [providerForTier("flash"), providerForTier("reasoning")];
  },

  /** Reports configuration health to the settings UI without making a network call. */
  status(): {
    active: "anthropic" | "deepseek";
    anthropic: { configured: boolean; model: string; flashModel: string };
    deepseek: { configured: boolean; model: string; flashModel: string; baseUrl: string };
  } {
    return {
      active: env().LLM_PROVIDER,
      anthropic: {
        configured: hasAnthropicKey(),
        model: env().ANTHROPIC_MODEL,
        flashModel: env().ANTHROPIC_FLASH_MODEL,
      },
      deepseek: {
        configured: hasDeepseekKey(),
        model: env().DEEPSEEK_MODEL,
        flashModel: env().DEEPSEEK_FLASH_MODEL,
        baseUrl: env().DEEPSEEK_BASE_URL,
      },
    };
  },

  reset() {
    _cache.clear();
  },
};
