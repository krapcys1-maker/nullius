/**
 * ModelProvider — provider-agnostic interface every model implementation must satisfy.
 *
 * The harness, scientist agents, and ModelRouter only depend on this interface,
 * so adding a new provider (OpenAI, Vertex, local, etc.) is purely additive.
 */

export interface ModelCallContext {
  runId?: string;
  sessionId?: string | null;
  taskId?: string | null;
  agentName: string;
}

export interface GenerateTextOptions {
  systemPrompt?: string;
  userPrompt: string;
  maxTokens?: number;
  temperature?: number;
  stopSequences?: string[];
  /** Cancel the in-flight model call. Hooked into AbortController in the harness. */
  signal?: AbortSignal;
}

export interface GenerateJSONOptions extends GenerateTextOptions {
  /** A JSON-mode hint. The provider should bias toward returning a single JSON object. */
  jsonOnly?: boolean;
}

export interface GenerateTextResult {
  text: string;
  promptTokens?: number;
  completionTokens?: number;
  latencyMs: number;
  model: string;
  provider: string;
  stopReason?: string;
}

export interface HealthCheckResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  generateText(opts: GenerateTextOptions, ctx?: ModelCallContext): Promise<GenerateTextResult>;
  generateJSON(opts: GenerateJSONOptions, ctx?: ModelCallContext): Promise<GenerateTextResult>;
  streamText?(
    opts: GenerateTextOptions,
    onChunk: (delta: string) => void,
    ctx?: ModelCallContext,
  ): Promise<GenerateTextResult>;
  healthCheck(): Promise<HealthCheckResult>;
  /**
   * Required, not optional.
   *
   * As an optional member, every call site had to reach it through
   * `provider.estimateCostUsd?.(p, c)`, and the natural completion of that
   * expression is `?? 0` — which prices an unpriceable call at nothing. A
   * provider added later that simply forgot to implement this would then log
   * ModelCall rows with `estimatedCostUsd: 0` rather than NULL, and 0 is a
   * cost the budget gate accepts as fact: getModelCostUsd() charges NULL rows
   * an unknown-cost floor precisely because zero is the one answer guaranteed
   * to be wrong, and a literal 0 slips past that floor. Making it required
   * means tsc refuses the provider instead.
   */
  estimateCostUsd(promptTokens: number, completionTokens: number): number;
}

export type ModelPurpose =
  | "supervisorPlanning"
  | "literatureSynthesis"
  | "hypothesisGeneration"
  | "hypothesisCritique"
  | "claimVerification"
  | "debateJudge"
  | "hypothesisEvolution"
  | "completionAssessment"
  | "finalReport";
