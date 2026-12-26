import {
  type PipelineMetricsRecorder,
  type StageOutcome,
  recordProviderResult,
  type DegradationReason,
} from '@/common/pipeline-metrics';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import type { GeminiBudgetConsumer } from '../gemini-budget.service';
import type { LlmProvider } from '../llm.types';
import {
  MAX_USER_PROMPT_LENGTH,
  PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  buildPlanAndProposePrompt,
  countUnicodeCodePoints,
} from '../prompts/plan-and-propose.prompt';
import {
  AgentSchemaError,
  parsePlanAndProposeOutput,
  planAndProposeOutputSchema,
  type PlanAndProposeOutput,
} from '../schemas';
import {
  mergeProposedTracks,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from '../state';

export const PLAN_AND_PROPOSE_NODE_NAME = 'plan_and_propose';

export interface PlanAndProposeNodeOptions {
  temperature?: number;
  timeoutMs?: number;
  metrics?: PipelineMetricsRecorder;
  geminiBudget?: GeminiBudgetConsumer;
  now?: () => number;
}

export type PlanAndProposeNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

export function geminiFailureReason(error: unknown): DegradationReason {
  if (error instanceof AgentSchemaError) return 'invalid_output';
  if (error instanceof DomainException) {
    if (error.code === 'LLM_QUOTA_EXCEEDED') return 'quota';
    if (error.code === 'REQUEST_TIMEOUT' || error.getStatus() === 504) return 'timeout';
  }
  return error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'unavailable';
}

export function createPlanAndProposeNode(
  llmProvider: LlmProvider,
  options: PlanAndProposeNodeOptions = {},
): PlanAndProposeNodeFn {
  const { temperature, timeoutMs, now = Date.now, metrics, geminiBudget } = options;
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? Math.min(2, Math.max(0, temperature))
      : PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE;

  return async (state, config) => {
    const stageStartedAt = metrics ? now() : 0;
    let outcome: StageOutcome = 'error';
    try {
      const prompt = state.prompt.trim();
      if (!prompt) {
        throw new DomainException(
          'VALIDATION_ERROR',
          'Prompt must not be empty',
          HttpStatus.BAD_REQUEST,
        );
      }
      if (countUnicodeCodePoints(prompt) > MAX_USER_PROMPT_LENGTH) {
        throw new DomainException(
          'VALIDATION_ERROR',
          `Prompt must not exceed ${MAX_USER_PROMPT_LENGTH} characters`,
          HttpStatus.BAD_REQUEST,
        );
      }

      config?.signal?.throwIfAborted();

      const budgetResult = geminiBudget?.tryConsume();
      if (budgetResult && !budgetResult.allowed) {
        metrics?.recordDegradation({
          stage: PLAN_AND_PROPOSE_NODE_NAME,
          provider: 'gemini',
          reason: 'quota',
        });
        throw new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'Shared Gemini call budget exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
          undefined,
          budgetResult.retryAfterSec,
        );
      }

      let output: PlanAndProposeOutput;
      const startedAt = metrics ? now() : 0;
      try {
        output = await llmProvider.generateStructured<PlanAndProposeOutput>({
          ...buildPlanAndProposePrompt(prompt),
          schema: planAndProposeOutputSchema,
          schemaName: PLAN_AND_PROPOSE_SCHEMA_NAME,
          parse: parsePlanAndProposeOutput,
          temperature: resolvedTemperature,
          ...(timeoutMs !== undefined && { timeoutMs }),
          ...(config?.signal !== undefined && { signal: config.signal }),
        });
      } catch (error) {
        if (metrics)
          recordProviderResult(metrics, {
            stage: PLAN_AND_PROPOSE_NODE_NAME,
            provider: 'gemini',
            outcome: 'error',
            reason: geminiFailureReason(error),
            durationMs: now() - startedAt,
          });
        throw error;
      }
      if (metrics)
        recordProviderResult(metrics, {
          stage: PLAN_AND_PROPOSE_NODE_NAME,
          provider: 'gemini',
          outcome: 'success',
          durationMs: now() - startedAt,
        });
      const proposals = mergeProposedTracks([], output.proposedTracks);
      outcome = 'success';
      return {
        title: output.title,
        moodSummary: output.moodSummary,
        constraints: output.constraints,
        pendingProposals: proposals,
        proposedTracks: [...proposals],
        metrics: {
          llmCallsDelta: 1,
          ...(state.metrics.startedAtMs <= 0 && { startedAtMs: now() }),
        },
      };
    } finally {
      metrics?.recordStage({
        stage: PLAN_AND_PROPOSE_NODE_NAME,
        outcome,
        durationMs: now() - stageStartedAt,
      });
    }
  };
}
