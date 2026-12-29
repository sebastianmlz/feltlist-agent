import { type PipelineMetricsRecorder, type StageOutcome } from '@/common/pipeline-metrics';
import { HttpStatus } from '@nestjs/common';
import {
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  normalizeIsrc,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { ParsedConstraints } from '../schemas';
import {
  FULFILLMENT_REASONS,
  type AssembledPlaylist,
  type FulfillmentReason,
  type PlaylistFulfillment,
  type PlaylistGapReport,
  type PlaylistGraphStateType,
} from '../state';
import { computeDurationBounds } from './duration-popularity-fit';

export const ASSEMBLE_RESPONSE_NODE_NAME = 'assemble_response';
export const MAX_COVER_COLLAGE_URLS = 4;

export interface AssembleResponseNodeOptions {
  metrics?: PipelineMetricsRecorder;
  now?: () => number;
}

export interface InsufficientTracksDetails {
  reason: string;
  resolvedCount: number;
  rejectedCount: number;
  unresolvedCount: number;
  retryCount: number;
}

export interface AssembleResponseResult {
  finalPlaylist: AssembledPlaylist;
}

export type AssembleResponseNodeFn = (state: PlaylistGraphStateType) => AssembleResponseResult;

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function extractCoverCollageUrls(
  tracks: readonly ResolvedCatalogTrack[],
  maxCount = MAX_COVER_COLLAGE_URLS,
): string[] {
  const limit = nonNegativeInteger(maxCount);
  if (!limit) return [];

  const urls = new Set<string>();
  for (const track of tracks) {
    const url = track.coverUrl?.trim();
    if (!url) continue;
    urls.add(url);
    if (urls.size === limit) break;
  }
  return [...urls];
}

export function resolveFinalAttribution(
  attribution: CatalogAttribution,
  tracks: readonly ResolvedCatalogTrack[],
): CatalogAttribution {
  const usedItunes = tracks.some(
    (track) => track.previewSource === 'itunes' || track.coverSource === 'itunes',
  );

  return {
    providers: usedItunes ? [...CATALOG_PROVIDERS] : ['deezer'],
    deezer: DEEZER_ATTRIBUTION,
    ...(usedItunes ? { itunes: attribution.itunes ?? ITUNES_ATTRIBUTION } : {}),
  };
}

export function computeLatencyMs(startedAtMs: number, nowMs: number): number {
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0 || !Number.isFinite(nowMs)) return 0;
  return Math.max(0, Math.round(nowMs - startedAtMs));
}

function isFulfillmentReason(value: string | undefined): value is FulfillmentReason {
  return value !== undefined && (FULFILLMENT_REASONS as readonly string[]).includes(value);
}

export function resolvePlaylistFulfillment(
  gapReport: PlaylistGapReport | null,
  constraints: ParsedConstraints | null,
  totalDurationSec: number,
): PlaylistFulfillment {
  const hasTrackCount =
    typeof constraints?.targetTrackCount === 'number' &&
    Number.isFinite(constraints.targetTrackCount) &&
    constraints.targetTrackCount >= 1;
  const targetDuration =
    typeof constraints?.targetDurationSec === 'number' &&
    Number.isFinite(constraints.targetDurationSec) &&
    constraints.targetDurationSec > 0
      ? Math.round(constraints.targetDurationSec)
      : 0;

  const bounds = targetDuration > 0 ? computeDurationBounds(targetDuration) : null;
  const durationDeltaSec = bounds !== null ? totalDurationSec - bounds.targetDurationSec : null;
  const durationWithinTolerance =
    bounds !== null
      ? totalDurationSec >= bounds.minDurationSec && totalDurationSec <= bounds.maxDurationSec
      : null;

  if (gapReport !== null && !gapReport.satisfied) {
    const missingTracks = nonNegativeInteger(gapReport.missingTracks);
    const reportedMissingDuration = nonNegativeInteger(gapReport.missingDurationSec);
    const missingDurationSec =
      reportedMissingDuration > 0
        ? reportedMissingDuration
        : bounds !== null && durationWithinTolerance === false
          ? Math.max(0, bounds.targetDurationSec - totalDurationSec)
          : 0;
    const reason: FulfillmentReason = isFulfillmentReason(gapReport.reason)
      ? gapReport.reason
      : missingTracks > 0
        ? 'insufficient_tracks'
        : missingDurationSec > 0
          ? 'insufficient_duration'
          : 'duration_exceeds_target';

    return {
      status: 'partial',
      reason,
      missingTracks,
      missingDurationSec,
      durationDeltaSec,
      durationWithinTolerance,
    };
  }

  if (hasTrackCount && bounds !== null && durationWithinTolerance === false) {
    return {
      status: 'partial',
      reason: 'duration_outside_tolerance',
      missingTracks: 0,
      missingDurationSec: Math.max(0, bounds.targetDurationSec - totalDurationSec),
      durationDeltaSec,
      durationWithinTolerance: false,
    };
  }

  return {
    status: 'complete',
    reason: null,
    missingTracks: 0,
    missingDurationSec: 0,
    durationDeltaSec,
    durationWithinTolerance,
  };
}

export function assembleResponse(
  state: PlaylistGraphStateType,
  options?: AssembleResponseNodeOptions,
): AssembleResponseResult {
  if (state.validatedTracks.length === 0) {
    const details: InsufficientTracksDetails = {
      reason: state.gapReport?.reason ?? 'no_resolved_tracks',
      resolvedCount: state.resolvedTracks.length,
      rejectedCount: state.rejectedTracks.length,
      unresolvedCount: state.unresolvedProposals.length,
      retryCount: state.retryCount,
    };
    throw new DomainException(
      'INSUFFICIENT_TRACKS',
      'Could not assemble a playlist with any valid tracks',
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }

  const attribution = resolveFinalAttribution(state.attribution, state.validatedTracks);
  const tracks = state.validatedTracks.map((track) => {
    const publicTrack: ResolvedCatalogTrack = {
      ...track,
      isrc: normalizeIsrc(track.isrc),
    };
    delete publicTrack.coverSource;
    return publicTrack;
  });
  const totalDurationSec = tracks.reduce(
    (sum, track) => sum + nonNegativeInteger(track.durationSec),
    0,
  );
  const now = options?.now ?? Date.now;
  return {
    finalPlaylist: {
      title: state.title.trim(),
      moodSummary: state.moodSummary.trim(),
      coverCollageUrls: extractCoverCollageUrls(tracks),
      totalDurationSec,
      trackCount: tracks.length,
      fulfillment: resolvePlaylistFulfillment(state.gapReport, state.constraints, totalDurationSec),
      constraintsApplied: structuredClone(state.constraints) ?? {
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: [],
      },
      attribution,
      metrics: {
        llmCalls: nonNegativeInteger(state.metrics.llmCalls),
        retryCount: nonNegativeInteger(state.retryCount),
        retryOutcome: state.retryOutcome,
        resolvedCount: Math.max(state.resolvedTracks.length, tracks.length),
        fallbackUsedCount: nonNegativeInteger(state.metrics.fallbackUsedCount),
        latencyMs: computeLatencyMs(state.metrics.startedAtMs, now()),
      },
      tracks,
    },
  };
}

export function createAssembleResponseNode(
  options?: AssembleResponseNodeOptions,
): AssembleResponseNodeFn {
  const { now = Date.now, metrics } = options ?? {};
  return (state) => {
    const stageStartedAt = metrics ? now() : 0;
    let outcome: StageOutcome = 'error';
    try {
      const result = assembleResponse(state, options);
      outcome = result.finalPlaylist.fulfillment.status === 'complete' ? 'success' : 'degraded';
      return result;
    } finally {
      metrics?.recordStage({
        stage: ASSEMBLE_RESPONSE_NODE_NAME,
        outcome,
        durationMs: now() - stageStartedAt,
      });
    }
  };
}
