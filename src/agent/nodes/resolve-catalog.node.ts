import { type PipelineMetricsRecorder, type StageOutcome } from '@/common/pipeline-metrics';
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { buildTrackFallbackKey } from '@/catalog';
import type {
  CatalogResolutionResult,
  CatalogResolveOptions,
  CatalogTrackProposal,
  UnresolvedCatalogReason,
} from '@/catalog';
import { Logger } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import { formatStructuredLog } from '@/common/structured-log';
import { mergeProposedTracks } from '../state';
import type { ProposedTrack } from '../schemas';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';
import { computeRetryDeadline, resolveFiniteDeadline, runWithRetryBudget } from './retry-budget';

export const RESOLVE_CATALOG_NODE_NAME = 'resolve_catalog';

export const PERMANENT_UNRESOLVED_REASONS = [
  'invalid_proposal',
  'not_found',
  'no_match',
  'unknown_duration',
] as const satisfies readonly UnresolvedCatalogReason[];

export interface CatalogResolver {
  resolveBatch(
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ): Promise<CatalogResolutionResult>;
}

export interface ResolveCatalogNodeOptions {
  /** Opciones base opcionales reenviadas a CatalogService.resolveBatch; `allowExplicit` siempre se deriva de `state.constraints`. */
  resolveOptions?: Omit<CatalogResolveOptions, 'allowExplicit'>;
  metrics?: PipelineMetricsRecorder;
  now?: () => number;
  retryReserveMs?: number;
}

export type ResolveCatalogNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

export function selectProposalsToResolve(
  state: Pick<
    PlaylistGraphStateType,
    'pendingProposals' | 'resolvedTracks' | 'unresolvedProposals' | 'constraints'
  >,
): ProposedTrack[] {
  const pending = mergeProposedTracks([], state.pendingProposals);
  if (pending.length === 0) return [];

  const resolvedKeys = new Set<string>();
  for (const track of state.resolvedTracks) {
    if (state.constraints?.allowExplicit === false && track.explicit) continue;
    resolvedKeys.add(proposalKey(track));
  }

  const permanentlyUnresolvedKeys = new Set<string>();
  for (const { proposal, reason } of state.unresolvedProposals) {
    if (PERMANENT_UNRESOLVED_REASONS.some((value) => value === reason)) {
      permanentlyUnresolvedKeys.add(proposalKey(proposal));
    }
  }

  return pending.filter((proposal) => {
    const key = proposalKey(proposal);
    return !resolvedKeys.has(key) && !permanentlyUnresolvedKeys.has(key);
  });
}

function proposalKey({ artist, title }: CatalogTrackProposal): string {
  return (
    buildTrackFallbackKey(artist, title) ??
    `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`
  );
}

export function createResolveCatalogNode(
  catalogResolver: CatalogResolver,
  options?: ResolveCatalogNodeOptions,
): ResolveCatalogNodeFn {
  const logger = new Logger(RESOLVE_CATALOG_NODE_NAME);
  const { now = Date.now, metrics } = options ?? {};
  const logDegradation = (code: string, durationMs: number): void => {
    logger.warn(
      formatStructuredLog({
        event: 'stage_degradation',
        stage: RESOLVE_CATALOG_NODE_NAME,
        provider: 'deezer',
        code,
        durationMs,
      }),
    );
  };

  return async (state, config) => {
    const stageStartedAt = metrics ? now() : 0;
    let outcome: StageOutcome = 'error';
    try {
      const proposals = selectProposalsToResolve(state);
      if (proposals.length === 0) {
        outcome = 'skipped';
        return { pendingProposals: [] };
      }

      const deadlineAtMs = resolveFiniteDeadline(config?.configurable?.deadlineAtMs);
      const batchOptions: CatalogResolveOptions = {
        ...options?.resolveOptions,
        ...(config?.signal && { signal: config.signal }),
        ...(deadlineAtMs !== undefined && { deadlineAtMs }),
        ...(state.constraints !== null && { allowExplicit: state.constraints.allowExplicit }),
      };

      let result: CatalogResolutionResult;
      const startedAt = now();
      try {
        if (
          state.retryCount > 0 &&
          state.validatedTracks.length > 0 &&
          deadlineAtMs !== undefined
        ) {
          const retryDeadlineAtMs = computeRetryDeadline(deadlineAtMs, options?.retryReserveMs);
          const retry = await runWithRetryBudget(
            (signal) =>
              catalogResolver.resolveBatch(proposals, {
                ...batchOptions,
                signal,
                deadlineAtMs: retryDeadlineAtMs,
              }),
            retryDeadlineAtMs - now(),
            batchOptions.signal,
          );
          if (retry.timedOut) {
            outcome = 'degraded';
            metrics?.recordDegradation({
              stage: RESOLVE_CATALOG_NODE_NAME,
              provider: 'deezer',
              reason: 'budget_exhausted',
            });
            logDegradation('RETRY_BUDGET_EXHAUSTED', now() - startedAt);
            return { pendingProposals: [] };
          }
          result = retry.value;
        } else {
          result = await catalogResolver.resolveBatch(proposals, batchOptions);
        }
      } catch (error) {
        if (
          batchOptions.signal?.aborted ||
          state.resolvedTracks.length === 0 ||
          !(error instanceof DomainException) ||
          error.code !== 'CATALOG_UNAVAILABLE'
        ) {
          throw error;
        }

        outcome = 'degraded';
        metrics?.recordDegradation({
          stage: RESOLVE_CATALOG_NODE_NAME,
          provider: 'deezer',
          reason: 'unavailable',
        });
        logDegradation('CATALOG_UNAVAILABLE', now() - startedAt);
        return {
          pendingProposals: [],
          unresolvedProposals: proposals.map((proposal) => ({
            proposal,
            reason:
              proposal.artist.trim() && proposal.title.trim() ? 'deezer_error' : 'invalid_proposal',
          })),
        };
      }

      let reasons: Map<string, string> | undefined;
      const resolvedTracks = result.tracks.map((track) => {
        if (track.reason?.trim()) return track;
        reasons ??= new Map(proposals.map((proposal) => [proposalKey(proposal), proposal.reason]));
        const reason = reasons.get(proposalKey(track));
        return reason?.trim() ? { ...track, reason } : track;
      });

      outcome = 'success';
      return {
        pendingProposals: [],
        resolvedTracks,
        unresolvedProposals: result.unresolved,
        attribution: result.attribution,
        metrics: { fallbackUsedDelta: result.stats.fallbackUsedCount },
      };
    } finally {
      metrics?.recordStage({
        stage: RESOLVE_CATALOG_NODE_NAME,
        outcome,
        durationMs: now() - stageStartedAt,
      });
    }
  };
}
