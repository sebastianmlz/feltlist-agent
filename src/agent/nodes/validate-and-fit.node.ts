import { Logger } from '@nestjs/common';
import { formatStructuredLog } from '@/common/structured-log';
import { type PipelineMetricsRecorder, type StageOutcome } from '@/common/pipeline-metrics';
import {
  extractCreditedArtists,
  hasKnownDuration,
  normalizeArtistKey,
  type ResolvedCatalogTrack,
} from '@/catalog';
import { DEFAULT_MAX_TRACKS, DEFAULT_MIN_TRACKS, type ParsedConstraints } from '../schemas';
import type { PlaylistGapReport, PlaylistGraphStateType } from '../state';
import {
  DURATION_FIT_GAP_REASONS,
  type FitFilterSummary,
  resolveEmptyPoolReason,
  selectTracksByDurationAndPopularity,
} from './duration-popularity-fit';

export const VALIDATE_AND_FIT_NODE_NAME = 'validate_and_fit';

export const GAP_REASONS = [
  'all_tracks_explicit',
  'all_tracks_excluded_artist',
  'all_tracks_unknown_duration',
  'all_tracks_filtered',
  'no_resolved_tracks',
  'insufficient_tracks',
  ...DURATION_FIT_GAP_REASONS,
] as const;

export type GapReason = (typeof GAP_REASONS)[number];

export interface FilterTracksResult {
  eligibleTracks: ResolvedCatalogTrack[];
  rejectedTracks: ResolvedCatalogTrack[];
  rejectedExplicitCount: number;
  rejectedExcludedArtistCount: number;
  rejectedUnknownDurationCount: number;
}

export type FilterRejectionSummary = FitFilterSummary;

export interface TrackSelectionResult {
  selectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

export type TrackSelectorFn = (
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary: FilterRejectionSummary,
) => TrackSelectionResult;

export interface ValidateAndFitNodeOptions {
  /** Sustituye la selección por duración y popularidad sobre las pistas elegibles. */
  metrics?: PipelineMetricsRecorder;
  now?: () => number;
  selectTracks?: TrackSelectorFn;
}

export interface ValidateAndFitResult {
  validatedTracks: ResolvedCatalogTrack[];
  rejectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

export type ValidateAndFitNodeFn = (
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
) => ValidateAndFitResult;

export function filterEligibleTracks(
  resolvedTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
): FilterTracksResult {
  const excluded = new Set(
    (constraints?.excludedArtists ?? []).map(normalizeArtistKey).filter(Boolean),
  );
  const disallowExplicit = constraints?.allowExplicit === false;
  const result: FilterTracksResult = {
    eligibleTracks: [],
    rejectedTracks: [],
    rejectedExplicitCount: 0,
    rejectedExcludedArtistCount: 0,
    rejectedUnknownDurationCount: 0,
  };

  for (const track of resolvedTracks) {
    const explicit = disallowExplicit && track.explicit === true;
    const excludedArtist =
      excluded.size > 0 &&
      extractCreditedArtists({ artist: track.artist, title: track.title }).some((name) =>
        excluded.has(name),
      );

    const unknownDuration = !hasKnownDuration(track);
    if (unknownDuration) result.rejectedUnknownDurationCount++;
    if (explicit) result.rejectedExplicitCount++;
    if (excludedArtist) result.rejectedExcludedArtistCount++;
    if (explicit || excludedArtist || unknownDuration) result.rejectedTracks.push(track);
    else result.eligibleTracks.push(track);
  }
  return result;
}

export function selectTracksByCount(
  tracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FilterRejectionSummary,
): TrackSelectionResult {
  const eligibleTracks = tracks.filter(hasKnownDuration);
  const count = constraints?.targetTrackCount ?? 0;
  const target = Number.isFinite(count) && count >= 1 ? Math.trunc(count) : undefined;
  const duration = constraints?.targetDurationSec ?? 0;
  const hasDuration = Number.isFinite(duration) && duration > 0;

  // El selector por cantidad conserva todas las pistas si solo se pide duración.
  const minimum = target ?? (hasDuration ? 1 : DEFAULT_MIN_TRACKS);
  const maximum = target ?? (hasDuration ? eligibleTracks.length : DEFAULT_MAX_TRACKS);
  const selectedTracks = eligibleTracks.slice(0, maximum);
  const missingTracks = Math.max(0, minimum - selectedTracks.length);
  const gapReport: PlaylistGapReport = {
    satisfied: missingTracks === 0,
    missingTracks,
    missingDurationSec: 0,
  };
  if (missingTracks > 0) {
    gapReport.reason = selectedTracks.length
      ? 'insufficient_tracks'
      : resolveEmptyPoolReason(filterSummary, tracks.length);
  }
  return { selectedTracks, gapReport };
}

export function validateAndFit(
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitResult {
  return evaluateTracks(state, options).result;
}

function evaluateTracks(
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
  options?: ValidateAndFitNodeOptions,
) {
  const { eligibleTracks, rejectedTracks, ...summary } = filterEligibleTracks(
    state.resolvedTracks,
    state.constraints,
  );
  const selectTracks = options?.selectTracks ?? selectTracksByDurationAndPopularity;
  const { selectedTracks, gapReport } = selectTracks(eligibleTracks, state.constraints, summary);
  return {
    result: { validatedTracks: selectedTracks, rejectedTracks, gapReport },
    rejectedUnknownDurationCount: summary.rejectedUnknownDurationCount,
  };
}

export function createValidateAndFitNode(
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitNodeFn {
  const { now = Date.now, metrics } = options ?? {};
  const logger = new Logger(VALIDATE_AND_FIT_NODE_NAME);
  return (state) => {
    const stageStartedAt = metrics ? now() : 0;
    let outcome: StageOutcome = 'error';
    try {
      const { result, rejectedUnknownDurationCount: count } = evaluateTracks(state, options);
      if (count > 0) {
        const dimensions = {
          stage: VALIDATE_AND_FIT_NODE_NAME,
          provider: 'deezer',
          count,
        } as const;
        metrics?.recordDegradation({ ...dimensions, reason: 'unknown_duration' });
        logger.warn(
          formatStructuredLog({
            ...dimensions,
            event: 'provider_degradation',
            code: 'UNKNOWN_DURATION',
          }),
        );
      }
      outcome = result.gapReport.satisfied ? 'success' : 'degraded';
      return result;
    } finally {
      metrics?.recordStage({
        stage: VALIDATE_AND_FIT_NODE_NAME,
        outcome,
        durationMs: now() - stageStartedAt,
      });
    }
  };
}
