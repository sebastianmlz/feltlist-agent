import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import type { LlmProvider } from '../llm.types';
import {
  MAX_USER_PROMPT_LENGTH,
  PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  buildPlanAndProposePrompt,
  countUnicodeCodePoints,
} from '../prompts/plan-and-propose.prompt';
import {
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
  now?: () => number;
}

export type PlanAndProposeNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

export function createPlanAndProposeNode(
  llmProvider: LlmProvider,
  options: PlanAndProposeNodeOptions = {},
): PlanAndProposeNodeFn {
  const { temperature, timeoutMs, now } = options;
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? Math.min(2, Math.max(0, temperature))
      : PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE;

  return async (state, config) => {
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

    const output = await llmProvider.generateStructured<PlanAndProposeOutput>({
      ...buildPlanAndProposePrompt(prompt),
      schema: planAndProposeOutputSchema,
      schemaName: PLAN_AND_PROPOSE_SCHEMA_NAME,
      parse: parsePlanAndProposeOutput,
      temperature: resolvedTemperature,
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(config?.signal !== undefined && { signal: config.signal }),
    });

    const proposals = mergeProposedTracks([], output.proposedTracks);
    return {
      title: output.title,
      moodSummary: output.moodSummary,
      constraints: output.constraints,
      pendingProposals: proposals,
      proposedTracks: [...proposals],
      metrics: {
        llmCallsDelta: 1,
        ...(state.metrics.startedAtMs <= 0 && { startedAtMs: (now ?? Date.now)() }),
      },
    };
  };
}
