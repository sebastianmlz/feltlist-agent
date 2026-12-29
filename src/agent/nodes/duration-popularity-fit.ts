import { hasKnownDuration, type ResolvedCatalogTrack } from '@/catalog';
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
  rejectedUnknownDurationCount?: number;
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

export const COMBINED_DP_WORK_BUDGET = 4_000_000;
const SINGLE_ROW_MAX_BUCKETS = 72_000;

function inRange(total: number, bounds: DurationBounds): boolean {
  return total >= bounds.minDurationSec && total <= bounds.maxDurationSec;
}

function computeDpStep(trackCount: number, maxDurationSec: number, count?: number): number {
  const singleRowStep = Math.max(1, Math.ceil(maxDurationSec / SINGLE_ROW_MAX_BUCKETS));
  if (!count) return singleRowStep;
  const exactWork = trackCount * count * (maxDurationSec + 1);
  const combinedStep =
    exactWork <= COMBINED_DP_WORK_BUDGET ? 1 : Math.ceil(exactWork / COMBINED_DP_WORK_BUDGET);
  return Math.max(singleRowStep, combinedStep);
}

function hasAnyBit(masks: Uint32Array, offset: number, wordCount: number): boolean {
  for (let w = 0; w < wordCount; w++) {
    if ((masks[offset + w] ?? 0) !== 0) return true;
  }
  return false;
}

function writeMaskWithBit(
  dest: Uint32Array,
  destOffset: number,
  src: Uint32Array,
  srcOffset: number,
  wordCount: number,
  extraWord: number,
  extraBit: number,
): void {
  for (let w = 0; w < wordCount; w++) {
    dest[destOffset + w] = src[srcOffset + w] ?? 0;
  }
  if (extraWord >= 0) {
    dest[destOffset + extraWord] = ((dest[destOffset + extraWord] ?? 0) | extraBit) >>> 0;
  }
}

function isMaskLexicographicallySmaller(
  masks: Uint32Array,
  candOffset: number,
  extraWord: number,
  extraBit: number,
  bestMask: Uint32Array,
  wordCount: number,
): boolean {
  for (let w = 0; w < wordCount; w++) {
    let candWord = masks[candOffset + w] ?? 0;
    if (w === extraWord) {
      candWord = (candWord | extraBit) >>> 0;
    }
    const bestWord = bestMask[w] ?? 0;
    if (candWord === bestWord) continue;
    const diff = (candWord ^ bestWord) >>> 0;
    const lowestDiffBit = (diff & -diff) >>> 0;
    return (candWord & lowestDiffBit) !== 0;
  }
  return false;
}

function isBetterCandidate(
  candTotal: number,
  candScore: number,
  masks: Uint32Array,
  candOffset: number,
  extraWord: number,
  extraBit: number,
  bestTotal: number,
  bestScore: number,
  bestMask: Uint32Array,
  wordCount: number,
  bounds: DurationBounds,
): boolean {
  const candValid = inRange(candTotal, bounds);
  const bestValid = inRange(bestTotal, bounds);
  if (candValid !== bestValid) return candValid;
  // Comparamos promedios ponderados sin redondear las preferencias individuales.
  if (candValid) {
    const preference = candScore * bestTotal - bestScore * candTotal;
    if (preference !== 0) return preference > 0;
  }
  const difference =
    Math.abs(candTotal - bounds.targetDurationSec) - Math.abs(bestTotal - bounds.targetDurationSec);
  if (difference !== 0) return difference < 0;
  if (candTotal !== bestTotal) return candTotal < bestTotal;
  if (!candValid && candScore !== bestScore) return candScore > bestScore;
  return isMaskLexicographicallySmaller(
    masks,
    candOffset,
    extraWord,
    extraBit,
    bestMask,
    wordCount,
  );
}

interface BestCandidate {
  hasBest: boolean;
  total: number;
  score: number;
  mask: Uint32Array;
}

function tryUpdateBest(
  best: BestCandidate,
  candTotal: number,
  candScore: number,
  masks: Uint32Array,
  candOffset: number,
  extraWord: number,
  extraBit: number,
  wordCount: number,
  bounds: DurationBounds,
): void {
  if (
    best.hasBest &&
    !isBetterCandidate(
      candTotal,
      candScore,
      masks,
      candOffset,
      extraWord,
      extraBit,
      best.total,
      best.score,
      best.mask,
      wordCount,
      bounds,
    )
  ) {
    return;
  }
  best.hasBest = true;
  best.total = candTotal;
  best.score = candScore;
  writeMaskWithBit(best.mask, 0, masks, candOffset, wordCount, extraWord, extraBit);
}

function selectExtremeCombinedSubset(
  tracks: readonly ResolvedCatalogTrack[],
  durations: readonly number[],
  weights: readonly number[],
  bounds: DurationBounds,
  count: number,
): ResolvedCatalogTrack[] | undefined {
  const sortByDuration = (direction: 1 | -1): number[] =>
    tracks
      .map((_, index) => index)
      .sort(
        (a, b) =>
          direction * ((durations[a] ?? 0) - (durations[b] ?? 0)) ||
          ((durations[a] ?? 0) > 0 ? (weights[b] ?? 1) - (weights[a] ?? 1) : 0) ||
          a - b,
      );

  const sumFirst = (ordered: readonly number[]): number => {
    let total = 0;
    for (let i = 0; i < count; i++) {
      total += durations[ordered[i] ?? 0] ?? 0;
    }
    return total;
  };

  const ascending = sortByDuration(1);
  if (sumFirst(ascending) > bounds.maxDurationSec) {
    const selected = new Set(ascending.slice(0, count));
    return tracks.filter((_, index) => selected.has(index));
  }

  const descending = sortByDuration(-1);
  if (sumFirst(descending) < bounds.minDurationSec) {
    const selected = new Set(descending.slice(0, count));
    return tracks.filter((_, index) => selected.has(index));
  }

  return undefined;
}

function chooseSubset(
  tracks: readonly ResolvedCatalogTrack[],
  durations: number[],
  bounds: DurationBounds,
  balance: PopularityBalance,
  count?: number,
): ResolvedCatalogTrack[] {
  const trackCount = tracks.length;
  const weights = tracks.map(() => 1);
  if (!equalRanks(tracks)) {
    orderTrackIndicesByPopularity(tracks, balance).forEach((index, position) => {
      weights[index] = trackCount - position;
    });
  }

  if (count !== undefined) {
    const extreme = selectExtremeCombinedSubset(tracks, durations, weights, bounds, count);
    if (extreme) return extreme;
  }

  // Acotamos granularidad en modo combinado 2D para proteger el presupuesto de event loop.
  const step = computeDpStep(trackCount, bounds.maxDurationSec, count);
  const maxBucket = Math.ceil(bounds.maxDurationSec / step);
  const overflow = maxBucket + 1;
  const stride = overflow + 1;
  const rowCount = count ?? 1;
  const wordCount = Math.ceil(trackCount / 32);

  const totals = new Int32Array(rowCount * stride).fill(-1);
  const scores = new Float64Array(rowCount * stride);
  const masks = new Uint32Array(rowCount * stride * wordCount);

  totals[0] = 0;
  const rowMin = new Int32Array(rowCount).fill(maxBucket + 1);
  const rowMax = new Int32Array(rowCount).fill(-1);
  rowMin[0] = 0;
  rowMax[0] = 0;

  const best: BestCandidate = {
    hasBest: false,
    total: 0,
    score: 0,
    mask: new Uint32Array(wordCount),
  };

  // DP 0/1 en buffers planos. En orden inverso, incluir el índice actual gana empates lexicográficos.
  for (let i = trackCount - 1; i >= 0; i--) {
    const duration = durations[i] ?? 0;
    if (!count && duration === 0) continue;
    const trackScore = duration * (weights[i] ?? 1);
    const wordIndex = i >>> 5;
    const bitMask = (1 << (i & 31)) >>> 0;

    const minCount = count ? Math.max(1, count - i) : 0;
    const maxCount = Math.min(count ?? 0, trackCount - i);

    for (let k = maxCount; k >= minCount; k--) {
      const srcRow = count ? k - 1 : 0;
      const srcBase = srcRow * stride;
      const srcOverflowCell = srcBase + overflow;
      const minS = rowMin[srcRow] ?? maxBucket + 1;
      const maxS = rowMax[srcRow] ?? -1;
      const hasOverflow = (totals[srcOverflowCell] ?? -1) >= 0;
      if (maxS < minS && !hasOverflow) continue;

      if (count !== undefined && k === count) {
        if (hasOverflow) {
          tryUpdateBest(
            best,
            (totals[srcOverflowCell] ?? 0) + duration,
            (scores[srcOverflowCell] ?? 0) + trackScore,
            masks,
            srcOverflowCell * wordCount,
            wordIndex,
            bitMask,
            wordCount,
            bounds,
          );
        }
        for (let s = maxS; s >= minS; s--) {
          const srcCell = srcBase + s;
          const priorTotal = totals[srcCell] ?? -1;
          if (priorTotal < 0) continue;
          tryUpdateBest(
            best,
            priorTotal + duration,
            (scores[srcCell] ?? 0) + trackScore,
            masks,
            srcCell * wordCount,
            wordIndex,
            bitMask,
            wordCount,
            bounds,
          );
        }
        continue;
      }

      const destBase = k * stride;
      let destMin = rowMin[k] ?? maxBucket + 1;
      let destMax = rowMax[k] ?? -1;

      if (hasOverflow) {
        const total = (totals[srcOverflowCell] ?? 0) + duration;
        const nextScore = (scores[srcOverflowCell] ?? 0) + trackScore;
        const destCell = destBase + overflow;
        const curTotal = totals[destCell] ?? -1;
        if (
          curTotal < 0 ||
          total < curTotal ||
          (total === curTotal && nextScore >= (scores[destCell] ?? 0))
        ) {
          totals[destCell] = total;
          scores[destCell] = nextScore;
          writeMaskWithBit(
            masks,
            destCell * wordCount,
            masks,
            srcOverflowCell * wordCount,
            wordCount,
            wordIndex,
            bitMask,
          );
        }
      }

      for (let s = maxS; s >= minS; s--) {
        const srcCell = srcBase + s;
        const priorTotal = totals[srcCell] ?? -1;
        if (priorTotal < 0) continue;
        const total = priorTotal + duration;
        const nextScore = (scores[srcCell] ?? 0) + trackScore;
        // Superado el límite solo importa el menor exceso por tamaño: nada puede restar tiempo.
        const bucket = total > bounds.maxDurationSec ? overflow : Math.ceil(total / step);
        const destCell = destBase + bucket;
        const curTotal = totals[destCell] ?? -1;
        if (
          curTotal >= 0 &&
          (curTotal < total || (curTotal === total && (scores[destCell] ?? 0) > nextScore))
        ) {
          continue;
        }
        totals[destCell] = total;
        scores[destCell] = nextScore;
        writeMaskWithBit(
          masks,
          destCell * wordCount,
          masks,
          srcCell * wordCount,
          wordCount,
          wordIndex,
          bitMask,
        );
        if (bucket <= maxBucket) {
          if (bucket < destMin) destMin = bucket;
          if (bucket > destMax) destMax = bucket;
        }
      }

      rowMin[k] = destMin;
      rowMax[k] = destMax;
    }
  }

  if (!count) {
    const minS = rowMin[0] ?? maxBucket + 1;
    const maxS = rowMax[0] ?? -1;
    const considerCell = (cell: number): void => {
      const total = totals[cell] ?? -1;
      if (total < 0) return;
      const maskOffset = cell * wordCount;
      if (!hasAnyBit(masks, maskOffset, wordCount)) return;
      tryUpdateBest(best, total, scores[cell] ?? 0, masks, maskOffset, -1, 0, wordCount, bounds);
    };
    for (let s = minS; s <= maxS; s++) {
      considerCell(s);
    }
    considerCell(overflow);
  }

  if (!best.hasBest) return [];
  return tracks.filter((_, index) => {
    const word = best.mask[index >>> 5] ?? 0;
    return (word & ((1 << (index & 31)) >>> 0)) !== 0;
  });
}

export function fitTracksToDurationAndPopularity(
  tracks: readonly ResolvedCatalogTrack[],
  targetDurationSec: number,
  popularityBalance: PopularityBalance,
  options?: DurationFitOptions,
): DurationFitResult {
  return fitVerifiedTracks(
    tracks.filter(hasKnownDuration),
    targetDurationSec,
    popularityBalance,
    options,
  );
}

function fitVerifiedTracks(
  eligibleTracks: ResolvedCatalogTrack[],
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
      ? eligibleTracks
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

export function resolveEmptyPoolReason(summary?: FitFilterSummary, rejectedInSelector = 0) {
  const explicit = (summary?.rejectedExplicitCount ?? 0) > 0;
  const excluded = (summary?.rejectedExcludedArtistCount ?? 0) > 0;
  const unknown = rejectedInSelector > 0 || (summary?.rejectedUnknownDurationCount ?? 0) > 0;
  if ([explicit, excluded, unknown].filter(Boolean).length > 1) return 'all_tracks_filtered';
  if (unknown) return 'all_tracks_unknown_duration';
  if (explicit) return 'all_tracks_explicit';
  if (excluded) return 'all_tracks_excluded_artist';
  return 'no_resolved_tracks';
}

export function selectTracksByDurationAndPopularity(
  tracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FitFilterSummary,
  options?: DurationFitOptions,
): DurationAndPopularitySelectionResult {
  const eligibleTracks = tracks.filter(hasKnownDuration);
  const rawCount = constraints?.targetTrackCount ?? 0;
  const count = Number.isFinite(rawCount) && rawCount >= 1 ? Math.trunc(rawCount) : undefined;
  const rawDuration = constraints?.targetDurationSec ?? 0;
  const duration =
    Number.isFinite(rawDuration) && rawDuration > 0 ? Math.max(1, Math.round(rawDuration)) : 0;
  const balance = constraints?.popularityBalance ?? 'balanced';
  const gapReport: PlaylistGapReport = { satisfied: true, missingTracks: 0, missingDurationSec: 0 };
  if (!count && duration) {
    const fit = fitVerifiedTracks(eligibleTracks, duration, balance, options);
    if (!fit.withinTolerance) {
      gapReport.satisfied = false;
      gapReport.missingDurationSec = fit.missingDurationSec;
      gapReport.reason = !eligibleTracks.length
        ? resolveEmptyPoolReason(filterSummary, tracks.length)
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
        : resolveEmptyPoolReason(filterSummary, tracks.length);
    }
    return { selectedTracks: eligibleTracks, gapReport };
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
