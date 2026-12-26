import { HttpStatus } from '@nestjs/common';
import {
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { AssembledPlaylist, PlaylistGraphStateType } from '../state';

export const ASSEMBLE_RESPONSE_NODE_NAME = 'assemble_response';
export const MAX_COVER_COLLAGE_URLS = 4;

export interface AssembleResponseNodeOptions {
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
  // iTunes puede haber aportado solo la portada.
  const usedItunes =
    attribution.providers.includes('itunes') ||
    attribution.itunes !== undefined ||
    tracks.some((track) => track.previewSource === 'itunes');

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

  const tracks = state.validatedTracks.map((track) => ({ ...track }));
  const now = options?.now ?? Date.now;
  return {
    finalPlaylist: {
      title: state.title.trim(),
      moodSummary: state.moodSummary.trim(),
      coverCollageUrls: extractCoverCollageUrls(tracks),
      totalDurationSec: tracks.reduce(
        (sum, track) => sum + nonNegativeInteger(track.durationSec),
        0,
      ),
      trackCount: tracks.length,
      constraintsApplied: structuredClone(state.constraints) ?? {
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: [],
      },
      attribution: resolveFinalAttribution(state.attribution, tracks),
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
  return (state) => assembleResponse(state, options);
}
