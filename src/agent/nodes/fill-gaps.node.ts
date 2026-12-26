import {
  type PipelineMetricsRecorder,
  type StageOutcome,
  recordProviderResult,
} from '@/common/pipeline-metrics';
import { geminiFailureReason } from './plan-and-propose.node';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus, Logger } from '@nestjs/common';
import { buildTrackFallbackKey } from '@/catalog';
import { DomainException } from '@/common/errors';
import { formatStructuredLog } from '@/common/structured-log';
import type { GeminiBudgetConsumer } from '../gemini-budget.service';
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
import { computeRetryDeadline, resolveFiniteDeadline, runWithRetryBudget } from './retry-budget';

export const FILL_GAPS_NODE_NAME = 'fill_gaps';
export const FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2_000;

export interface FillGapsNodeOptions {
  temperature?: number;
  timeoutMs?: number;
  metrics?: PipelineMetricsRecorder;
  geminiBudget?: GeminiBudgetConsumer;
  now?: () => number;
  minRemainingBudgetMs?: number;
  retryReserveMs?: number;
}

export type FillGapsNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

function getRecoverableErrorReason(error: unknown): string | null {
  if (error instanceof AgentSchemaError) return 'INVALID_OUTPUT';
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
  const { temperature, timeoutMs, metrics, geminiBudget } = options;
  const { now = Date.now, minRemainingBudgetMs = FILL_GAPS_MIN_REMAINING_BUDGET_MS } = options;
  const logDegradation = (code: string, durationMs?: number): void => {
    logger.warn(
      formatStructuredLog({
        event: 'stage_degradation',
        stage: FILL_GAPS_NODE_NAME,
        provider: 'gemini',
        code,
        ...(durationMs !== undefined ? { durationMs } : {}),
      }),
    );
  };
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? Math.min(2, Math.max(0, temperature))
      : FILL_GAPS_DEFAULT_TEMPERATURE;

  return async (state, config) => {
    const stageStartedAt = metrics ? now() : 0;
    let outcome: StageOutcome = 'error';
    try {
      const { gapReport, retryCount, retryOutcome } = state;
      if (
        retryCount >= MAX_LLM_RETRIES ||
        retryOutcome !== 'not_needed' ||
        !gapReport ||
        gapReport.satisfied
      ) {
        outcome = 'skipped';
        return { pendingProposals: [] };
      }

      const signal = config?.signal;
      const deadlineAtMs = resolveFiniteDeadline(config?.configurable?.deadlineAtMs);
      let retryRemainingMs: number | undefined;
      if (state.validatedTracks.length > 0 && deadlineAtMs !== undefined) {
        const currentMs = now();
        retryRemainingMs = computeRetryDeadline(deadlineAtMs, options.retryReserveMs) - currentMs;
        if (deadlineAtMs - currentMs < minRemainingBudgetMs || retryRemainingMs <= 0) {
          signal?.throwIfAborted();
          outcome = 'skipped';
          metrics?.recordDegradation({
            stage: FILL_GAPS_NODE_NAME,
            provider: 'gemini',
            reason: 'budget_exhausted',
          });
          logDegradation('SKIPPED_BUDGET');
          return { retryOutcome: 'skipped_budget', pendingProposals: [] };
        }
      }

      if (geminiBudget) {
        signal?.throwIfAborted();
        const budgetResult = geminiBudget.tryConsume();
        if (!budgetResult.allowed) {
          metrics?.recordDegradation({
            stage: FILL_GAPS_NODE_NAME,
            provider: 'gemini',
            reason: 'quota',
          });
          if (state.validatedTracks.length > 0) {
            logDegradation('SKIPPED_QUOTA_BUDGET');
            outcome = 'skipped';
            return { retryOutcome: 'skipped_budget', pendingProposals: [] };
          }
          throw new DomainException(
            'LLM_QUOTA_EXCEEDED',
            'Shared Gemini call budget exceeded',
            HttpStatus.TOO_MANY_REQUESTS,
            undefined,
            budgetResult.retryAfterSec,
          );
        }
      }

      const prompt = buildFillGapsPrompt({ ...state, gapReport });
      const attempt = { retryCount: retryCount + 1, metrics: { llmCallsDelta: 1 } };
      let output: FillGapsOutput;
      const startedAt = now();
      try {
        const request = {
          ...prompt,
          schema: fillGapsOutputSchema,
          schemaName: FILL_GAPS_SCHEMA_NAME,
          parse: parseFillGapsOutput,
          temperature: resolvedTemperature,
          ...(timeoutMs !== undefined && { timeoutMs }),
          ...(signal !== undefined && { signal }),
        };
        if (retryRemainingMs === undefined) {
          output = await llmProvider.generateStructured<FillGapsOutput>(request);
        } else {
          const retryTimeoutMs = Math.min(timeoutMs ?? retryRemainingMs, retryRemainingMs);
          const result = await runWithRetryBudget(
            (retrySignal) =>
              llmProvider.generateStructured<FillGapsOutput>({
                ...request,
                timeoutMs: retryTimeoutMs,
                signal: retrySignal,
              }),
            retryRemainingMs,
            signal,
          );
          if (result.timedOut) {
            outcome = 'degraded';
            const durationMs = now() - startedAt;
            recordProviderResult(metrics, {
              stage: FILL_GAPS_NODE_NAME,
              provider: 'gemini',
              outcome: 'error',
              reason: 'timeout',
              durationMs,
            });
            logDegradation('TIMEOUT', durationMs);
            return { ...attempt, retryOutcome: 'failed', pendingProposals: [] };
          }
          output = result.value;
        }
      } catch (error) {
        const durationMs = now() - startedAt;
        recordProviderResult(metrics, {
          stage: FILL_GAPS_NODE_NAME,
          provider: 'gemini',
          outcome: 'error',
          reason: geminiFailureReason(error),
          durationMs,
        });
        const reason = getRecoverableErrorReason(error);
        if (signal?.aborted || state.validatedTracks.length === 0 || reason === null) {
          throw error;
        }
        outcome = 'degraded';
        logDegradation(reason, durationMs);
        return { ...attempt, retryOutcome: 'failed', pendingProposals: [] };
      }

      if (metrics)
        recordProviderResult(metrics, {
          stage: FILL_GAPS_NODE_NAME,
          provider: 'gemini',
          outcome: 'success',
          durationMs: now() - startedAt,
        });
      const proposals = filterNewFillGapsProposals(output.proposedTracks, state);
      outcome = 'success';
      return {
        ...attempt,
        retryOutcome: 'succeeded',
        pendingProposals: proposals,
        proposedTracks: [...proposals],
      };
    } finally {
      metrics?.recordStage({
        stage: FILL_GAPS_NODE_NAME,
        outcome,
        durationMs: now() - stageStartedAt,
      });
    }
  };
}
