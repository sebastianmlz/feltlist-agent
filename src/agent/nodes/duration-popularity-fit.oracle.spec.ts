import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedCatalogTrack } from '@/catalog';
import {
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  type ParsedConstraints,
  type PopularityBalance,
} from '../schemas';
import type { PlaylistGapReport } from '../state';
import {
  COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS,
  DEFAULT_BENCH_SEED,
  createSeededTrackPool,
  runFitBenchmark,
} from './duration-popularity-fit.bench';
import {
  computeDurationBounds,
  fitTracksToDurationAndPopularity,
  orderTrackIndicesByPopularity,
  selectTracksByDurationAndPopularity,
  type DurationBounds,
  type DurationFitOptions,
} from './duration-popularity-fit';

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomIntInclusive(nextRandom: () => number, min: number, max: number): number {
  return min + Math.floor(nextRandom() * (max - min + 1));
}

function sanitizeDuration(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function sanitizeRank(track: ResolvedCatalogTrack): number {
  return Number.isFinite(track.popularityRank) && track.popularityRank > 0
    ? track.popularityRank
    : 0;
}

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['focus', 'indie'],
    ...overrides,
  };
}

function createTrack(
  index: number,
  overrides: Partial<ResolvedCatalogTrack> = {},
): ResolvedCatalogTrack {
  const number = index + 1;
  return {
    isrc: `ZZORC26${String(number).padStart(5, '0')}`,
    deezerTrackId: `${900_000 + number}`,
    title: `Oracle Track ${number}`,
    artist: `Oracle Artist ${(index % 17) + 1}`,
    album: `Oracle Album ${(index % 9) + 1}`,
    durationSec: 210,
    explicit: false,
    popularityRank: 500_000,
    coverUrl: `https://cdn.example.invalid/oracle/cover-${number}.jpg`,
    previewUrl: `https://cdn.example.invalid/oracle/preview-${number}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${900_000 + number}`,
    ...overrides,
  };
}

function createPoolFromSpecs(
  specs: ReadonlyArray<{ durationSec: number; popularityRank?: number }>,
): ResolvedCatalogTrack[] {
  return specs.map((spec, index) =>
    createTrack(index, {
      durationSec: spec.durationSec,
      popularityRank: spec.popularityRank ?? 500_000,
    }),
  );
}

function sumDuration(tracks: readonly ResolvedCatalogTrack[]): number {
  return tracks.reduce((total, track) => total + sanitizeDuration(track.durationSec), 0);
}

function assertPreservesOriginalOrder(
  pool: readonly ResolvedCatalogTrack[],
  selected: readonly ResolvedCatalogTrack[],
): void {
  const indices = selected.map((track) => pool.indexOf(track));
  expect(indices.every((index) => index >= 0)).toBe(true);
  for (let i = 1; i < indices.length; i++) {
    const prev = indices[i - 1] ?? -1;
    const curr = indices[i] ?? -1;
    expect(curr).toBeGreaterThan(prev);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    deepFreeze(record[key]);
  }
  return Object.freeze(value);
}

function popcount(mask: number): number {
  let count = 0;
  let value = mask;
  while (value !== 0) {
    value &= value - 1;
    count++;
  }
  return count;
}

interface OracleCandidate {
  readonly total: number;
  readonly score: number;
  readonly mask: number;
}

function isInRange(total: number, bounds: DurationBounds): boolean {
  return total >= bounds.minDurationSec && total <= bounds.maxDurationSec;
}

function isOracleCandidateBetter(
  candidate: OracleCandidate,
  best: OracleCandidate,
  bounds: DurationBounds,
): boolean {
  const candidateInRange = isInRange(candidate.total, bounds);
  const bestInRange = isInRange(best.total, bounds);
  if (candidateInRange !== bestInRange) return candidateInRange;

  if (candidateInRange) {
    const preference = candidate.score * best.total - best.score * candidate.total;
    if (preference !== 0) return preference > 0;
  }

  const candidateDistance = Math.abs(candidate.total - bounds.targetDurationSec);
  const bestDistance = Math.abs(best.total - bounds.targetDurationSec);
  if (candidateDistance !== bestDistance) return candidateDistance < bestDistance;

  if (candidate.total !== best.total) return candidate.total < best.total;

  if (!candidateInRange && candidate.score !== best.score) {
    return candidate.score > best.score;
  }

  const diff = candidate.mask ^ best.mask;
  if (diff === 0) return false;
  const lowestDiffBit = diff & -diff;
  return (candidate.mask & lowestDiffBit) !== 0;
}

function solveExhaustiveOracle(
  tracks: readonly ResolvedCatalogTrack[],
  bounds: DurationBounds,
  balance: PopularityBalance,
  count?: number,
): ResolvedCatalogTrack[] {
  const n = tracks.length;
  if (n === 0 || n > 20) {
    throw new Error(`Oracle supports 1..20 tracks, received ${n}`);
  }

  const durations = tracks.map((track) => sanitizeDuration(track.durationSec));
  const firstTrack = tracks[0];
  const allRanksEqual =
    !firstTrack || tracks.every((track) => sanitizeRank(track) === sanitizeRank(firstTrack));

  const weights = tracks.map(() => 1);
  if (!allRanksEqual) {
    orderTrackIndicesByPopularity(tracks, balance).forEach((index, position) => {
      weights[index] = n - position;
    });
  }

  const totalMasks = 1 << n;
  let best: OracleCandidate | undefined;

  for (let mask = 1; mask < totalMasks; mask++) {
    if (count !== undefined && popcount(mask) !== count) continue;

    let total = 0;
    let score = 0;
    let containsZeroDuration = false;

    for (let i = 0; i < n; i++) {
      if ((mask & (1 << i)) === 0) continue;
      const duration = durations[i] ?? 0;
      if (duration === 0) {
        containsZeroDuration = true;
        break;
      }
      total += duration;
      score += duration * (weights[i] ?? 1);
    }

    if (containsZeroDuration) continue;

    const candidate: OracleCandidate = { total, score, mask };
    if (!best || isOracleCandidateBetter(candidate, best, bounds)) {
      best = candidate;
    }
  }

  const bestMask = best?.mask ?? 0;
  return tracks.filter((_, index) => (bestMask & (1 << index)) !== 0);
}

function runDurationOnlyOracle(
  pool: readonly ResolvedCatalogTrack[],
  targetDurationSec: number,
  balance: PopularityBalance,
  options?: DurationFitOptions,
): { selectedTracks: ResolvedCatalogTrack[]; gapReport: PlaylistGapReport } {
  const eligiblePool = pool.filter((track) => sanitizeDuration(track.durationSec) > 0);
  const bounds = computeDurationBounds(targetDurationSec, options?.toleranceRatio);
  const poolSum = sumDuration(eligiblePool);
  const selectedTracks =
    eligiblePool.length === 0
      ? []
      : poolSum < bounds.minDurationSec
        ? [...eligiblePool]
        : solveExhaustiveOracle(eligiblePool, bounds, balance);
  const totalDurationSec = sumDuration(selectedTracks);
  const withinTolerance = isInRange(totalDurationSec, bounds);
  const missingDurationSec = withinTolerance
    ? 0
    : Math.max(0, bounds.targetDurationSec - totalDurationSec);

  const gapReport: PlaylistGapReport = {
    satisfied: withinTolerance,
    missingTracks: 0,
    missingDurationSec,
  };
  if (!withinTolerance) {
    gapReport.reason =
      eligiblePool.length === 0
        ? pool.length > 0
          ? 'all_tracks_unknown_duration'
          : 'no_resolved_tracks'
        : missingDurationSec > 0
          ? 'insufficient_duration'
          : 'duration_exceeds_target';
  }

  return { selectedTracks, gapReport };
}

function runCombinedOracle(
  pool: readonly ResolvedCatalogTrack[],
  targetTrackCount: number,
  targetDurationSec: number,
  balance: PopularityBalance,
  options?: DurationFitOptions,
): { selectedTracks: ResolvedCatalogTrack[]; gapReport: PlaylistGapReport } {
  const eligiblePool = pool.filter((track) => sanitizeDuration(track.durationSec) > 0);
  if (eligiblePool.length <= targetTrackCount) {
    const gapReport: PlaylistGapReport = {
      satisfied: eligiblePool.length === targetTrackCount,
      missingTracks: Math.max(0, targetTrackCount - eligiblePool.length),
      missingDurationSec: 0,
    };
    if (!gapReport.satisfied) {
      gapReport.reason =
        eligiblePool.length === 0
          ? pool.length > 0
            ? 'all_tracks_unknown_duration'
            : 'no_resolved_tracks'
          : 'insufficient_tracks';
    }
    return { selectedTracks: [...eligiblePool], gapReport };
  }

  const bounds = computeDurationBounds(targetDurationSec, options?.toleranceRatio);
  const selectedTracks = solveExhaustiveOracle(eligiblePool, bounds, balance, targetTrackCount);
  return {
    selectedTracks,
    gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
  };
}

describe('duration-popularity-fit exhaustive oracle & max-scale budget', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('CA-3: exhaustive oracle equivalence on small pools (n = 4..14)', () => {
    it('CA-3: matches exhaustive oracle in duration-only mode across n=4..14, all popularityBalance values, narrow/wide ranges, deficit, and overshoot', () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in oracle unit tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const balances: readonly PopularityBalance[] = ['hits', 'balanced', 'discovery'];
      const nextRandom = createMulberry32(202604051);

      for (let n = 4; n <= 14; n++) {
        for (let variant = 0; variant < 3; variant++) {
          const balance = balances[(n + variant) % balances.length] ?? 'balanced';
          const minDur = variant === 0 ? 180 : 90;
          const maxDur = variant === 0 ? 240 : 420;
          const pool = Array.from({ length: n }, (_, index) =>
            createTrack(index, {
              durationSec: randomIntInclusive(nextRandom, minDur, maxDur),
              popularityRank: randomIntInclusive(nextRandom, 10_000, 990_000),
            }),
          );

          const poolTotal = sumDuration(pool);
          const targets = [
            Math.max(180, Math.round(poolTotal * 0.5)), // alcanzable dentro de ±5%
            poolTotal + 600, // déficit (insufficient_duration)
            Math.max(60, Math.min(...pool.map((track) => track.durationSec)) - 50), // overshoot
          ];

          for (const targetDurationSec of targets) {
            const expected = runDurationOnlyOracle(pool, targetDurationSec, balance);

            const fit = fitTracksToDurationAndPopularity(pool, targetDurationSec, balance);
            expect(fit.selectedTracks).toEqual(expected.selectedTracks);
            expect(fit.totalDurationSec).toBe(sumDuration(expected.selectedTracks));
            expect(fit.withinTolerance).toBe(expected.gapReport.satisfied);
            expect(fit.missingDurationSec).toBe(expected.gapReport.missingDurationSec);

            const selected = selectTracksByDurationAndPopularity(
              pool,
              createConstraints({ targetDurationSec, popularityBalance: balance }),
            );
            expect(selected.selectedTracks).toEqual(expected.selectedTracks);
            expect(selected.gapReport).toEqual(expected.gapReport);
            assertPreservesOriginalOrder(pool, selected.selectedTracks);
          }
        }
      }

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('CA-3: matches exhaustive oracle in combined mode across n=5..14, all popularityBalance values, reachable ±5%, deficit, and overshoot', () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in oracle unit tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const balances: readonly PopularityBalance[] = ['hits', 'balanced', 'discovery'];
      const nextRandom = createMulberry32(202604052);

      for (let n = 5; n <= 14; n++) {
        for (let variant = 0; variant < 3; variant++) {
          const balance = balances[(n + variant) % balances.length] ?? 'balanced';
          const count = Math.min(n - 1, Math.max(2, Math.floor((n * (variant + 1)) / 4)));
          const pool = Array.from({ length: n }, (_, index) =>
            createTrack(index, {
              durationSec: randomIntInclusive(nextRandom, 120, 420),
              popularityRank: randomIntInclusive(nextRandom, 10_000, 990_000),
            }),
          );

          const sortedDurations = pool.map((track) => track.durationSec).sort((a, b) => a - b);
          const minCountSum = sortedDurations.slice(0, count).reduce((a, b) => a + b, 0);
          const maxCountSum = sortedDurations.slice(n - count).reduce((a, b) => a + b, 0);
          const midTarget = Math.round((minCountSum + maxCountSum) / 2);

          const targets = [
            midTarget, // alcanzable en ±5%
            maxCountSum + 900, // déficit en modo combinado
            Math.max(60, minCountSum - 400), // overshoot en modo combinado
          ];

          for (const targetDurationSec of targets) {
            const expected = runCombinedOracle(pool, count, targetDurationSec, balance);
            const actual = selectTracksByDurationAndPopularity(
              pool,
              createConstraints({
                targetTrackCount: count,
                targetDurationSec,
                popularityBalance: balance,
              }),
            );

            expect(actual.selectedTracks).toEqual(expected.selectedTracks);
            expect(actual.gapReport).toEqual(expected.gapReport);
            expect(actual.selectedTracks).toHaveLength(count);
            assertPreservesOriginalOrder(pool, actual.selectedTracks);
          }
        }
      }

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('CA-3: matches exhaustive oracle on popularityRank ties, exact ±5% borders, symmetric distance ties, lexicographical ties, and zero-duration tracks', () => {
      // 1. Empates totales de popularityRank + empates lexicográficos en modo solo duración y combinado
      const equalRankPool = createPoolFromSpecs([
        { durationSec: 180, popularityRank: 500_000 },
        { durationSec: 220, popularityRank: 500_000 },
        { durationSec: 200, popularityRank: 500_000 },
        { durationSec: 200, popularityRank: 500_000 },
        { durationSec: 180, popularityRank: 500_000 },
        { durationSec: 220, popularityRank: 500_000 },
        { durationSec: 200, popularityRank: 500_000 },
        { durationSec: 200, popularityRank: 500_000 },
      ]);
      for (const balance of ['hits', 'balanced', 'discovery'] as const) {
        for (const target of [400, 600, 800]) {
          const expectedDuration = runDurationOnlyOracle(equalRankPool, target, balance);
          const actualDuration = selectTracksByDurationAndPopularity(
            equalRankPool,
            createConstraints({ targetDurationSec: target, popularityBalance: balance }),
          );
          expect(actualDuration).toEqual(expectedDuration);

          const expectedCombined = runCombinedOracle(equalRankPool, 3, target, balance);
          const actualCombined = selectTracksByDurationAndPopularity(
            equalRankPool,
            createConstraints({
              targetTrackCount: 3,
              targetDurationSec: target,
              popularityBalance: balance,
            }),
          );
          expect(actualCombined).toEqual(expectedCombined);
        }
      }

      // 2. Empates parciales de popularityRank
      const partialRankTiePool = createPoolFromSpecs([
        { durationSec: 200, popularityRank: 800_000 },
        { durationSec: 200, popularityRank: 800_000 },
        { durationSec: 200, popularityRank: 400_000 },
        { durationSec: 200, popularityRank: 400_000 },
        { durationSec: 200, popularityRank: 100_000 },
        { durationSec: 200, popularityRank: 100_000 },
      ]);
      for (const balance of ['hits', 'balanced', 'discovery'] as const) {
        const expected = runCombinedOracle(partialRankTiePool, 3, 600, balance);
        const actual = selectTracksByDurationAndPopularity(
          partialRankTiePool,
          createConstraints({
            targetTrackCount: 3,
            targetDurationSec: 600,
            popularityBalance: balance,
          }),
        );
        expect(actual).toEqual(expected);
      }

      // 3. Bordes exactos ±5% (target 1000 -> [950, 1050])
      const borderPool = createPoolFromSpecs([
        { durationSec: 475, popularityRank: 900_000 },
        { durationSec: 475, popularityRank: 850_000 },
        { durationSec: 525, popularityRank: 950_000 },
        { durationSec: 525, popularityRank: 920_000 },
        { durationSec: 474, popularityRank: 990_000 },
        { durationSec: 526, popularityRank: 980_000 },
      ]);
      for (const balance of ['hits', 'balanced', 'discovery'] as const) {
        const expectedDuration = runDurationOnlyOracle(borderPool, 1000, balance);
        const actualDuration = selectTracksByDurationAndPopularity(
          borderPool,
          createConstraints({ targetDurationSec: 1000, popularityBalance: balance }),
        );
        expect(actualDuration).toEqual(expectedDuration);

        const expectedCombined = runCombinedOracle(borderPool, 2, 1000, balance);
        const actualCombined = selectTracksByDurationAndPopularity(
          borderPool,
          createConstraints({
            targetTrackCount: 2,
            targetDurationSec: 1000,
            popularityBalance: balance,
          }),
        );
        expect(actualCombined).toEqual(expectedCombined);
      }

      // 4. Empate simétrico de distancia (fuera de ±5%: 500 vs 700 frente a target 600 -> prefiere 500)
      const symmetricTiePool = createPoolFromSpecs([
        { durationSec: 250, popularityRank: 700_000 },
        { durationSec: 250, popularityRank: 650_000 },
        { durationSec: 350, popularityRank: 900_000 },
        { durationSec: 350, popularityRank: 850_000 },
      ]);
      const expectedSymCombined = runCombinedOracle(symmetricTiePool, 2, 600, 'hits');
      const actualSymCombined = selectTracksByDurationAndPopularity(
        symmetricTiePool,
        createConstraints({
          targetTrackCount: 2,
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      );
      expect(actualSymCombined).toEqual(expectedSymCombined);

      // 5. Pistas con durationSec === 0 excluidas en modo solo duración y combinado (CA-3)
      const zeroDurationPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 950_000 },
        { durationSec: 0, popularityRank: 900_000 },
        { durationSec: 300, popularityRank: 400_000 },
        { durationSec: 300, popularityRank: 350_000 },
        { durationSec: 300, popularityRank: 300_000 },
      ]);
      const expectedZeroDurationOnly = runDurationOnlyOracle(zeroDurationPool, 600, 'hits');
      const actualZeroDurationOnly = selectTracksByDurationAndPopularity(
        zeroDurationPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'hits' }),
      );
      expect(actualZeroDurationOnly).toEqual(expectedZeroDurationOnly);
      expect(actualZeroDurationOnly.selectedTracks.every((track) => track.durationSec > 0)).toBe(
        true,
      );

      const expectedZeroCombined = runCombinedOracle(zeroDurationPool, 3, 600, 'hits');
      const actualZeroCombined = selectTracksByDurationAndPopularity(
        zeroDurationPool,
        createConstraints({
          targetTrackCount: 3,
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      );
      expect(actualZeroCombined).toEqual(expectedZeroCombined);
      expect(actualZeroCombined.selectedTracks).toHaveLength(3);
      expect(actualZeroCombined.selectedTracks.every((track) => track.durationSec > 0)).toBe(true);
    });
  });

  describe('CA-2 & CA-4: maximum scale cases (150 tracks, 50 target tracks, 14_400 s)', () => {
    it('CA-2: completes worst-case combined fit (150 varied tracks, 50 target tracks, 14_400s) within COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS', async () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in max-scale unit tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const pool = createSeededTrackPool(150, {
        seed: DEFAULT_BENCH_SEED,
        minDurationSec: 120,
        maxDurationSec: 420,
      });
      const constraints = createConstraints({
        targetTrackCount: MAX_TARGET_TRACK_COUNT,
        targetDurationSec: MAX_TARGET_DURATION_SEC,
        popularityBalance: 'hits',
      });

      const startMs = performance.now();
      const result = selectTracksByDurationAndPopularity(pool, constraints);
      const elapsedMs = performance.now() - startMs;

      expect(result.selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
      expect(elapsedMs).toBeLessThanOrEqual(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS);

      const report = await runFitBenchmark({
        seed: DEFAULT_BENCH_SEED,
        warmup: 0,
        iterations: 1,
        budgetMs: COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS,
        scenarioId: 'max_combined_varied_hits',
      });

      const scenarioResult = report.scenarios[0];
      expect(scenarioResult).toBeDefined();
      expect(scenarioResult?.p95Ms).toBeLessThanOrEqual(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS);
      expect(scenarioResult?.concurrentTimerDelayMaxMs).toBeLessThanOrEqual(
        COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS,
      );
      expect(report.allWithinBudget).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    }, 30_000);

    it('CA-4: returns exactly 50 tracks in original order within [13_680, 15_120]s, synchronously, deterministically, and without mutating frozen inputs', () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in max-scale unit tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const frozenPool = deepFreeze(
        createSeededTrackPool(150, {
          seed: DEFAULT_BENCH_SEED,
          minDurationSec: 120,
          maxDurationSec: 420,
        }),
      );
      const bounds = computeDurationBounds(MAX_TARGET_DURATION_SEC);
      expect(bounds.minDurationSec).toBe(13_680);
      expect(bounds.maxDurationSec).toBe(15_120);

      for (const balance of ['balanced', 'hits', 'discovery'] as const) {
        const frozenConstraints = deepFreeze(
          createConstraints({
            targetTrackCount: MAX_TARGET_TRACK_COUNT,
            targetDurationSec: MAX_TARGET_DURATION_SEC,
            popularityBalance: balance,
          }),
        );

        const first = selectTracksByDurationAndPopularity(frozenPool, frozenConstraints);
        const second = selectTracksByDurationAndPopularity(frozenPool, frozenConstraints);

        expect(first).not.toBeInstanceOf(Promise);
        expect(first.selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
        assertPreservesOriginalOrder(frozenPool, first.selectedTracks);

        const total = sumDuration(first.selectedTracks);
        expect(total).toBeGreaterThanOrEqual(13_680);
        expect(total).toBeLessThanOrEqual(15_120);
        expect(first.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        expect('reason' in first.gapReport).toBe(false);

        // Determinismo y copias frescas
        expect(second).toEqual(first);
        expect(second.selectedTracks).not.toBe(first.selectedTracks);
        expect(first.selectedTracks).not.toBe(frozenPool);
      }

      expect(fetchMock).not.toHaveBeenCalled();
    }, 30_000);

    it('CA-4: handles maximum combined deficit and overshoot (150 tracks, 50 target tracks, 14_400s) returning exact 50 tracks in original order', () => {
      // Déficit total: incluso las 50 pistas más largas suman < 13_680 s
      const deficitPool = createSeededTrackPool(150, {
        seed: DEFAULT_BENCH_SEED + 10,
        minDurationSec: 100,
        maxDurationSec: 220,
      });
      const deficitResult = selectTracksByDurationAndPopularity(
        deficitPool,
        createConstraints({
          targetTrackCount: MAX_TARGET_TRACK_COUNT,
          targetDurationSec: MAX_TARGET_DURATION_SEC,
          popularityBalance: 'balanced',
        }),
      );
      expect(deficitResult.selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
      assertPreservesOriginalOrder(deficitPool, deficitResult.selectedTracks);
      expect(deficitResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      const maxPossibleDeficitSum = deficitPool
        .map((track) => track.durationSec)
        .sort((a, b) => b - a)
        .slice(0, MAX_TARGET_TRACK_COUNT)
        .reduce((a, b) => a + b, 0);
      // Incluso con escalado determinista de step (~29s), el resultado permanece muy cercano al máximo posible
      expect(sumDuration(deficitResult.selectedTracks)).toBeGreaterThanOrEqual(
        maxPossibleDeficitSum - 60,
      );

      // Overshoot total: incluso las 50 pistas más cortas suman > 15_120 s
      const overshootPool = createSeededTrackPool(150, {
        seed: DEFAULT_BENCH_SEED + 20,
        minDurationSec: 340,
        maxDurationSec: 460,
      });
      const overshootResult = selectTracksByDurationAndPopularity(
        overshootPool,
        createConstraints({
          targetTrackCount: MAX_TARGET_TRACK_COUNT,
          targetDurationSec: MAX_TARGET_DURATION_SEC,
          popularityBalance: 'balanced',
        }),
      );
      expect(overshootResult.selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
      assertPreservesOriginalOrder(overshootPool, overshootResult.selectedTracks);
      expect(overshootResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      const minPossibleOvershootSum = overshootPool
        .map((track) => track.durationSec)
        .sort((a, b) => a - b)
        .slice(0, MAX_TARGET_TRACK_COUNT)
        .reduce((a, b) => a + b, 0);
      expect(sumDuration(overshootResult.selectedTracks)).toBeLessThanOrEqual(
        minPossibleOvershootSum + 60,
      );
    }, 30_000);

    it('CA-4: reconstructs multi-word bitmask boundary indices (31, 63, 95, 127, 149) accurately in 150-track pools', () => {
      const boundaryIndices = [31, 63, 95, 127, 149] as const;
      const boundarySet = new Set<number>(boundaryIndices);

      // Caso A (solo duración): solo los 5 índices límite suman 1_000 s dentro de [950, 1050]
      const durationOnlyPool = Array.from({ length: 150 }, (_, index) =>
        createTrack(index, {
          durationSec: boundarySet.has(index) ? 200 : 400,
          popularityRank: boundarySet.has(index) ? 990_000 : 10_000,
        }),
      );
      const durationOnlyResult = selectTracksByDurationAndPopularity(
        durationOnlyPool,
        createConstraints({ targetDurationSec: 1_000, popularityBalance: 'hits' }),
      );
      expect(durationOnlyResult.selectedTracks).toEqual(
        boundaryIndices.map((index) => durationOnlyPool[index]),
      );
      expect(durationOnlyResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      // Caso B (combinado máximo 150 -> 50 pistas / 14_400 s): 45 índices (0..44, incluye 31) + [63, 95, 127, 148, 149]
      // 50 * 274 = 13_700 (único subconjunto de 50 pistas dentro de [13_680, 15_120]; reemplazar 1 pista cae a 13_546 < 13_680)
      const target50Set = new Set<number>([
        ...Array.from({ length: 45 }, (_, index) => index),
        63,
        95,
        127,
        148,
        149,
      ]);
      expect(target50Set.size).toBe(MAX_TARGET_TRACK_COUNT);

      const combinedBoundaryPool = Array.from({ length: 150 }, (_, index) =>
        createTrack(index, {
          durationSec: target50Set.has(index) ? 274 : 120,
          popularityRank: target50Set.has(index) ? 980_000 : 10_000,
        }),
      );
      const combinedBoundaryResult = selectTracksByDurationAndPopularity(
        combinedBoundaryPool,
        createConstraints({
          targetTrackCount: MAX_TARGET_TRACK_COUNT,
          targetDurationSec: MAX_TARGET_DURATION_SEC,
          popularityBalance: 'hits',
        }),
      );

      expect(combinedBoundaryResult.selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
      assertPreservesOriginalOrder(combinedBoundaryPool, combinedBoundaryResult.selectedTracks);
      expect(sumDuration(combinedBoundaryResult.selectedTracks)).toBe(13_700);
      for (const index of boundaryIndices) {
        expect(combinedBoundaryResult.selectedTracks).toContain(combinedBoundaryPool[index]);
      }
      expect(combinedBoundaryResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    }, 30_000);
  });

  describe('CA-5: defensive out-of-schema bounds and offline isolation', () => {
    it('CA-5: handles out-of-schema pool sizes (n > 150), targetDurationSec > 14_400, and toleranceRatio = 0 without throwing', () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in defensive unit tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const largePool = createSeededTrackPool(170, {
        seed: DEFAULT_BENCH_SEED + 99,
        minDurationSec: 200,
        maxDurationSec: 420,
      });

      const result = selectTracksByDurationAndPopularity(
        largePool,
        createConstraints({
          targetTrackCount: 50,
          targetDurationSec: 16_000,
          popularityBalance: 'balanced',
        }),
        undefined,
        { toleranceRatio: 0 },
      );

      expect(result.selectedTracks).toHaveLength(50);
      assertPreservesOriginalOrder(largePool, result.selectedTracks);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }, 30_000);
  });
});
