import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { Logger } from '@nestjs/common';
import { buildTrackFallbackKey } from '@/catalog';
import { DomainException } from '@/common/errors';
import type { LlmProvider } from '../llm.types';
import {
  FILL_GAPS_DEFAULT_TEMPERATURE,
  FILL_GAPS_SCHEMA_NAME,
  buildFillGapsPrompt,
} from '../prompts/fill-gaps.prompt';
import {
  AgentSchemaError,
  MAX_LLM_RETRIES,
  fillGapsOutputSchema,
  parseFillGapsOutput,
  type FillGapsOutput,
  type ProposedTrack,
} from '../schemas';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';

export const FILL_GAPS_NODE_NAME = 'fill_gaps';
export const FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2_000;

export interface FillGapsNodeOptions {
  temperature?: number;
  timeoutMs?: number;
  now?: () => number;
  minRemainingBudgetMs?: number;
}

export type FillGapsNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

function getRecoverableErrorReason(error: unknown): string | null {
  if (error instanceof AgentSchemaError) return error.name;
  if (
    error instanceof DomainException &&
    (error.code === 'LLM_QUOTA_EXCEEDED' || error.code === 'LLM_UNAVAILABLE')
  ) {
    return error.code;
  }
  return null;
}

function proposalKey({ artist, title }: Pick<ProposedTrack, 'artist' | 'title'>): string {
  return (
    buildTrackFallbackKey(artist, title) ??
    `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`
  );
}

export function filterNewFillGapsProposals(
  candidates: readonly ProposedTrack[],
  state: Pick<
    PlaylistGraphStateType,
    'proposedTracks' | 'resolvedTracks' | 'rejectedTracks' | 'unresolvedProposals'
  >,
): ProposedTrack[] {
  const seen = new Set(state.proposedTracks.map(proposalKey));
  for (const track of state.resolvedTracks) seen.add(proposalKey(track));
  for (const track of state.rejectedTracks) seen.add(proposalKey(track));
  for (const { proposal } of state.unresolvedProposals) seen.add(proposalKey(proposal));

  return candidates.filter((candidate) => {
    const key = proposalKey(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function createFillGapsNode(
  llmProvider: LlmProvider,
  options: FillGapsNodeOptions = {},
): FillGapsNodeFn {
  const logger = new Logger(FILL_GAPS_NODE_NAME);
  const { temperature, timeoutMs } = options;
  const { now = Date.now, minRemainingBudgetMs = FILL_GAPS_MIN_REMAINING_BUDGET_MS } = options;
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? Math.min(2, Math.max(0, temperature))
      : FILL_GAPS_DEFAULT_TEMPERATURE;

  return async (state, config) => {
    const { gapReport, retryCount } = state;
    if (retryCount >= MAX_LLM_RETRIES || !gapReport || gapReport.satisfied) {
      return { pendingProposals: [] };
    }

    const signal = config?.signal;
    const deadlineAtMs: unknown = config?.configurable?.deadlineAtMs;
    if (
      state.validatedTracks.length > 0 &&
      typeof deadlineAtMs === 'number' &&
      Number.isFinite(deadlineAtMs) &&
      deadlineAtMs - now() < minRemainingBudgetMs
    ) {
      logger.warn('Skipping retry due to limited remaining time. Keeping first-pass tracks.');
      return { retryCount: retryCount + 1, pendingProposals: [] };
    }
    const prompt = buildFillGapsPrompt({ ...state, gapReport });
    const attempt = { retryCount: retryCount + 1, metrics: { llmCallsDelta: 1 } };
    let output: FillGapsOutput;
    try {
      output = await llmProvider.generateStructured<FillGapsOutput>({
        ...prompt,
        schema: fillGapsOutputSchema,
        schemaName: FILL_GAPS_SCHEMA_NAME,
        parse: parseFillGapsOutput,
        temperature: resolvedTemperature,
        ...(timeoutMs !== undefined && { timeoutMs }),
        ...(signal !== undefined && { signal }),
      });
    } catch (error) {
      const reason = getRecoverableErrorReason(error);
      if (signal?.aborted || state.validatedTracks.length === 0 || reason === null) {
        throw error;
      }
      logger.warn(`Retry failed (${reason}). Keeping tracks from the first pass.`);
      return { ...attempt, pendingProposals: [] };
    }

    const proposals = filterNewFillGapsProposals(output.proposedTracks, state);
    return { ...attempt, pendingProposals: proposals, proposedTracks: [...proposals] };
  };
}
