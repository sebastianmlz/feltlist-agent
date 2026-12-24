import type { ResolvedCatalogTrack } from '@/catalog';
import {
  DEFAULT_MIN_TRACKS,
  DEFAULT_MAX_TRACKS,
  DURATION_TOLERANCE_RATIO,
  type ParsedConstraints,
  type PopularityBalance,
} from '../schemas';
import type { PlaylistGapReport } from '../state';

export const DURATION_FIT_GAP_REASONS = [
  'insufficient_duration',
  'duration_exceeds_target',
] as const;

export type DurationFitGapReason = (typeof DURATION_FIT_GAP_REASONS)[number];

export interface DurationBounds {
  targetDurationSec: number;
  toleranceRatio: number;
  minDurationSec: number;
  maxDurationSec: number;
}

export interface DurationFitOptions {
  /** Relación de tolerancia alrededor de `targetDurationSec` (default: `DURATION_TOLERANCE_RATIO = 0.05`). */
  toleranceRatio?: number;
}

export interface FitFilterSummary {
  rejectedExplicitCount: number;
  rejectedExcludedArtistCount: number;
}

export interface DurationFitResult {
  selectedTracks: ResolvedCatalogTrack[];
  totalDurationSec: number;
  withinTolerance: boolean;
  missingDurationSec: number;
}

export interface DurationAndPopularitySelectionResult {
  selectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

function seconds(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function computeDurationBounds(
  targetDurationSec: number,
  toleranceRatio = DURATION_TOLERANCE_RATIO,
): DurationBounds {
  const target = seconds(targetDurationSec);
  const ratio =
    toleranceRatio >= 0 && toleranceRatio < 1 ? toleranceRatio : DURATION_TOLERANCE_RATIO;
  const delta = target * ratio;
  const minDurationSec = target ? Math.max(1, Math.ceil(target - delta - 1e-9)) : 0;
  return {
    targetDurationSec: target,
    toleranceRatio: ratio,
    minDurationSec,
    maxDurationSec: Math.max(minDurationSec, Math.floor(target + delta + 1e-9)),
  };
}

function rank({ popularityRank }: ResolvedCatalogTrack): number {
  return Number.isFinite(popularityRank) && popularityRank > 0 ? popularityRank : 0;
}

function equalRanks(tracks: readonly ResolvedCatalogTrack[]): boolean {
  const first = tracks[0];
  return !first || tracks.every((track) => rank(track) === rank(first));
}

export function orderTrackIndicesByPopularity(
  tracks: readonly ResolvedCatalogTrack[],
  popularityBalance: PopularityBalance,
): number[] {
  const sorted = tracks.map((track, index) => ({ index, value: rank(track) }));
  if (equalRanks(tracks)) return sorted.map((item) => item.index);
  const direction = popularityBalance === 'discovery' ? 1 : -1;
  sorted.sort((a, b) => direction * (a.value - b.value) || a.index - b.index);
  const indices = sorted.map((item) => item.index);
  if (popularityBalance !== 'balanced') return indices;
  const high = Math.ceil(indices.length / 3);
  const lowStart = high + Math.ceil((indices.length - high) / 2);
  const bands = [indices.slice(0, high), indices.slice(high, lowStart), indices.slice(lowStart)];
  const order: number[] = [];
  for (let i = 0; i < high; i++) {
    for (const band of bands) {
      const index = band[i];
      if (index !== undefined) order.push(index);
    }
  }
  return order;
}

interface Candidate {
  total: number;
  score: number;
  mask: bigint;
}

function inRange(total: number, bounds: DurationBounds): boolean {
  return total >= bounds.minDurationSec && total <= bounds.maxDurationSec;
}

function betterFit(a: Candidate, b: Candidate, bounds: DurationBounds): boolean {
  const valid = inRange(a.total, bounds);
  if (valid !== inRange(b.total, bounds)) return valid;
  // Comparamos promedios ponderados sin redondear las preferencias individuales.
  if (valid) {
    const preference = a.score * b.total - b.score * a.total;
    if (preference !== 0) return preference > 0;
  }
  const difference =
    Math.abs(a.total - bounds.targetDurationSec) - Math.abs(b.total - bounds.targetDurationSec);
  return difference < 0 || (difference === 0 && a.total < b.total);
}

function chooseSubset(
  tracks: readonly ResolvedCatalogTrack[],
  durations: number[],
  bounds: DurationBounds,
  balance: PopularityBalance,
  count?: number,
): ResolvedCatalogTrack[] {
  const weights = tracks.map(() => 1);
  if (!equalRanks(tracks)) {
    orderTrackIndicesByPopularity(tracks, balance).forEach((index, position) => {
      weights[index] = tracks.length - position;
    });
  }
  // Fuera del esquema, agrupamos segundos para limitar la memoria incluso con objetivos enormes.
  const step = Math.max(1, Math.ceil(bounds.maxDurationSec / 72000));
  const overflow = Math.ceil(bounds.maxDurationSec / step) + 1;
  const rows: (Candidate | undefined)[][] = [[{ total: 0, score: 0, mask: 0n }]];
  while (rows.length <= (count ?? 0)) rows.push([]);

  // DP 0/1. En orden inverso, incluir el índice actual gana los empates lexicográficos.
  // Sin cantidad fija basta una fila. Con cantidad fija, cada fila representa un tamaño.
  for (let i = tracks.length - 1; i >= 0; i--) {
    const duration = durations[i] ?? 0;
    const score = duration * (weights[i] ?? 1);
    const bit = 1n << BigInt(i);
    const minCount = count ? Math.max(1, count - i) : 0;
    for (let k = Math.min(count ?? 0, tracks.length - i); k >= minCount; k--) {
      const source = rows[count ? k - 1 : 0];
      const destination = rows[k];
      if (!source || !destination) continue;
      for (let s = source.length - 1; s >= 0; s--) {
        const prior = source[s];
        if (!prior || (!count && !duration && !prior.mask)) continue;
        const total = prior.total + duration;
        // Superado el límite solo importa el menor exceso por tamaño: nada puede restar tiempo.
        const bucket = total > bounds.maxDurationSec ? overflow : Math.ceil(total / step);
        const current = destination[bucket];
        const nextScore = prior.score + score;
        if (
          current &&
          (current.total < total || (current.total === total && current.score > nextScore))
        ) {
          continue;
        }
        destination[bucket] = { total, score: nextScore, mask: prior.mask | bit };
      }
    }
  }
  // La suma cero de la DP representa el conjunto vacío, que no se puede devolver.
  const zero = durations.indexOf(0);
  let best: Candidate | undefined =
    !count && zero >= 0 ? { total: 0, score: 0, mask: 1n << BigInt(zero) } : undefined;
  for (const candidate of rows[count ?? 0] ?? []) {
    if (candidate?.mask && (!best || betterFit(candidate, best, bounds))) best = candidate;
  }
  const mask = best?.mask ?? 0n;
  return tracks.filter((_, index) => (mask & (1n << BigInt(index))) !== 0n);
}

export function fitTracksToDurationAndPopularity(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  targetDurationSec: number,
  popularityBalance: PopularityBalance,
  options?: DurationFitOptions,
): DurationFitResult {
  const bounds = computeDurationBounds(targetDurationSec, options?.toleranceRatio);
  const target = bounds.targetDurationSec;
  if (!target || !eligibleTracks.length)
    return {
      selectedTracks: [],
      totalDurationSec: 0,
      withinTolerance: false,
      missingDurationSec: target,
    };
  const durations = eligibleTracks.map((track) => seconds(track.durationSec));
  const poolSum = durations.reduce((sum, duration) => sum + duration, 0);
  const selectedTracks =
    poolSum < bounds.minDurationSec
      ? [...eligibleTracks]
      : chooseSubset(eligibleTracks, durations, bounds, popularityBalance);
  const totalDurationSec = selectedTracks.reduce(
    (sum, track) => sum + seconds(track.durationSec),
    0,
  );
  const withinTolerance = inRange(totalDurationSec, bounds);
  return {
    selectedTracks,
    totalDurationSec,
    withinTolerance,
    missingDurationSec: withinTolerance ? 0 : Math.max(0, target - totalDurationSec),
  };
}

function resolveEmptyPoolReason(summary?: FitFilterSummary): string {
  const explicit = (summary?.rejectedExplicitCount ?? 0) > 0;
  const excluded = (summary?.rejectedExcludedArtistCount ?? 0) > 0;
  if (explicit && excluded) return 'all_tracks_filtered';
  if (explicit) return 'all_tracks_explicit';
  if (excluded) return 'all_tracks_excluded_artist';
  return 'no_resolved_tracks';
}

export function selectTracksByDurationAndPopularity(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FitFilterSummary,
  options?: DurationFitOptions,
): DurationAndPopularitySelectionResult {
  const rawCount = constraints?.targetTrackCount ?? 0;
  const count = Number.isFinite(rawCount) && rawCount >= 1 ? Math.trunc(rawCount) : undefined;
  const rawDuration = constraints?.targetDurationSec ?? 0;
  const duration =
    Number.isFinite(rawDuration) && rawDuration > 0 ? Math.max(1, Math.round(rawDuration)) : 0;
  const balance = constraints?.popularityBalance ?? 'balanced';
  const gapReport: PlaylistGapReport = { satisfied: true, missingTracks: 0, missingDurationSec: 0 };
  if (!count && duration) {
    const fit = fitTracksToDurationAndPopularity(eligibleTracks, duration, balance, options);
    if (!fit.withinTolerance) {
      gapReport.satisfied = false;
      gapReport.missingDurationSec = fit.missingDurationSec;
      gapReport.reason = !eligibleTracks.length
        ? resolveEmptyPoolReason(filterSummary)
        : fit.missingDurationSec
          ? 'insufficient_duration'
          : 'duration_exceeds_target';
    }
    return { selectedTracks: fit.selectedTracks, gapReport };
  }

  const minimum = count ?? DEFAULT_MIN_TRACKS;
  const maximum = count ?? DEFAULT_MAX_TRACKS;
  if (eligibleTracks.length <= maximum) {
    if (eligibleTracks.length < minimum) {
      gapReport.satisfied = false;
      gapReport.missingTracks = minimum - eligibleTracks.length;
      gapReport.reason = eligibleTracks.length
        ? 'insufficient_tracks'
        : resolveEmptyPoolReason(filterSummary);
    }
    return { selectedTracks: [...eligibleTracks], gapReport };
  }
  if (count && duration) {
    const bounds = computeDurationBounds(duration, options?.toleranceRatio);
    const selectedTracks = chooseSubset(
      eligibleTracks,
      eligibleTracks.map((track) => seconds(track.durationSec)),
      bounds,
      balance,
      count,
    );
    return { selectedTracks, gapReport };
  }
  const indices = new Set(orderTrackIndicesByPopularity(eligibleTracks, balance).slice(0, maximum));
  return { selectedTracks: eligibleTracks.filter((_, i) => indices.has(i)), gapReport };
}
