import { normalizeArtist, splitArtistMembers, type ResolvedCatalogTrack } from '@/catalog';
import { DEFAULT_MAX_TRACKS, DEFAULT_MIN_TRACKS, type ParsedConstraints } from '../schemas';
import type { PlaylistGapReport, PlaylistGraphStateType } from '../state';
import {
  DURATION_FIT_GAP_REASONS,
  selectTracksByDurationAndPopularity,
} from './duration-popularity-fit';

export const VALIDATE_AND_FIT_NODE_NAME = 'validate_and_fit';

export const GAP_REASONS = [
  'all_tracks_explicit',
  'all_tracks_excluded_artist',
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
}

export type FilterRejectionSummary = Pick<
  FilterTracksResult,
  'rejectedExplicitCount' | 'rejectedExcludedArtistCount'
>;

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

function artistKey(name: string): string {
  return normalizeArtist(name) || name.trim().toLowerCase();
}

function extractArtistCandidates(artist: string): string[] {
  const candidates = new Set([artistKey(artist), ...splitArtistMembers(artist)]);

  // El normalizador del catálogo elimina los créditos al identificar al artista principal.
  const credits =
    /(?:[([]\s*(?:feat(?:uring)?|ft|with)|\s+(?:feat(?:uring)?|ft))\.?\s+([^()[\]]+)/giu;
  for (const [, guests = ''] of artist.matchAll(credits)) {
    const members = guests.split(/[&+,]|\s(?:and|x)\s/iu);
    if (members.length > 1) candidates.add(artistKey(guests));
    for (const guest of members) candidates.add(artistKey(guest));
  }
  candidates.delete('');
  return [...candidates];
}

export function filterEligibleTracks(
  resolvedTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
): FilterTracksResult {
  const excluded = new Set((constraints?.excludedArtists ?? []).map(artistKey).filter(Boolean));
  const disallowExplicit = constraints?.allowExplicit === false;
  const result: FilterTracksResult = {
    eligibleTracks: [],
    rejectedTracks: [],
    rejectedExplicitCount: 0,
    rejectedExcludedArtistCount: 0,
  };

  for (const track of resolvedTracks) {
    const explicit = disallowExplicit && track.explicit === true;
    const excludedArtist =
      excluded.size > 0 && extractArtistCandidates(track.artist).some((name) => excluded.has(name));

    if (explicit) result.rejectedExplicitCount++;
    if (excludedArtist) result.rejectedExcludedArtistCount++;
    if (explicit || excludedArtist) result.rejectedTracks.push(track);
    else result.eligibleTracks.push(track);
  }
  return result;
}

function resolveGapReason(selectedCount: number, summary?: FilterRejectionSummary): GapReason {
  if (selectedCount > 0) return 'insufficient_tracks';
  const explicit = (summary?.rejectedExplicitCount ?? 0) > 0;
  const excluded = (summary?.rejectedExcludedArtistCount ?? 0) > 0;
  if (explicit && excluded) return 'all_tracks_filtered';
  if (explicit) return 'all_tracks_explicit';
  if (excluded) return 'all_tracks_excluded_artist';
  return 'no_resolved_tracks';
}

export function selectTracksByCount(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FilterRejectionSummary,
): TrackSelectionResult {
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
    gapReport.reason = resolveGapReason(selectedTracks.length, filterSummary);
  }
  return { selectedTracks, gapReport };
}

export function validateAndFit(
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitResult {
  const { eligibleTracks, rejectedTracks, ...summary } = filterEligibleTracks(
    state.resolvedTracks,
    state.constraints,
  );
  const selectTracks = options?.selectTracks ?? selectTracksByDurationAndPopularity;
  const { selectedTracks, gapReport } = selectTracks(eligibleTracks, state.constraints, summary);
  return { validatedTracks: selectedTracks, rejectedTracks, gapReport };
}

export function createValidateAndFitNode(
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitNodeFn {
  return (state) => validateAndFit(state, options);
}
