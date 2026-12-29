import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ResolvedCatalogTrack } from '@/catalog';
import {
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  DURATION_TOLERANCE_RATIO,
  MAX_TARGET_DURATION_SEC,
  MIN_TARGET_DURATION_SEC,
  type ParsedConstraints,
  type PopularityBalance,
} from '../schemas';
import type { PlaylistGapReport } from '../state';
import type { TrackSelectorFn } from './validate-and-fit.node';
import {
  DURATION_FIT_GAP_REASONS,
  computeDurationBounds,
  fitTracksToDurationAndPopularity,
  orderTrackIndicesByPopularity,
  selectTracksByDurationAndPopularity,
  type DurationAndPopularitySelectionResult,
  type DurationBounds,
  type DurationFitGapReason,
  type DurationFitOptions,
  type DurationFitResult,
  type FitFilterSummary,
} from './duration-popularity-fit';

const REALISTIC_CATALOG_SEEDS: ReadonlyArray<{
  artist: string;
  title: string;
  album: string;
}> = [
  { artist: 'Daft Punk', title: 'Instant Crush', album: 'Random Access Memories' },
  { artist: 'Tame Impala', title: 'Let It Happen', album: 'Currents' },
  { artist: 'Soda Stereo', title: 'De Música Ligera', album: 'Canción Animal' },
  { artist: 'Khruangbin', title: 'Time (You and I)', album: 'Mordechai' },
  { artist: 'Radiohead', title: 'Weird Fishes/Arpeggi', album: 'In Rainbows' },
  { artist: 'Arctic Monkeys', title: 'Do I Wanna Know?', album: 'AM' },
  { artist: 'Billie Eilish', title: 'Everything I Wanted', album: 'Everything I Wanted' },
  { artist: 'The Weeknd', title: 'Blinding Lights', album: 'After Hours' },
  { artist: 'Phoenix', title: 'Lisztomania', album: 'Wolfgang Amadeus Phoenix' },
  { artist: 'Bad Bunny', title: 'Tití Me Preguntó', album: 'Un Verano Sin Ti' },
  { artist: 'Gustavo Cerati', title: 'Crimen', album: 'Ahí Vamos' },
  { artist: 'Parcels', title: 'Tieduprightnow', album: 'Parcels' },
  { artist: 'Men I Trust', title: 'Show Me How', album: 'Oncle Jazz' },
  { artist: 'Crumb', title: 'Locket', album: 'Locket' },
  { artist: 'LCD Soundsystem', title: 'Dance Yrself Clean', album: 'This Is Happening' },
  { artist: 'MGMT', title: 'Electric Feel', album: 'Oracular Spectacular' },
  { artist: 'Charli XCX', title: '360', album: 'BRAT' },
  { artist: 'Babasónicos', title: 'Irresponsables', album: 'Infame' },
  { artist: 'FKA twigs', title: 'Cellophane', album: 'MAGDALENE' },
  { artist: 'Bonobo', title: 'Kerala', album: 'Migration' },
  { artist: 'Four Tet', title: 'Two Thousand and Seventeen', album: 'New Energy' },
];

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['indie', 'focus'],
    ...overrides,
  };
}

function createTrack(
  index: number,
  overrides: Partial<ResolvedCatalogTrack> = {},
): ResolvedCatalogTrack {
  const seed = REALISTIC_CATALOG_SEEDS[index % REALISTIC_CATALOG_SEEDS.length] ?? {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    album: 'Random Access Memories',
  };
  const number = index + 1;
  const suffix = index >= REALISTIC_CATALOG_SEEDS.length ? ` (${number})` : '';
  return {
    isrc: `ZZFIT26${String(number).padStart(5, '0')}`,
    deezerTrackId: `${700000 + number}`,
    title: `${seed.title}${suffix}`,
    artist: seed.artist,
    album: seed.album,
    durationSec: 210,
    explicit: false,
    popularityRank: 500_000,
    coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/fit-${number}/500x500.jpg`,
    previewUrl: `https://cdns-preview-d.dzcdn.net/stream/c-fit-${number}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${700000 + number}`,
    reason: 'Matches the requested atmosphere and tempo.',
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
  return tracks.reduce((total, track) => total + track.durationSec, 0);
}

function averagePopularity(tracks: readonly ResolvedCatalogTrack[]): number {
  if (tracks.length === 0) return 0;
  return tracks.reduce((total, track) => total + track.popularityRank, 0) / tracks.length;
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

describe('duration-popularity-fit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('CA-1 & CA-5: exports and type contracts', () => {
    it('CA-5: exports DURATION_FIT_GAP_REASONS and typed pure functions compatible with TrackSelectorFn', () => {
      expect(DURATION_FIT_GAP_REASONS).toEqual([
        'insufficient_duration',
        'duration_exceeds_target',
      ]);

      expectTypeOf<DurationFitGapReason>().toEqualTypeOf<
        'insufficient_duration' | 'duration_exceeds_target'
      >();

      expectTypeOf<DurationBounds>().toEqualTypeOf<{
        targetDurationSec: number;
        toleranceRatio: number;
        minDurationSec: number;
        maxDurationSec: number;
      }>();

      expectTypeOf<DurationFitOptions>().toEqualTypeOf<{
        toleranceRatio?: number;
      }>();

      expectTypeOf<FitFilterSummary>().toExtend<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
        rejectedUnknownDurationCount?: number;
      }>();
      expectTypeOf<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
      }>().toExtend<FitFilterSummary>();
      expectTypeOf<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
        rejectedUnknownDurationCount: number;
      }>().toExtend<FitFilterSummary>();

      expectTypeOf<DurationFitResult>().toEqualTypeOf<{
        selectedTracks: ResolvedCatalogTrack[];
        totalDurationSec: number;
        withinTolerance: boolean;
        missingDurationSec: number;
      }>();

      expectTypeOf<DurationAndPopularitySelectionResult>().toEqualTypeOf<{
        selectedTracks: ResolvedCatalogTrack[];
        gapReport: PlaylistGapReport;
      }>();

      expectTypeOf(computeDurationBounds).toEqualTypeOf<
        (targetDurationSec: number, toleranceRatio?: number) => DurationBounds
      >();

      expectTypeOf(orderTrackIndicesByPopularity).toEqualTypeOf<
        (tracks: readonly ResolvedCatalogTrack[], popularityBalance: PopularityBalance) => number[]
      >();

      expectTypeOf(fitTracksToDurationAndPopularity).toEqualTypeOf<
        (
          eligibleTracks: readonly ResolvedCatalogTrack[],
          targetDurationSec: number,
          popularityBalance: PopularityBalance,
          options?: DurationFitOptions,
        ) => DurationFitResult
      >();

      expectTypeOf(selectTracksByDurationAndPopularity).toEqualTypeOf<
        (
          eligibleTracks: readonly ResolvedCatalogTrack[],
          constraints: ParsedConstraints | null,
          filterSummary?: FitFilterSummary,
          options?: DurationFitOptions,
        ) => DurationAndPopularitySelectionResult
      >();

      expectTypeOf(selectTracksByDurationAndPopularity).toExtend<TrackSelectorFn>();
    });
  });

  describe('CA-1 & CA-5: computeDurationBounds', () => {
    it('CA-1: computes exact inclusive ±5% bounds for standard, fractional, and IEEE-754 sensitive targets', () => {
      expect(computeDurationBounds(1800)).toEqual({
        targetDurationSec: 1800,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 1710,
        maxDurationSec: 1890,
      });

      expect(computeDurationBounds(3600)).toEqual({
        targetDurationSec: 3600,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 3420,
        maxDurationSec: 3780,
      });

      expect(computeDurationBounds(MIN_TARGET_DURATION_SEC)).toEqual({
        targetDurationSec: 180,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 171,
        maxDurationSec: 189,
      });

      expect(computeDurationBounds(MAX_TARGET_DURATION_SEC)).toEqual({
        targetDurationSec: 14_400,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 13_680,
        maxDurationSec: 15_120,
      });

      // 185 * 0.05 = 9.25 -> [ceil(175.75), floor(194.25)] = [176, 194]
      expect(computeDurationBounds(185)).toEqual({
        targetDurationSec: 185,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 176,
        maxDurationSec: 194,
      });

      // 220 * 0.05 = 11 (sensible a representación binaria flotante) -> [209, 231]
      expect(computeDurationBounds(220)).toEqual({
        targetDurationSec: 220,
        toleranceRatio: DURATION_TOLERANCE_RATIO,
        minDurationSec: 209,
        maxDurationSec: 231,
      });
    });

    it('CA-5: supports valid custom toleranceRatio and falls back defensively for invalid inputs', () => {
      expect(computeDurationBounds(1800, 0)).toEqual({
        targetDurationSec: 1800,
        toleranceRatio: 0,
        minDurationSec: 1800,
        maxDurationSec: 1800,
      });

      expect(computeDurationBounds(1800, 0.1)).toEqual({
        targetDurationSec: 1800,
        toleranceRatio: 0.1,
        minDurationSec: 1620,
        maxDurationSec: 1980,
      });

      for (const invalidRatio of [-0.1, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(computeDurationBounds(1800, invalidRatio)).toEqual({
          targetDurationSec: 1800,
          toleranceRatio: DURATION_TOLERANCE_RATIO,
          minDurationSec: 1710,
          maxDurationSec: 1890,
        });
      }

      for (const nonPositiveTarget of [0, -120, Number.NaN, Number.NEGATIVE_INFINITY]) {
        expect(computeDurationBounds(nonPositiveTarget)).toEqual({
          targetDurationSec: 0,
          toleranceRatio: DURATION_TOLERANCE_RATIO,
          minDurationSec: 0,
          maxDurationSec: 0,
        });
      }
    });
  });

  describe('CA-1 & CA-5: exact duration fit, ±5% boundaries, greedy trap, and large pools', () => {
    it('CA-1: selects an exact 0s-error subset with withinTolerance true and no gap reason', () => {
      const pool = createPoolFromSpecs([
        { durationSec: 210 },
        { durationSec: 240 },
        { durationSec: 270 },
        { durationSec: 225 },
        { durationSec: 255 },
        { durationSec: 310 },
      ]);
      // 210 + 240 + 270 + 225 + 255 = 1200 exacto
      const fit = fitTracksToDurationAndPopularity(pool, 1200, 'balanced');
      expect(fit.withinTolerance).toBe(true);
      expect(fit.totalDurationSec).toBe(1200);
      expect(fit.missingDurationSec).toBe(0);
      expect(sumDuration(fit.selectedTracks)).toBe(1200);
      assertPreservesOriginalOrder(pool, fit.selectedTracks);

      const selection = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 1200 }),
      );
      expect(selection.selectedTracks).toEqual(fit.selectedTracks);
      expect(selection.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in selection.gapReport).toBe(false);
    });

    it('CA-1: accepts exact -5% lower bound (950s) and rejects -5% - 1s (949s) as insufficient_duration', () => {
      const exactLowerPool = createPoolFromSpecs([{ durationSec: 475 }, { durationSec: 475 }]);
      const lowerAccepted = selectTracksByDurationAndPopularity(
        exactLowerPool,
        createConstraints({ targetDurationSec: 1000 }),
      );
      expect(sumDuration(lowerAccepted.selectedTracks)).toBe(950);
      expect(lowerAccepted.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in lowerAccepted.gapReport).toBe(false);

      const belowLowerPool = createPoolFromSpecs([{ durationSec: 475 }, { durationSec: 474 }]);
      const lowerRejected = selectTracksByDurationAndPopularity(
        belowLowerPool,
        createConstraints({ targetDurationSec: 1000 }),
      );
      expect(sumDuration(lowerRejected.selectedTracks)).toBe(949);
      expect(lowerRejected.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 51,
        reason: 'insufficient_duration',
      });
    });

    it('CA-1: accepts exact +5% upper bound (1050s) and rejects +5% + 1s (1051s) as duration_exceeds_target', () => {
      const exactUpperPool = createPoolFromSpecs([{ durationSec: 525 }, { durationSec: 525 }]);
      const upperAccepted = selectTracksByDurationAndPopularity(
        exactUpperPool,
        createConstraints({ targetDurationSec: 1000 }),
      );
      expect(sumDuration(upperAccepted.selectedTracks)).toBe(1050);
      expect(upperAccepted.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in upperAccepted.gapReport).toBe(false);

      const aboveUpperPool = createPoolFromSpecs([{ durationSec: 526 }, { durationSec: 525 }]);
      const upperRejected = selectTracksByDurationAndPopularity(
        aboveUpperPool,
        createConstraints({ targetDurationSec: 1000 }),
      );
      expect(sumDuration(upperRejected.selectedTracks)).toBe(1051);
      expect(upperRejected.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 0,
        reason: 'duration_exceeds_target',
      });
    });

    it('CA-1: solves greedy trap [350, 300, 300] for target 600s by selecting [300, 300]', () => {
      const pool = createPoolFromSpecs([
        { durationSec: 350 },
        { durationSec: 300 },
        { durationSec: 300 },
      ]);

      const fit = fitTracksToDurationAndPopularity(pool, 600, 'balanced');
      expect(fit.withinTolerance).toBe(true);
      expect(fit.totalDurationSec).toBe(600);
      expect(fit.missingDurationSec).toBe(0);
      expect(fit.selectedTracks).toEqual([pool[1], pool[2]]);

      const selection = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 600 }),
      );
      expect(selection.selectedTracks).toEqual([pool[1], pool[2]]);
      expect(selection.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in selection.gapReport).toBe(false);
    });

    it('CA-5: fits a realistic 45-track pool within ±5% for 3600s and 7200s targets deterministically', () => {
      const pool = Array.from({ length: 45 }, (_, index) =>
        createTrack(index, {
          durationSec: 150 + ((index * 37) % 211), // 150..360 s
          popularityRank: 150_000 + ((index * 91_000) % 850_000),
        }),
      );

      for (const target of [3600, 7200]) {
        const bounds = computeDurationBounds(target);
        const result = selectTracksByDurationAndPopularity(
          pool,
          createConstraints({ targetDurationSec: target, popularityBalance: 'balanced' }),
        );
        const total = sumDuration(result.selectedTracks);
        expect(total).toBeGreaterThanOrEqual(bounds.minDurationSec);
        expect(total).toBeLessThanOrEqual(bounds.maxDurationSec);
        expect(result.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        assertPreservesOriginalOrder(pool, result.selectedTracks);
      }
    });
  });

  describe('CA-2 & CA-5: insufficient pool, intermediate gaps, overshoot, and empty pool', () => {
    it('CA-2: returns all tracks and exact missingDurationSec when pool total is below -5%', () => {
      // 12 pistas que suman exactamente 2940 s frente a objetivo 3600 s (faltan 660 s)
      const pool = createPoolFromSpecs([
        { durationSec: 210 },
        { durationSec: 230 },
        { durationSec: 250 },
        { durationSec: 260 },
        { durationSec: 240 },
        { durationSec: 270 },
        { durationSec: 220 },
        { durationSec: 280 },
        { durationSec: 245 },
        { durationSec: 255 },
        { durationSec: 235 },
        { durationSec: 245 },
      ]);
      expect(sumDuration(pool)).toBe(2940);

      const fit = fitTracksToDurationAndPopularity(pool, 3600, 'balanced');
      expect(fit.selectedTracks).toEqual(pool);
      expect(fit.totalDurationSec).toBe(2940);
      expect(fit.withinTolerance).toBe(false);
      expect(fit.missingDurationSec).toBe(660);

      const selection = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 3600 }),
      );
      expect(selection.selectedTracks).toEqual(pool);
      expect(selection.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 660,
        reason: 'insufficient_duration',
      });
    });

    it('CA-2: returns shortest track with missingDurationSec 0 and duration_exceeds_target on total overshoot', () => {
      const pool = createPoolFromSpecs([{ durationSec: 320 }, { durationSec: 240 }]);

      const fit = fitTracksToDurationAndPopularity(pool, 180, 'balanced');
      expect(fit.selectedTracks).toEqual([pool[1]]);
      expect(fit.totalDurationSec).toBe(240);
      expect(fit.withinTolerance).toBe(false);
      expect(fit.missingDurationSec).toBe(0);

      const selection = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 180 }),
      );
      expect(selection.selectedTracks).toEqual([pool[1]]);
      expect(selection.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 0,
        reason: 'duration_exceeds_target',
      });
    });

    it('CA-2: chooses closest subset on intermediate gap and breaks exact ties in favor of under-target', () => {
      // [350, 350] vs 600: sumas 350 (error 250) y 700 (error 100) -> elige 700
      const closerOverPool = createPoolFromSpecs([{ durationSec: 350 }, { durationSec: 350 }]);
      const closerOver = selectTracksByDurationAndPopularity(
        closerOverPool,
        createConstraints({ targetDurationSec: 600 }),
      );
      expect(closerOver.selectedTracks).toEqual(closerOverPool);
      expect(closerOver.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 0,
        reason: 'duration_exceeds_target',
      });

      // [400, 400] vs 600: sumas 400 (error 200) y 800 (error 200) -> prefiere 400 (<= target)
      const exactTiePool = createPoolFromSpecs([{ durationSec: 400 }, { durationSec: 400 }]);
      const tieUnder = selectTracksByDurationAndPopularity(
        exactTiePool,
        createConstraints({ targetDurationSec: 600 }),
      );
      expect(tieUnder.selectedTracks).toEqual([exactTiePool[0]]);
      expect(tieUnder.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 200,
        reason: 'insufficient_duration',
      });
    });

    it('CA-2: reports targetDurationSec as missingDurationSec with exact filter reason when pool is empty', () => {
      const fitEmpty = fitTracksToDurationAndPopularity([], 1800, 'balanced');
      expect(fitEmpty).toEqual({
        selectedTracks: [],
        totalDurationSec: 0,
        withinTolerance: false,
        missingDurationSec: 1800,
      });

      const constraints = createConstraints({ targetDurationSec: 1800 });
      const cases: ReadonlyArray<{
        summary?: FitFilterSummary;
        expectedReason: string;
      }> = [
        { summary: undefined, expectedReason: 'no_resolved_tracks' },
        {
          summary: { rejectedExplicitCount: 0, rejectedExcludedArtistCount: 0 },
          expectedReason: 'no_resolved_tracks',
        },
        {
          summary: { rejectedExplicitCount: 3, rejectedExcludedArtistCount: 0 },
          expectedReason: 'all_tracks_explicit',
        },
        {
          summary: { rejectedExplicitCount: 0, rejectedExcludedArtistCount: 2 },
          expectedReason: 'all_tracks_excluded_artist',
        },
        {
          summary: { rejectedExplicitCount: 2, rejectedExcludedArtistCount: 1 },
          expectedReason: 'all_tracks_filtered',
        },
      ];

      for (const { summary, expectedReason } of cases) {
        const result = selectTracksByDurationAndPopularity([], constraints, summary);
        expect(result).toEqual({
          selectedTracks: [],
          gapReport: {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 1800,
            reason: expectedReason,
          },
        });
      }
    });
  });

  describe('CA-3: purity, determinism, and immutability', () => {
    it('CA-3: executes synchronously with zero network I/O, never mutates frozen inputs, and returns identical fresh results', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('Unexpected network call in pure duration-popularity-fit module');
      });

      const frozenPool = deepFreeze(
        createPoolFromSpecs([
          { durationSec: 240, popularityRank: 920_000 },
          { durationSec: 210, popularityRank: 180_000 },
          { durationSec: 260, popularityRank: 540_000 },
          { durationSec: 230, popularityRank: 870_000 },
          { durationSec: 250, popularityRank: 120_000 },
          { durationSec: 220, popularityRank: 490_000 },
        ]),
      );
      const frozenConstraints = deepFreeze(
        createConstraints({ targetDurationSec: 900, popularityBalance: 'hits' }),
      );
      const frozenSummary = deepFreeze<FitFilterSummary>({
        rejectedExplicitCount: 1,
        rejectedExcludedArtistCount: 0,
      });
      const frozenOptions = deepFreeze<DurationFitOptions>({
        toleranceRatio: DURATION_TOLERANCE_RATIO,
      });

      const firstFit = fitTracksToDurationAndPopularity(frozenPool, 900, 'hits', frozenOptions);
      const secondFit = fitTracksToDurationAndPopularity(frozenPool, 900, 'hits', frozenOptions);
      const firstSelect = selectTracksByDurationAndPopularity(
        frozenPool,
        frozenConstraints,
        frozenSummary,
        frozenOptions,
      );
      const secondSelect = selectTracksByDurationAndPopularity(
        frozenPool,
        frozenConstraints,
        frozenSummary,
        frozenOptions,
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(firstFit).not.toBeInstanceOf(Promise);
      expect(firstSelect).not.toBeInstanceOf(Promise);
      expect(secondFit).toEqual(firstFit);
      expect(secondSelect).toEqual(firstSelect);
      expect(secondFit.selectedTracks).not.toBe(firstFit.selectedTracks);
      expect(secondSelect.selectedTracks).not.toBe(firstSelect.selectedTracks);
      expect(firstSelect.selectedTracks).not.toBe(frozenPool);
    });
  });

  describe('CA-4: popularityBalance subordinate to duration and count', () => {
    it('CA-4: orders track indices by hits, discovery, balanced terciles, and preserves original order on equal ranks', () => {
      // 7 tracks con ranks distintos en orden mezclado
      const tracks = createPoolFromSpecs([
        { durationSec: 200, popularityRank: 400_000 }, // idx 0 (desc pos 3 -> mid[0])
        { durationSec: 200, popularityRank: 950_000 }, // idx 1 (desc pos 0 -> high[0])
        { durationSec: 200, popularityRank: 100_000 }, // idx 2 (desc pos 6 -> low[1])
        { durationSec: 200, popularityRank: 750_000 }, // idx 3 (desc pos 2 -> high[2])
        { durationSec: 200, popularityRank: 250_000 }, // idx 4 (desc pos 5 -> low[0])
        { durationSec: 200, popularityRank: 850_000 }, // idx 5 (desc pos 1 -> high[1])
        { durationSec: 200, popularityRank: 350_000 }, // idx 6 (desc pos 4 -> mid[1])
      ]);

      expect(orderTrackIndicesByPopularity(tracks, 'hits')).toEqual([1, 5, 3, 0, 6, 4, 2]);
      expect(orderTrackIndicesByPopularity(tracks, 'discovery')).toEqual([2, 4, 6, 0, 3, 5, 1]);
      // high=[1,5,3], mid=[0,6], low=[4,2] -> round-robin: 1,0,4, 5,6,2, 3
      expect(orderTrackIndicesByPopularity(tracks, 'balanced')).toEqual([1, 0, 4, 5, 6, 2, 3]);

      // Empates de rank respetan índice original ascendente
      const tiedRanks = createPoolFromSpecs([
        { durationSec: 200, popularityRank: 600_000 },
        { durationSec: 200, popularityRank: 600_000 },
        { durationSec: 200, popularityRank: 600_000 },
        { durationSec: 200, popularityRank: 600_000 },
      ]);
      expect(orderTrackIndicesByPopularity(tiedRanks, 'hits')).toEqual([0, 1, 2, 3]);
      expect(orderTrackIndicesByPopularity(tiedRanks, 'balanced')).toEqual([0, 1, 2, 3]);
      expect(orderTrackIndicesByPopularity(tiedRanks, 'discovery')).toEqual([0, 1, 2, 3]);
      expect(orderTrackIndicesByPopularity([], 'balanced')).toEqual([]);
      expect(orderTrackIndicesByPopularity(tiedRanks.slice(0, 1), 'hits')).toEqual([0]);
    });

    it('CA-4: differentiates hits, balanced, and discovery within ±5% while preserving original pool order', () => {
      // 9 pistas de 200 s cada una (3 high, 3 mid, 3 low) intercaladas; objetivo 600 s (3 pistas exactas)
      const pool = createPoolFromSpecs([
        { durationSec: 200, popularityRank: 80_000 }, // low
        { durationSec: 200, popularityRank: 950_000 }, // high
        { durationSec: 200, popularityRank: 500_000 }, // mid
        { durationSec: 200, popularityRank: 45_000 }, // low
        { durationSec: 200, popularityRank: 900_000 }, // high
        { durationSec: 200, popularityRank: 460_000 }, // mid
        { durationSec: 200, popularityRank: 20_000 }, // low
        { durationSec: 200, popularityRank: 860_000 }, // high
        { durationSec: 200, popularityRank: 420_000 }, // mid
      ]);

      const hits = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'hits' }),
      );
      const balanced = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'balanced' }),
      );
      const discovery = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'discovery' }),
      );

      for (const result of [hits, balanced, discovery]) {
        expect(sumDuration(result.selectedTracks)).toBe(600);
        expect(result.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        assertPreservesOriginalOrder(pool, result.selectedTracks);
      }

      expect(hits.selectedTracks).toEqual([pool[1], pool[4], pool[7]]);
      expect(discovery.selectedTracks).toEqual([pool[0], pool[3], pool[6]]);
      expect(averagePopularity(hits.selectedTracks)).toBeGreaterThan(
        averagePopularity(balanced.selectedTracks),
      );
      expect(averagePopularity(balanced.selectedTracks)).toBeGreaterThan(
        averagePopularity(discovery.selectedTracks),
      );
    });

    it('CA-4: never violates ±5% duration tolerance to satisfy popularityBalance (hits or discovery)', () => {
      // Bajo 'hits', solo las pistas de baja popularidad logran caer en [570, 630] para 600 s
      const lowFitsPool = createPoolFromSpecs([
        { durationSec: 350, popularityRank: 980_000 },
        { durationSec: 350, popularityRank: 960_000 },
        { durationSec: 300, popularityRank: 40_000 },
        { durationSec: 300, popularityRank: 25_000 },
      ]);
      const hitsResult = selectTracksByDurationAndPopularity(
        lowFitsPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'hits' }),
      );
      expect(hitsResult.selectedTracks).toEqual([lowFitsPool[2], lowFitsPool[3]]);
      expect(hitsResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      // Simétrico bajo 'discovery': solo las pistas populares caen en [570, 630]
      const highFitsPool = createPoolFromSpecs([
        { durationSec: 350, popularityRank: 30_000 },
        { durationSec: 350, popularityRank: 20_000 },
        { durationSec: 300, popularityRank: 950_000 },
        { durationSec: 300, popularityRank: 920_000 },
      ]);
      const discoveryResult = selectTracksByDurationAndPopularity(
        highFitsPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'discovery' }),
      );
      expect(discoveryResult.selectedTracks).toEqual([highFitsPool[2], highFitsPool[3]]);
      expect(discoveryResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-4: applies popularityBalance in count-only and default 10-15 surplus modes without breaking count bounds', () => {
      // 21 pistas con ranks variados para probar excedente (+40%) en count-only y default 10-15
      const surplusPool = Array.from({ length: 21 }, (_, index) =>
        createTrack(index, {
          durationSec: 210,
          popularityRank: 50_000 + ((index * 137_000) % 900_000),
        }),
      );

      // Count-only: targetTrackCount = 10
      const countHits = selectTracksByDurationAndPopularity(
        surplusPool,
        createConstraints({ targetTrackCount: 10, popularityBalance: 'hits' }),
      );
      const countBalanced = selectTracksByDurationAndPopularity(
        surplusPool,
        createConstraints({ targetTrackCount: 10, popularityBalance: 'balanced' }),
      );
      const countDiscovery = selectTracksByDurationAndPopularity(
        surplusPool,
        createConstraints({ targetTrackCount: 10, popularityBalance: 'discovery' }),
      );

      for (const result of [countHits, countBalanced, countDiscovery]) {
        expect(result.selectedTracks).toHaveLength(10);
        expect(result.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        assertPreservesOriginalOrder(surplusPool, result.selectedTracks);
      }
      expect(averagePopularity(countHits.selectedTracks)).toBeGreaterThan(
        averagePopularity(countBalanced.selectedTracks),
      );
      expect(averagePopularity(countBalanced.selectedTracks)).toBeGreaterThan(
        averagePopularity(countDiscovery.selectedTracks),
      );

      // Default 10-15 con constraints: null (balance por defecto 'balanced', tope 15)
      const nullConstraintsResult = selectTracksByDurationAndPopularity(surplusPool, null);
      expect(nullConstraintsResult.selectedTracks).toHaveLength(DEFAULT_MAX_TRACKS);
      expect(nullConstraintsResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      assertPreservesOriginalOrder(surplusPool, nullConstraintsResult.selectedTracks);

      // Default 10-15 con déficit (< 10)
      const shortDefaultPool = surplusPool.slice(0, DEFAULT_MIN_TRACKS - 2);
      const shortDefault = selectTracksByDurationAndPopularity(
        shortDefaultPool,
        createConstraints({ popularityBalance: 'hits' }),
      );
      expect(shortDefault.selectedTracks).toEqual(shortDefaultPool);
      expect(shortDefault.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });
    });

    it('CA-4: respects exact targetTrackCount in combined mode, optimizing duration and popularityBalance', () => {
      // Múltiples subconjuntos de tamaño 3 en ±5% de 600 s: hits vs discovery
      const pool = createPoolFromSpecs([
        { durationSec: 200, popularityRank: 90_000 },
        { durationSec: 200, popularityRank: 920_000 },
        { durationSec: 200, popularityRank: 70_000 },
        { durationSec: 200, popularityRank: 880_000 },
        { durationSec: 200, popularityRank: 50_000 },
        { durationSec: 200, popularityRank: 840_000 },
      ]);

      const combinedHits = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({
          targetTrackCount: 3,
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      );
      const combinedDiscovery = selectTracksByDurationAndPopularity(
        pool,
        createConstraints({
          targetTrackCount: 3,
          targetDurationSec: 600,
          popularityBalance: 'discovery',
        }),
      );

      expect(combinedHits.selectedTracks).toEqual([pool[1], pool[3], pool[5]]);
      expect(combinedDiscovery.selectedTracks).toEqual([pool[0], pool[2], pool[4]]);
      expect(combinedHits.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(combinedDiscovery.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      // Ningún subconjunto de tamaño 3 llega a ±5% de 1800 s: elige los 3 más largos y marca satisfied: true
      const tensePool = createPoolFromSpecs([
        { durationSec: 180, popularityRank: 950_000 },
        { durationSec: 320, popularityRank: 200_000 },
        { durationSec: 210, popularityRank: 900_000 },
        { durationSec: 340, popularityRank: 150_000 },
        { durationSec: 300, popularityRank: 300_000 },
      ]);
      const tenseResult = selectTracksByDurationAndPopularity(
        tensePool,
        createConstraints({
          targetTrackCount: 3,
          targetDurationSec: 1800,
          popularityBalance: 'hits',
        }),
      );
      expect(tenseResult.selectedTracks).toEqual([tensePool[1], tensePool[3], tensePool[4]]);
      expect(sumDuration(tenseResult.selectedTracks)).toBe(960);
      expect(tenseResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in tenseResult.gapReport).toBe(false);

      // Pool menor que targetTrackCount en modo combinado -> insufficient_tracks
      const insufficientCombined = selectTracksByDurationAndPopularity(
        tensePool.slice(0, 2),
        createConstraints({
          targetTrackCount: 4,
          targetDurationSec: 1200,
        }),
      );
      expect(insufficientCombined.selectedTracks).toEqual(tensePool.slice(0, 2));
      expect(insufficientCombined.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });
    });

    it('CA-5: passes through all tracks in combined mode when eligibleTracks.length equals targetTrackCount', () => {
      const exactPool = createPoolFromSpecs([
        { durationSec: 180, popularityRank: 900_000 },
        { durationSec: 210, popularityRank: 200_000 },
        { durationSec: 240, popularityRank: 600_000 },
      ]);

      const result = selectTracksByDurationAndPopularity(
        exactPool,
        createConstraints({
          targetTrackCount: 3,
          targetDurationSec: 1800,
          popularityBalance: 'hits',
        }),
      );

      expect(result.selectedTracks).toEqual(exactPool);
      expect(result.selectedTracks).not.toBe(exactPool);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in result.gapReport).toBe(false);
    });

    it('CA-5: passes through all tracks without trimming in default 10-15 mode when count is in range', () => {
      const inRangePool = Array.from({ length: 12 }, (_, index) =>
        createTrack(index, {
          durationSec: 210,
          popularityRank: 100_000 + index * 70_000,
        }),
      );

      const result = selectTracksByDurationAndPopularity(
        inRangePool,
        createConstraints({ popularityBalance: 'discovery' }),
      );

      expect(result.selectedTracks).toEqual(inRangePool);
      expect(result.selectedTracks).not.toBe(inRangePool);
      expect(result.selectedTracks).toHaveLength(12);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in result.gapReport).toBe(false);
    });
  });

  describe('CA-3 & CA-5: defensive rejection of non-positive or NaN duration values', () => {
    it('CA-3: rejects non-positive and NaN durationSec tracks without mutating or throwing', () => {
      const zeroPool = deepFreeze(
        createPoolFromSpecs([
          { durationSec: 0, popularityRank: -10 },
          { durationSec: -45, popularityRank: Number.NaN },
          { durationSec: Number.NaN, popularityRank: 0 },
        ]),
      );

      const fitZero = fitTracksToDurationAndPopularity(zeroPool, 600, 'hits');
      expect(fitZero).toEqual({
        selectedTracks: [],
        totalDurationSec: 0,
        withinTolerance: false,
        missingDurationSec: 600,
      });

      const selectZero = selectTracksByDurationAndPopularity(
        zeroPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'hits' }),
      );
      expect(selectZero).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 0,
          missingDurationSec: 600,
          reason: 'all_tracks_unknown_duration',
        },
      });

      const nonPositiveTarget = fitTracksToDurationAndPopularity(zeroPool, 0, 'balanced');
      expect(nonPositiveTarget).toEqual({
        selectedTracks: [],
        totalDurationSec: 0,
        withinTolerance: false,
        missingDurationSec: 0,
      });
    });

    it('CA-3: excludes zero-duration tracks in duration-only DP and reports all_tracks_unknown_duration for all-zero pools', () => {
      const mixedPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 950_000 },
        { durationSec: -30, popularityRank: 900_000 },
        { durationSec: 300, popularityRank: 400_000 },
        { durationSec: 300, popularityRank: 350_000 },
      ]);

      const mixedFit = fitTracksToDurationAndPopularity(mixedPool, 600, 'hits');
      expect(mixedFit).toEqual({
        selectedTracks: [mixedPool[2], mixedPool[3]],
        totalDurationSec: 600,
        withinTolerance: true,
        missingDurationSec: 0,
      });

      const mixedSelection = selectTracksByDurationAndPopularity(
        mixedPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'hits' }),
      );
      expect(mixedSelection).toEqual({
        selectedTracks: [mixedPool[2], mixedPool[3]],
        gapReport: {
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        },
      });
      expect('reason' in mixedSelection.gapReport).toBe(false);

      const allZeroPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 500_000 },
        { durationSec: 0, popularityRank: 450_000 },
      ]);
      const allZeroSelection = selectTracksByDurationAndPopularity(
        allZeroPool,
        createConstraints({ targetDurationSec: 600, popularityBalance: 'balanced' }),
      );
      expect(allZeroSelection).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 0,
          missingDurationSec: 600,
          reason: 'all_tracks_unknown_duration',
        },
      });
    });

    it('CA-3: excludes zero-duration tracks even when valid pool sum is below minDurationSec', () => {
      const mixedUnderPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 990_000 },
        { durationSec: 200, popularityRank: 400_000 },
        { durationSec: 250, popularityRank: 300_000 },
      ]);

      const fit = fitTracksToDurationAndPopularity(mixedUnderPool, 1000, 'hits');
      expect(fit).toEqual({
        selectedTracks: [mixedUnderPool[1], mixedUnderPool[2]],
        totalDurationSec: 450,
        withinTolerance: false,
        missingDurationSec: 550,
      });

      const selection = selectTracksByDurationAndPopularity(
        mixedUnderPool,
        createConstraints({ targetDurationSec: 1000, popularityBalance: 'hits' }),
      );
      expect(selection).toEqual({
        selectedTracks: [mixedUnderPool[1], mixedUnderPool[2]],
        gapReport: {
          satisfied: false,
          missingTracks: 0,
          missingDurationSec: 550,
          reason: 'insufficient_duration',
        },
      });
    });

    it('CA-3: excludes zero-duration tracks in count-only, default 10-15, and combined selection modes', () => {
      const countMixedPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 999_000 },
        { durationSec: 200, popularityRank: 500_000 },
        { durationSec: 210, popularityRank: 400_000 },
      ]);

      const countOnly = selectTracksByDurationAndPopularity(
        countMixedPool,
        createConstraints({ targetTrackCount: 2, popularityBalance: 'hits' }),
      );
      expect(countOnly).toEqual({
        selectedTracks: [countMixedPool[1], countMixedPool[2]],
        gapReport: {
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        },
      });

      const defaultShort = selectTracksByDurationAndPopularity(
        countMixedPool,
        createConstraints({ popularityBalance: 'hits' }),
      );
      expect(defaultShort).toEqual({
        selectedTracks: [countMixedPool[1], countMixedPool[2]],
        gapReport: {
          satisfied: false,
          missingTracks: DEFAULT_MIN_TRACKS - 2,
          missingDurationSec: 0,
          reason: 'insufficient_tracks',
        },
      });

      // Combined mode: zero-duration track has highest popularity rank but must never be picked.
      const combinedPool = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 999_000 },
        { durationSec: 300, popularityRank: 600_000 },
        { durationSec: 300, popularityRank: 500_000 },
        { durationSec: 250, popularityRank: 400_000 },
      ]);
      const combined = selectTracksByDurationAndPopularity(
        combinedPool,
        createConstraints({
          targetTrackCount: 2,
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      );
      expect(combined).toEqual({
        selectedTracks: [combinedPool[1], combinedPool[2]],
        gapReport: {
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        },
      });

      // Combined mode where valid count equals targetTrackCount after filtering zero-duration.
      const combinedExactValid = selectTracksByDurationAndPopularity(
        combinedPool.slice(0, 3),
        createConstraints({
          targetTrackCount: 2,
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      );
      expect(combinedExactValid).toEqual({
        selectedTracks: [combinedPool[1], combinedPool[2]],
        gapReport: {
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        },
      });

      // All-zero pool in count-only and combined modes.
      const allZero = createPoolFromSpecs([
        { durationSec: 0, popularityRank: 500_000 },
        { durationSec: -10, popularityRank: 400_000 },
      ]);
      expect(
        selectTracksByDurationAndPopularity(allZero, createConstraints({ targetTrackCount: 2 })),
      ).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 2,
          missingDurationSec: 0,
          reason: 'all_tracks_unknown_duration',
        },
      });
      expect(
        selectTracksByDurationAndPopularity(
          allZero,
          createConstraints({ targetTrackCount: 2, targetDurationSec: 600 }),
        ),
      ).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 2,
          missingDurationSec: 0,
          reason: 'all_tracks_unknown_duration',
        },
      });
      expect(
        selectTracksByDurationAndPopularity([], createConstraints({ targetDurationSec: 600 }), {
          rejectedExplicitCount: 0,
          rejectedExcludedArtistCount: 0,
          rejectedUnknownDurationCount: 2,
        }).gapReport.reason,
      ).toBe('all_tracks_unknown_duration');
      expect(
        selectTracksByDurationAndPopularity([], createConstraints({ targetDurationSec: 600 }), {
          rejectedExplicitCount: 1,
          rejectedExcludedArtistCount: 0,
          rejectedUnknownDurationCount: 2,
        }).gapReport.reason,
      ).toBe('all_tracks_filtered');
    });
  });
});
