import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ResolvedCatalogTrack } from '@/catalog';
import {
  PipelineMetricsRegistry,
  type PipelineMetricsRecorder,
} from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import {
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  MAX_TARGET_TRACK_COUNT,
  MIN_TARGET_TRACK_COUNT,
  type ParsedConstraints,
} from '../schemas';
import type { PlaylistGapReport, PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';
import {
  GAP_REASONS,
  VALIDATE_AND_FIT_NODE_NAME,
  createValidateAndFitNode,
  filterEligibleTracks,
  selectTracksByCount,
  validateAndFit,
  type FilterRejectionSummary,
  type FilterTracksResult,
  type GapReason,
  type TrackSelectionResult,
  type TrackSelectorFn,
  type ValidateAndFitNodeFn,
  type ValidateAndFitNodeOptions,
  type ValidateAndFitResult,
} from './validate-and-fit.node';

type ValidateAndFitInput = Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>;

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['indie', 'focus'],
    ...overrides,
  };
}

function createTrack(overrides: Partial<ResolvedCatalogTrack> = {}): ResolvedCatalogTrack {
  return {
    isrc: 'GBDUW1300024',
    deezerTrackId: '67238735',
    title: 'Instant Crush',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    durationSec: 337,
    explicit: false,
    popularityRank: 850000,
    coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
    previewUrl: 'https://cdns-preview-d.dzcdn.net/stream/c-instant-crush.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/67238735',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
    ...overrides,
  };
}

const FIXTURE_DAFT_PUNK = createTrack({
  isrc: 'GBDUW1300024',
  deezerTrackId: '67238735',
  artist: 'Daft Punk',
  title: 'Instant Crush',
  album: 'Random Access Memories',
  durationSec: 337,
  explicit: false,
});

const FIXTURE_TAME_IMPALA = createTrack({
  isrc: 'AUUM71500342',
  deezerTrackId: '104215938',
  artist: 'Tame Impala',
  title: 'Let It Happen',
  album: 'Currents',
  durationSec: 466,
  explicit: false,
});

const FIXTURE_SODA_STEREO = createTrack({
  isrc: 'ARBB09000012',
  deezerTrackId: '7194652',
  artist: 'Soda Stereo',
  title: 'De Música Ligera',
  album: 'Canción Animal',
  durationSec: 212,
  explicit: false,
});

const FIXTURE_KENDRICK_EXPLICIT = createTrack({
  isrc: 'USUM71703085',
  deezerTrackId: '350171281',
  artist: 'Kendrick Lamar',
  title: 'HUMBLE.',
  album: 'DAMN.',
  durationSec: 177,
  explicit: true,
});

const FIXTURE_KENDRICK_CLEAN = createTrack({
  isrc: 'USUM71703086',
  deezerTrackId: '350171282',
  artist: 'Kendrick Lamar',
  title: 'HUMBLE. (Clean)',
  album: 'DAMN.',
  durationSec: 177,
  explicit: false,
});

const FIXTURE_DR_DRE_EXPLICIT = createTrack({
  isrc: 'USIR19902111',
  deezerTrackId: '1109731',
  artist: 'Dr. Dre',
  title: 'Still D.R.E.',
  album: '2001',
  durationSec: 270,
  explicit: true,
});

const FIXTURE_DRAKE = createTrack({
  isrc: 'USCM51800004',
  deezerTrackId: '454203892',
  artist: 'Drake',
  title: "God's Plan",
  album: 'Scorpion',
  durationSec: 198,
  explicit: false,
});

const FIXTURE_FUTURE_AND_DRAKE = createTrack({
  isrc: 'USSM12203871',
  deezerTrackId: '1735756647',
  artist: 'Future & Drake',
  title: 'Wait For U',
  album: 'I NEVER LIKED YOU',
  durationSec: 190,
  explicit: false,
});

const FIXTURE_FUTURE_FEAT_DRAKE = createTrack({
  isrc: 'USSM12000105',
  deezerTrackId: '849257632',
  artist: 'Future feat. Drake',
  title: 'Life Is Good',
  album: 'High Off Life',
  durationSec: 238,
  explicit: false,
});

const FIXTURE_FUTURE_FT_DRAKE = createTrack({
  isrc: 'USSM12000106',
  deezerTrackId: '849257633',
  artist: 'Future (ft. Drake)',
  title: 'Life Is Good (Alt)',
  album: 'High Off Life',
  durationSec: 238,
  explicit: false,
});

const FIXTURE_FUTURE_WITH_DRAKE = createTrack({
  isrc: 'USSM12000107',
  deezerTrackId: '849257634',
  artist: 'Future (with Drake)',
  title: 'Life Is Good (Live)',
  album: 'High Off Life',
  durationSec: 245,
  explicit: false,
});

const FIXTURE_NICK_DRAKE = createTrack({
  isrc: 'GBAYE7200012',
  deezerTrackId: '13245678',
  artist: 'Nick Drake',
  title: 'Pink Moon',
  album: 'Pink Moon',
  durationSec: 124,
  explicit: false,
});

const FIXTURE_THE_WEEKND = createTrack({
  isrc: 'USUG11904206',
  deezerTrackId: '816879232',
  artist: 'The Weeknd',
  title: 'Blinding Lights',
  album: 'After Hours',
  durationSec: 200,
  explicit: false,
});

const FIXTURE_KHRUANGBIN_NO_PREVIEW = createTrack({
  isrc: null,
  deezerTrackId: '987654321',
  artist: 'Khruangbin',
  title: 'Time (You and I)',
  album: 'Mordechai',
  durationSec: 342,
  explicit: false,
  coverUrl: null,
  previewUrl: null,
  previewSource: 'none',
});

function buildTrackPool(count: number, explicit = false): ResolvedCatalogTrack[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return createTrack({
      isrc: `ZZTST26${String(number).padStart(5, '0')}`,
      deezerTrackId: `1000${number}`,
      artist: `Artist ${number}`,
      title: `Track ${number}`,
      album: `Album ${number}`,
      durationSec: 200 + (index % 5) * 15,
      explicit,
    });
  });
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

describe('validate-and-fit.node', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('CA-1 & CA-5: exports and type contracts', () => {
    it('CA-1: exports VALIDATE_AND_FIT_NODE_NAME, GAP_REASONS, and matches LangGraph contracts', () => {
      expect(VALIDATE_AND_FIT_NODE_NAME).toBe('validate_and_fit');
      expect(GAP_REASONS).toHaveLength(8);
      expect(new Set(GAP_REASONS)).toEqual(
        new Set([
          'all_tracks_explicit',
          'all_tracks_excluded_artist',
          'all_tracks_unknown_duration',
          'all_tracks_filtered',
          'no_resolved_tracks',
          'insufficient_tracks',
          'insufficient_duration',
          'duration_exceeds_target',
        ]),
      );

      expectTypeOf<GapReason>().toEqualTypeOf<
        | 'all_tracks_explicit'
        | 'all_tracks_excluded_artist'
        | 'all_tracks_unknown_duration'
        | 'all_tracks_filtered'
        | 'no_resolved_tracks'
        | 'insufficient_tracks'
        | 'insufficient_duration'
        | 'duration_exceeds_target'
      >();

      expectTypeOf<FilterTracksResult['rejectedUnknownDurationCount']>().toEqualTypeOf<number>();

      expectTypeOf<FilterRejectionSummary>().toExtend<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
        rejectedUnknownDurationCount?: number;
      }>();
      expectTypeOf<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
      }>().toExtend<FilterRejectionSummary>();
      expectTypeOf<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
        rejectedUnknownDurationCount: number;
      }>().toExtend<FilterRejectionSummary>();

      expectTypeOf<TrackSelectorFn>().toEqualTypeOf<
        (
          eligibleTracks: readonly ResolvedCatalogTrack[],
          constraints: ParsedConstraints | null,
          filterSummary: FilterRejectionSummary,
        ) => TrackSelectionResult
      >();

      expectTypeOf<ValidateAndFitNodeOptions>().toEqualTypeOf<{
        selectTracks?: TrackSelectorFn;
        now?: () => number;
        metrics?: PipelineMetricsRecorder;
      }>();

      expectTypeOf<ValidateAndFitResult>().toEqualTypeOf<{
        validatedTracks: ResolvedCatalogTrack[];
        rejectedTracks: ResolvedCatalogTrack[];
        gapReport: PlaylistGapReport;
      }>();

      expectTypeOf<ValidateAndFitResult>().toExtend<PlaylistGraphUpdateType>();
      expectTypeOf<ValidateAndFitNodeFn>().toEqualTypeOf<
        (state: ValidateAndFitInput) => ValidateAndFitResult
      >();
      expectTypeOf<PlaylistGraphStateType>().toExtend<ValidateAndFitInput>();

      expectTypeOf(filterEligibleTracks).toEqualTypeOf<
        (
          resolvedTracks: readonly ResolvedCatalogTrack[],
          constraints: ParsedConstraints | null,
        ) => FilterTracksResult
      >();
      expectTypeOf(selectTracksByCount).toEqualTypeOf<
        (
          eligibleTracks: readonly ResolvedCatalogTrack[],
          constraints: ParsedConstraints | null,
          filterSummary?: FilterRejectionSummary,
        ) => TrackSelectionResult
      >();
      expectTypeOf(validateAndFit).toEqualTypeOf<
        (state: ValidateAndFitInput, options?: ValidateAndFitNodeOptions) => ValidateAndFitResult
      >();
      expectTypeOf(createValidateAndFitNode).toEqualTypeOf<
        (options?: ValidateAndFitNodeOptions) => ValidateAndFitNodeFn
      >();
    });
  });

  describe('CA-1: purity, determinism, and immutability', () => {
    it('CA-1: runs synchronously with zero fetch I/O, never mutates frozen inputs, and returns identical fresh results', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('Unexpected network call in pure validate_and_fit node');
      });

      const frozenState = deepFreeze<ValidateAndFitInput>({
        resolvedTracks: [
          FIXTURE_DAFT_PUNK,
          FIXTURE_KENDRICK_EXPLICIT,
          FIXTURE_TAME_IMPALA,
          FIXTURE_DRAKE,
          FIXTURE_SODA_STEREO,
        ],
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetTrackCount: 3,
        }),
      });

      const node = createValidateAndFitNode();
      const firstResult = validateAndFit(frozenState);
      const secondResult = node(frozenState);
      const filterResult = filterEligibleTracks(
        frozenState.resolvedTracks,
        frozenState.constraints,
      );
      const selectResult = selectTracksByCount(
        filterResult.eligibleTracks,
        frozenState.constraints,
        {
          rejectedExplicitCount: filterResult.rejectedExplicitCount,
          rejectedExcludedArtistCount: filterResult.rejectedExcludedArtistCount,
        },
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(firstResult).not.toBeInstanceOf(Promise);
      expect(secondResult).not.toBeInstanceOf(Promise);
      expect(secondResult).toEqual(firstResult);
      expect(secondResult.validatedTracks).not.toBe(firstResult.validatedTracks);
      expect(secondResult.rejectedTracks).not.toBe(firstResult.rejectedTracks);
      expect(firstResult.validatedTracks).not.toBe(frozenState.resolvedTracks);
      expect(selectResult.selectedTracks).toEqual(firstResult.validatedTracks);
      expect(selectResult.gapReport).toEqual(firstResult.gapReport);
    });
  });

  describe('CA-2 & CA-5: explicit lyrics filter', () => {
    it('CA-2: rejects every explicit track when allowExplicit is false while preserving order', () => {
      const resolvedTracks = [
        FIXTURE_DAFT_PUNK,
        FIXTURE_KENDRICK_EXPLICIT,
        FIXTURE_TAME_IMPALA,
        FIXTURE_DR_DRE_EXPLICIT,
        FIXTURE_KENDRICK_CLEAN,
      ];

      const result = validateAndFit({
        resolvedTracks,
        constraints: createConstraints({ allowExplicit: false, targetTrackCount: 3 }),
      });

      expect(result.validatedTracks).toEqual([
        FIXTURE_DAFT_PUNK,
        FIXTURE_TAME_IMPALA,
        FIXTURE_KENDRICK_CLEAN,
      ]);
      expect(result.validatedTracks.every((track) => !track.explicit)).toBe(true);
      expect(result.rejectedTracks).toEqual([FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DR_DRE_EXPLICIT]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in result.gapReport).toBe(false);
    });

    it('CA-5: handles all-explicit pools without throwing in targetTrackCount and default modes', () => {
      const allExplicit = [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DR_DRE_EXPLICIT];

      const withTarget = validateAndFit({
        resolvedTracks: allExplicit,
        constraints: createConstraints({ allowExplicit: false, targetTrackCount: 5 }),
      });

      expect(withTarget.validatedTracks).toEqual([]);
      expect(withTarget.rejectedTracks).toEqual(allExplicit);
      expect(withTarget.gapReport).toEqual({
        satisfied: false,
        missingTracks: 5,
        missingDurationSec: 0,
        reason: 'all_tracks_explicit',
      });

      const withDefault = validateAndFit({
        resolvedTracks: allExplicit,
        constraints: createConstraints({ allowExplicit: false }),
      });

      expect(withDefault.validatedTracks).toEqual([]);
      expect(withDefault.rejectedTracks).toEqual(allExplicit);
      expect(withDefault.gapReport).toEqual({
        satisfied: false,
        missingTracks: DEFAULT_MIN_TRACKS,
        missingDurationSec: 0,
        reason: 'all_tracks_explicit',
      });
    });

    it('CA-2: keeps explicit tracks eligible when allowExplicit is true', () => {
      const resolvedTracks = [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DR_DRE_EXPLICIT];

      const result = validateAndFit({
        resolvedTracks,
        constraints: createConstraints({ allowExplicit: true, targetTrackCount: 2 }),
      });

      expect(result.validatedTracks).toEqual(resolvedTracks);
      expect(result.rejectedTracks).toEqual([]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in result.gapReport).toBe(false);
    });
  });

  describe('CA-2: excludedArtists filter', () => {
    it('CA-2: excludes matching artists across casing, accents, The prefix, collaborations, and feat/ft/with credits', () => {
      const symbolArtist = createTrack({
        isrc: 'ZZSYM0000001',
        deezerTrackId: '90001',
        artist: '!!!',
        title: 'All My Heroes Are Weirdos',
      });
      const multiFeatArtist = createTrack({
        isrc: 'ZZFEAT000002',
        deezerTrackId: '90002',
        artist: 'Metro Boomin [featuring Drake & Travis Scott]',
        title: 'Trance',
      });
      const plusCollab = createTrack({
        isrc: 'ZZCOL0000003',
        deezerTrackId: '90003',
        artist: 'Daft Punk + Pharrell Williams',
        title: 'Gust of Wind',
      });
      const tylerTheCreator = createTrack({
        isrc: 'USTYL0000004',
        deezerTrackId: '90004',
        artist: 'Tyler, The Creator',
        title: 'EARFQUAKE',
      });

      const result = filterEligibleTracks(
        [
          FIXTURE_SODA_STEREO,
          FIXTURE_THE_WEEKND,
          FIXTURE_FUTURE_AND_DRAKE,
          FIXTURE_FUTURE_FEAT_DRAKE,
          FIXTURE_FUTURE_FT_DRAKE,
          FIXTURE_FUTURE_WITH_DRAKE,
          multiFeatArtist,
          plusCollab,
          tylerTheCreator,
          symbolArtist,
          FIXTURE_TAME_IMPALA,
        ],
        createConstraints({
          allowExplicit: true,
          excludedArtists: [
            '   ',
            '',
            'soda stéreo',
            'Weeknd',
            'Drake',
            'Pharrell Williams',
            'Tyler, The Creator',
            '!!!',
          ],
        }),
      );

      expect(result.eligibleTracks).toEqual([FIXTURE_TAME_IMPALA]);
      expect(result.rejectedTracks).toEqual([
        FIXTURE_SODA_STEREO,
        FIXTURE_THE_WEEKND,
        FIXTURE_FUTURE_AND_DRAKE,
        FIXTURE_FUTURE_FEAT_DRAKE,
        FIXTURE_FUTURE_FT_DRAKE,
        FIXTURE_FUTURE_WITH_DRAKE,
        multiFeatArtist,
        plusCollab,
        tylerTheCreator,
        symbolArtist,
      ]);
      expect(result.rejectedExplicitCount).toBe(0);
      expect(result.rejectedExcludedArtistCount).toBe(10);
    });

    it('CA-2: avoids substring false positives for Nick Drake and Tyler', () => {
      const tylerTrack = createTrack({
        isrc: 'ZZTYL0000010',
        deezerTrackId: '90010',
        artist: 'Tyler',
        title: 'Different Artist Track',
      });

      const result = validateAndFit({
        resolvedTracks: [FIXTURE_DRAKE, FIXTURE_NICK_DRAKE, tylerTrack],
        constraints: createConstraints({
          allowExplicit: true,
          excludedArtists: ['Drake', 'Tyler, The Creator', '   '],
          targetTrackCount: 2,
        }),
      });

      expect(result.validatedTracks).toEqual([FIXTURE_NICK_DRAKE, tylerTrack]);
      expect(result.rejectedTracks).toEqual([FIXTURE_DRAKE]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-2: rejects a track violating both rules only once while counting both reasons', () => {
      const explicitDrake = createTrack({
        isrc: 'USCM51800099',
        deezerTrackId: '454203899',
        artist: 'Drake',
        title: 'Nonstop',
        explicit: true,
      });

      const filtered = filterEligibleTracks(
        [FIXTURE_DAFT_PUNK, explicitDrake, FIXTURE_TAME_IMPALA],
        createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
        }),
      );

      expect(filtered.eligibleTracks).toEqual([FIXTURE_DAFT_PUNK, FIXTURE_TAME_IMPALA]);
      expect(filtered.rejectedTracks).toEqual([explicitDrake]);
      expect(filtered.rejectedExplicitCount).toBe(1);
      expect(filtered.rejectedExcludedArtistCount).toBe(1);
    });

    it('CA-4: reports all_tracks_excluded_artist and all_tracks_filtered accurately', () => {
      const onlyExcluded = validateAndFit({
        resolvedTracks: [FIXTURE_DRAKE, FIXTURE_FUTURE_AND_DRAKE],
        constraints: createConstraints({
          allowExplicit: true,
          excludedArtists: ['Drake'],
          targetTrackCount: 2,
        }),
      });

      expect(onlyExcluded.validatedTracks).toEqual([]);
      expect(onlyExcluded.rejectedTracks).toEqual([FIXTURE_DRAKE, FIXTURE_FUTURE_AND_DRAKE]);
      expect(onlyExcluded.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'all_tracks_excluded_artist',
      });

      const mixedFiltered = validateAndFit({
        resolvedTracks: [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DRAKE],
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetTrackCount: 2,
        }),
      });

      expect(mixedFiltered.validatedTracks).toEqual([]);
      expect(mixedFiltered.rejectedTracks).toEqual([FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DRAKE]);
      expect(mixedFiltered.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'all_tracks_filtered',
      });

      const doubleInfractionOnly = validateAndFit({
        resolvedTracks: [{ ...FIXTURE_DRAKE, explicit: true }],
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetTrackCount: 1,
        }),
      });

      expect(doubleInfractionOnly.validatedTracks).toEqual([]);
      expect(doubleInfractionOnly.rejectedTracks).toHaveLength(1);
      expect(doubleInfractionOnly.gapReport).toEqual({
        satisfied: false,
        missingTracks: 1,
        missingDurationSec: 0,
        reason: 'all_tracks_filtered',
      });
    });

    it('CA-1 & CA-2: rejects excluded guest artists credited in track.title while preserving false positives', () => {
      const featBruno = createTrack({
        isrc: 'ZZTTL0000001',
        deezerTrackId: '91001',
        artist: 'Alba',
        title: 'Luz (feat. Bruno)',
      });
      const ftBruno = createTrack({
        isrc: 'ZZTTL0000002',
        deezerTrackId: '91002',
        artist: 'Alba',
        title: 'Luz (ft. Bruno)',
      });
      const bracketFtBruno = createTrack({
        isrc: 'ZZTTL0000003',
        deezerTrackId: '91003',
        artist: 'Alba',
        title: 'Luz [ft. Bruno]',
      });
      const multiFeatBruno = createTrack({
        isrc: 'ZZTTL0000004',
        deezerTrackId: '91004',
        artist: 'Alba',
        title: 'Luz (feat. Carla & Bruno)',
      });
      const accentedSofia = createTrack({
        isrc: 'ZZTTL0000005',
        deezerTrackId: '91005',
        artist: 'Alba',
        title: 'Luz (feat. Sofía & Diego)',
      });
      const unaccentedRosalia = createTrack({
        isrc: 'ZZTTL0000006',
        deezerTrackId: '91006',
        artist: 'Alba',
        title: 'Luz (ft. Rosalia)',
      });
      const inlineWithEdition = createTrack({
        isrc: 'ZZTTL0000007',
        deezerTrackId: '91007',
        artist: 'Alba',
        title: 'Luz feat. Bruno - Radio Edit',
      });
      const spanishMultiInline = createTrack({
        isrc: 'ZZTTL0000008',
        deezerTrackId: '91008',
        artist: 'Alba',
        title: 'Luz feat. Carla, Bruno y Diego',
      });
      const bracketRemaster = createTrack({
        isrc: 'ZZTTL0000009',
        deezerTrackId: '91009',
        artist: 'Alba',
        title: 'Luz (feat. Bruno) (2020 Remaster)',
      });

      const titleMention = createTrack({
        isrc: 'ZZTTL0000010',
        deezerTrackId: '91010',
        artist: 'Alba',
        title: 'Canción para Bruno',
      });
      const titleExactName = createTrack({
        isrc: 'ZZTTL0000011',
        deezerTrackId: '91011',
        artist: 'Alba',
        title: 'Bruno',
      });
      const titleWalkingWith = createTrack({
        isrc: 'ZZTTL0000012',
        deezerTrackId: '91012',
        artist: 'Alba',
        title: 'Walking with Bruno',
      });
      const brunoMars = createTrack({
        isrc: 'ZZTTL0000013',
        deezerTrackId: '91013',
        artist: 'Alba',
        title: 'Luz (feat. Bruno Mars)',
      });
      const stayWithMe = createTrack({
        isrc: 'ZZTTL0000014',
        deezerTrackId: '91014',
        artist: 'Alba',
        title: 'Stay (With Me)',
      });
      const defeatBruno = createTrack({
        isrc: 'ZZTTL0000015',
        deezerTrackId: '91015',
        artist: 'Alba',
        title: 'Defeat Bruno',
      });

      const constraints = createConstraints({
        allowExplicit: true,
        excludedArtists: ['Bruno', 'Sofia', 'Rosalía'],
      });

      const rejected = [
        featBruno,
        ftBruno,
        bracketFtBruno,
        multiFeatBruno,
        accentedSofia,
        unaccentedRosalia,
        inlineWithEdition,
        spanishMultiInline,
        bracketRemaster,
      ];
      const eligible = [
        titleMention,
        titleExactName,
        titleWalkingWith,
        brunoMars,
        stayWithMe,
        defeatBruno,
      ];

      const filtered = filterEligibleTracks([...rejected, ...eligible], constraints);

      expect(filtered.eligibleTracks).toEqual(eligible);
      expect(filtered.rejectedTracks).toEqual(rejected);
      expect(filtered.rejectedExplicitCount).toBe(0);
      expect(filtered.rejectedExcludedArtistCount).toBe(rejected.length);

      const fitted = validateAndFit({
        resolvedTracks: [...rejected, ...eligible],
        constraints: createConstraints({
          allowExplicit: true,
          excludedArtists: ['Bruno', 'Sofia', 'Rosalía'],
          targetTrackCount: eligible.length,
        }),
      });

      expect(fitted.validatedTracks).toEqual(eligible);
      expect(fitted.rejectedTracks).toEqual(rejected);
      expect(fitted.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const allExcludedByTitle = validateAndFit({
        resolvedTracks: [featBruno, ftBruno],
        constraints: createConstraints({
          allowExplicit: true,
          excludedArtists: ['Bruno'],
          targetTrackCount: 2,
        }),
      });

      expect(allExcludedByTitle.validatedTracks).toEqual([]);
      expect(allExcludedByTitle.rejectedTracks).toEqual([featBruno, ftBruno]);
      expect(allExcludedByTitle.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'all_tracks_excluded_artist',
      });
    });
  });

  describe('CA-2: preservation of tracks without preview, cover, or ISRC', () => {
    it('CA-2: keeps eligible tracks with null previewUrl, coverUrl, and isrc in validatedTracks', () => {
      const result = validateAndFit({
        resolvedTracks: [FIXTURE_DAFT_PUNK, FIXTURE_KHRUANGBIN_NO_PREVIEW],
        constraints: createConstraints({
          allowExplicit: false,
          targetTrackCount: 2,
        }),
      });

      expect(result.validatedTracks).toEqual([FIXTURE_DAFT_PUNK, FIXTURE_KHRUANGBIN_NO_PREVIEW]);
      expect(result.rejectedTracks).toEqual([]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });
  });

  describe('CA-3 & CA-4: targetTrackCount, default 10-15 range, duration-only, and null constraints', () => {
    it('CA-3: truncates surplus eligible tracks beyond targetTrackCount without putting them in rejectedTracks', () => {
      const pool = buildTrackPool(14);

      const result = validateAndFit({
        resolvedTracks: pool,
        constraints: createConstraints({ targetTrackCount: 10 }),
      });

      expect(result.validatedTracks).toEqual(pool.slice(0, 10));
      expect(result.rejectedTracks).toEqual([]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in result.gapReport).toBe(false);
    });

    it('CA-3: accepts exact boundary targetTrackCount values (1, 10, 50)', () => {
      for (const target of [MIN_TARGET_TRACK_COUNT, 10, MAX_TARGET_TRACK_COUNT]) {
        const pool = buildTrackPool(target);
        const result = validateAndFit({
          resolvedTracks: pool,
          constraints: createConstraints({ targetTrackCount: target }),
        });

        expect(result.validatedTracks).toHaveLength(target);
        expect(result.rejectedTracks).toEqual([]);
        expect(result.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        expect('reason' in result.gapReport).toBe(false);
      }
    });

    it('CA-4: reports exact missingTracks when pool is smaller than targetTrackCount', () => {
      const pool = buildTrackPool(7);

      const result = validateAndFit({
        resolvedTracks: pool,
        constraints: createConstraints({ targetTrackCount: 10 }),
      });

      expect(result.validatedTracks).toEqual(pool);
      expect(result.rejectedTracks).toEqual([]);
      expect(result.gapReport).toEqual({
        satisfied: false,
        missingTracks: 3,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });
    });

    it('CA-3: honors targetTrackCount when targetDurationSec is also specified', () => {
      const pool = buildTrackPool(12);

      const result = validateAndFit({
        resolvedTracks: pool,
        constraints: createConstraints({ targetTrackCount: 8, targetDurationSec: 1800 }),
      });

      expect(result.validatedTracks).toEqual(pool.slice(0, 8));
      expect(result.rejectedTracks).toEqual([]);
      expect(result.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-3 & CA-4: enforces default 10-15 range across exact boundaries (9, 10, 12, 15, 21)', () => {
      const constraints = createConstraints();

      const nine = validateAndFit({ resolvedTracks: buildTrackPool(9), constraints });
      expect(nine.validatedTracks).toHaveLength(9);
      expect(nine.rejectedTracks).toEqual([]);
      expect(nine.gapReport).toEqual({
        satisfied: false,
        missingTracks: 1,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });

      for (const size of [DEFAULT_MIN_TRACKS, 12, DEFAULT_MAX_TRACKS]) {
        const result = validateAndFit({ resolvedTracks: buildTrackPool(size), constraints });
        expect(result.validatedTracks).toHaveLength(size);
        expect(result.rejectedTracks).toEqual([]);
        expect(result.gapReport).toEqual({
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        });
        expect('reason' in result.gapReport).toBe(false);
      }

      const twentyOnePool = buildTrackPool(21);
      const twentyOne = validateAndFit({ resolvedTracks: twentyOnePool, constraints });
      expect(twentyOne.validatedTracks).toEqual(twentyOnePool.slice(0, DEFAULT_MAX_TRACKS));
      expect(twentyOne.rejectedTracks).toEqual([]);
      expect(twentyOne.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-1 & CA-2: fits duration-only mode within ±5% by default and reports exact missingDurationSec or overshoot', () => {
      const exactPool = [
        createTrack({ isrc: 'ZZFIT0000001', deezerTrackId: '7001', durationSec: 300 }),
        createTrack({ isrc: 'ZZFIT0000002', deezerTrackId: '7002', durationSec: 300 }),
        createTrack({ isrc: 'ZZFIT0000003', deezerTrackId: '7003', durationSec: 400 }),
        createTrack({ isrc: 'ZZFIT0000004', deezerTrackId: '7004', durationSec: 200 }),
      ];

      const satisfied = validateAndFit({
        resolvedTracks: exactPool,
        constraints: createConstraints({ targetDurationSec: 1000 }),
      });

      expect(satisfied.validatedTracks).toEqual(exactPool.slice(0, 3));
      expect(satisfied.rejectedTracks).toEqual([]);
      expect(satisfied.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect('reason' in satisfied.gapReport).toBe(false);

      const insufficientPool = [
        createTrack({ isrc: 'ZZINS0000001', deezerTrackId: '7011', durationSec: 300 }),
        createTrack({ isrc: 'ZZINS0000002', deezerTrackId: '7012', durationSec: 250 }),
        createTrack({ isrc: 'ZZINS0000003', deezerTrackId: '7013', durationSec: 200 }),
      ];

      const insufficient = validateAndFit({
        resolvedTracks: insufficientPool,
        constraints: createConstraints({ targetDurationSec: 1000 }),
      });

      expect(insufficient.validatedTracks).toEqual(insufficientPool);
      expect(insufficient.rejectedTracks).toEqual([]);
      expect(insufficient.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 250,
        reason: 'insufficient_duration',
      });

      const shortOvershoot = createTrack({
        isrc: 'ZZOVR0000001',
        deezerTrackId: '7021',
        durationSec: 1100,
      });
      const longOvershoot = createTrack({
        isrc: 'ZZOVR0000002',
        deezerTrackId: '7022',
        durationSec: 1200,
      });

      const overshoot = validateAndFit({
        resolvedTracks: [longOvershoot, shortOvershoot],
        constraints: createConstraints({ targetDurationSec: 1000 }),
      });

      expect(overshoot.validatedTracks).toEqual([shortOvershoot]);
      expect(overshoot.rejectedTracks).toEqual([]);
      expect(overshoot.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 0,
        reason: 'duration_exceeds_target',
      });

      const empty = validateAndFit({
        resolvedTracks: [],
        constraints: createConstraints({ targetDurationSec: 2700 }),
      });

      expect(empty.validatedTracks).toEqual([]);
      expect(empty.rejectedTracks).toEqual([]);
      expect(empty.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 2700,
        reason: 'no_resolved_tracks',
      });

      const allExplicit = validateAndFit({
        resolvedTracks: [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DR_DRE_EXPLICIT],
        constraints: createConstraints({ allowExplicit: false, targetDurationSec: 2700 }),
      });

      expect(allExplicit.validatedTracks).toEqual([]);
      expect(allExplicit.rejectedTracks).toEqual([
        FIXTURE_KENDRICK_EXPLICIT,
        FIXTURE_DR_DRE_EXPLICIT,
      ]);
      expect(allExplicit.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 2700,
        reason: 'all_tracks_explicit',
      });
    });

    it('CA-3 & CA-4: keeps selectTracksByCount preserving all eligible tracks in duration-only mode', () => {
      const pool = buildTrackPool(22);

      const satisfied = selectTracksByCount(pool, createConstraints({ targetDurationSec: 5400 }));
      expect(satisfied).toEqual({
        selectedTracks: pool,
        gapReport: {
          satisfied: true,
          missingTracks: 0,
          missingDurationSec: 0,
        },
      });
      expect('reason' in satisfied.gapReport).toBe(false);

      const empty = selectTracksByCount([], createConstraints({ targetDurationSec: 2700 }));
      expect(empty).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 1,
          missingDurationSec: 0,
          reason: 'no_resolved_tracks',
        },
      });

      const allExplicit = selectTracksByCount(
        [],
        createConstraints({ allowExplicit: false, targetDurationSec: 2700 }),
        { rejectedExplicitCount: 2, rejectedExcludedArtistCount: 0 },
      );
      expect(allExplicit).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 1,
          missingDurationSec: 0,
          reason: 'all_tracks_explicit',
        },
      });
    });

    it('CA-1 & CA-4: applies hard filters before fitting ±5% duration and popularityBalance without breaking constraints', () => {
      const explicitHit = createTrack({
        isrc: 'ZZCMP0000001',
        deezerTrackId: '8001',
        artist: 'Kendrick Lamar',
        title: 'Explicit Hit',
        durationSec: 300,
        explicit: true,
        popularityRank: 990000,
      });
      const excludedCollab = createTrack({
        isrc: 'ZZCMP0000002',
        deezerTrackId: '8002',
        artist: 'Future feat. Drake',
        title: 'Excluded Collab',
        durationSec: 300,
        explicit: false,
        popularityRank: 980000,
      });
      const discoveryA = createTrack({
        isrc: 'ZZCMP0000003',
        deezerTrackId: '8003',
        artist: 'Men I Trust',
        title: 'Show Me How',
        durationSec: 300,
        explicit: false,
        popularityRank: 150000,
      });
      const hitA = createTrack({
        isrc: 'ZZCMP0000004',
        deezerTrackId: '8004',
        artist: 'Daft Punk',
        title: 'Get Lucky',
        durationSec: 300,
        explicit: false,
        popularityRank: 920000,
      });
      const discoveryB = createTrack({
        isrc: 'ZZCMP0000005',
        deezerTrackId: '8005',
        artist: 'Crumb',
        title: 'Locket',
        durationSec: 300,
        explicit: false,
        popularityRank: 120000,
      });
      const hitB = createTrack({
        isrc: 'ZZCMP0000006',
        deezerTrackId: '8006',
        artist: 'The Weeknd',
        title: 'Starboy',
        durationSec: 300,
        explicit: false,
        popularityRank: 900000,
      });

      const resolvedTracks = [explicitHit, excludedCollab, discoveryA, hitA, discoveryB, hitB];

      const hitsResult = validateAndFit({
        resolvedTracks,
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetDurationSec: 600,
          popularityBalance: 'hits',
        }),
      });

      expect(hitsResult.validatedTracks).toEqual([hitA, hitB]);
      expect(hitsResult.rejectedTracks).toEqual([explicitHit, excludedCollab]);
      expect(hitsResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const discoveryResult = validateAndFit({
        resolvedTracks,
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetDurationSec: 600,
          popularityBalance: 'discovery',
        }),
      });

      expect(discoveryResult.validatedTracks).toEqual([discoveryA, discoveryB]);
      expect(discoveryResult.rejectedTracks).toEqual([explicitHit, excludedCollab]);
      expect(discoveryResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const discoveryLong = createTrack({
        isrc: 'ZZCMP0000007',
        deezerTrackId: '8007',
        artist: 'Parcels',
        title: 'Tieduprightnow (Long)',
        durationSec: 400,
        explicit: false,
        popularityRank: 100000,
      });

      const constrainedByDuration = validateAndFit({
        resolvedTracks: [discoveryLong, hitA, hitB],
        constraints: createConstraints({
          allowExplicit: false,
          targetDurationSec: 600,
          popularityBalance: 'discovery',
        }),
      });

      expect(constrainedByDuration.validatedTracks).toEqual([hitA, hitB]);
      expect(constrainedByDuration.rejectedTracks).toEqual([]);
      expect(constrainedByDuration.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-4: picks closest duration subset in combined mode and honors popularityBalance on default 10-15 surplus', () => {
      const combinedPool = [
        createTrack({ isrc: 'ZZCMB0000001', deezerTrackId: '8101', durationSec: 150 }),
        createTrack({ isrc: 'ZZCMB0000002', deezerTrackId: '8102', durationSec: 150 }),
        createTrack({ isrc: 'ZZCMB0000003', deezerTrackId: '8103', durationSec: 300 }),
        createTrack({ isrc: 'ZZCMB0000004', deezerTrackId: '8104', durationSec: 300 }),
      ];

      const combinedResult = validateAndFit({
        resolvedTracks: combinedPool,
        constraints: createConstraints({
          targetTrackCount: 2,
          targetDurationSec: 600,
        }),
      });

      expect(combinedResult.validatedTracks).toEqual(combinedPool.slice(2, 4));
      expect(combinedResult.rejectedTracks).toEqual([]);
      expect(combinedResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const rankedPool = Array.from({ length: 18 }, (_, index) =>
        createTrack({
          isrc: `ZZRNK00000${String(index + 1).padStart(2, '0')}`,
          deezerTrackId: `820${index + 1}`,
          popularityRank: index < 15 ? 100000 + index * 1000 : 900000 + (index - 15) * 1000,
        }),
      );

      const hitsDefault = validateAndFit({
        resolvedTracks: rankedPool,
        constraints: createConstraints({ popularityBalance: 'hits' }),
      });

      expect(hitsDefault.validatedTracks).toEqual(rankedPool.slice(3, 18));
      expect(hitsDefault.rejectedTracks).toEqual([]);
      expect(hitsDefault.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
    });

    it('CA-4: reports no_resolved_tracks with exact missingTracks when resolvedTracks is empty', () => {
      const withTarget = validateAndFit({
        resolvedTracks: [],
        constraints: createConstraints({ targetTrackCount: 6 }),
      });
      expect(withTarget).toEqual({
        validatedTracks: [],
        rejectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 6,
          missingDurationSec: 0,
          reason: 'no_resolved_tracks',
        },
      });

      const withDefault = validateAndFit({
        resolvedTracks: [],
        constraints: createConstraints(),
      });
      expect(withDefault.gapReport).toEqual({
        satisfied: false,
        missingTracks: DEFAULT_MIN_TRACKS,
        missingDurationSec: 0,
        reason: 'no_resolved_tracks',
      });

      const directSelect = selectTracksByCount([], null);
      expect(directSelect).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: DEFAULT_MIN_TRACKS,
          missingDurationSec: 0,
          reason: 'no_resolved_tracks',
        },
      });
    });

    it('CA-3: falls back deterministically to allowExplicit true and default 10-15 when constraints is null', () => {
      const poolWithExplicit = [
        FIXTURE_KENDRICK_EXPLICIT,
        FIXTURE_DR_DRE_EXPLICIT,
        ...buildTrackPool(16),
      ];

      const capped = validateAndFit({
        resolvedTracks: poolWithExplicit,
        constraints: null,
      });

      expect(capped.validatedTracks).toEqual(poolWithExplicit.slice(0, DEFAULT_MAX_TRACKS));
      expect(capped.rejectedTracks).toEqual([]);
      expect(capped.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const short = validateAndFit({
        resolvedTracks: buildTrackPool(9, true),
        constraints: null,
      });

      expect(short.validatedTracks).toHaveLength(9);
      expect(short.rejectedTracks).toEqual([]);
      expect(short.gapReport).toEqual({
        satisfied: false,
        missingTracks: 1,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });
    });
  });

  describe('CA-5: custom options.selectTracks seam', () => {
    it('CA-5: delegates eligible tracks, constraints, and filterSummary to options.selectTracks', () => {
      const customGapReport: PlaylistGapReport = {
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 180,
        reason: 'insufficient_tracks',
      };
      const selectTracks = vi.fn<TrackSelectorFn>((eligibleTracks) => ({
        selectedTracks: eligibleTracks.slice(-1),
        gapReport: customGapReport,
      }));
      const constraints = createConstraints({
        allowExplicit: false,
        excludedArtists: ['Drake'],
        targetDurationSec: 1800,
      });

      const node = createValidateAndFitNode({ selectTracks });
      const result = node({
        resolvedTracks: [
          FIXTURE_DAFT_PUNK,
          FIXTURE_KENDRICK_EXPLICIT,
          FIXTURE_DRAKE,
          FIXTURE_TAME_IMPALA,
        ],
        constraints,
      });

      expect(selectTracks).toHaveBeenCalledTimes(1);
      expect(selectTracks).toHaveBeenCalledWith(
        [FIXTURE_DAFT_PUNK, FIXTURE_TAME_IMPALA],
        constraints,
        {
          rejectedExplicitCount: 1,
          rejectedExcludedArtistCount: 1,
          rejectedUnknownDurationCount: 0,
        },
      );
      expect(result).toEqual({
        validatedTracks: [FIXTURE_TAME_IMPALA],
        rejectedTracks: [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_DRAKE],
        gapReport: customGapReport,
      });
    });
  });

  describe('CA-3: zero-duration (unknown_duration) track rejection', () => {
    it('CA-3: rejects tracks with durationSec <= 0 or non-finite values in filterEligibleTracks', () => {
      const zeroTrack = createTrack({
        isrc: 'ZZDUR0000001',
        deezerTrackId: '95001',
        title: 'Zero Duration',
        durationSec: 0,
      });
      const negativeTrack = createTrack({
        isrc: 'ZZDUR0000002',
        deezerTrackId: '95002',
        title: 'Negative Duration',
        durationSec: -120,
      });
      const nanTrack = createTrack({
        isrc: 'ZZDUR0000003',
        deezerTrackId: '95003',
        title: 'NaN Duration',
        durationSec: Number.NaN,
      });
      const infiniteTrack = createTrack({
        isrc: 'ZZDUR0000004',
        deezerTrackId: '95004',
        title: 'Infinite Duration',
        durationSec: Number.POSITIVE_INFINITY,
      });

      const filtered = filterEligibleTracks(
        [FIXTURE_DAFT_PUNK, zeroTrack, negativeTrack, FIXTURE_TAME_IMPALA, nanTrack, infiniteTrack],
        createConstraints({ allowExplicit: true }),
      );

      expect(filtered.eligibleTracks).toEqual([FIXTURE_DAFT_PUNK, FIXTURE_TAME_IMPALA]);
      expect(filtered.rejectedTracks).toEqual([zeroTrack, negativeTrack, nanTrack, infiniteTrack]);
      expect(filtered.rejectedExplicitCount).toBe(0);
      expect(filtered.rejectedExcludedArtistCount).toBe(0);
      expect(filtered.rejectedUnknownDurationCount).toBe(4);
    });

    it('CA-3: counts each applicable reason once when a zero-duration track is also explicit or excluded', () => {
      const tripleInfraction = createTrack({
        isrc: 'ZZDUR0000010',
        deezerTrackId: '95010',
        artist: 'Drake',
        title: 'Triple Infraction',
        durationSec: 0,
        explicit: true,
      });

      const filtered = filterEligibleTracks(
        [FIXTURE_DAFT_PUNK, tripleInfraction],
        createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
        }),
      );

      expect(filtered.eligibleTracks).toEqual([FIXTURE_DAFT_PUNK]);
      expect(filtered.rejectedTracks).toEqual([tripleInfraction]);
      expect(filtered.rejectedExplicitCount).toBe(1);
      expect(filtered.rejectedExcludedArtistCount).toBe(1);
      expect(filtered.rejectedUnknownDurationCount).toBe(1);

      const onlyTriple = validateAndFit({
        resolvedTracks: [tripleInfraction],
        constraints: createConstraints({
          allowExplicit: false,
          excludedArtists: ['Drake'],
          targetTrackCount: 1,
        }),
      });
      expect(onlyTriple.validatedTracks).toEqual([]);
      expect(onlyTriple.rejectedTracks).toEqual([tripleInfraction]);
      expect(onlyTriple.gapReport.reason).toBe('all_tracks_filtered');
    });

    it('CA-3: returns all_tracks_unknown_duration when every resolved track has durationSec <= 0', () => {
      const allZero = [
        createTrack({ isrc: 'ZZDUR0000021', deezerTrackId: '95021', durationSec: 0 }),
        createTrack({ isrc: 'ZZDUR0000022', deezerTrackId: '95022', durationSec: -10 }),
      ];

      const countMode = validateAndFit({
        resolvedTracks: allZero,
        constraints: createConstraints({ targetTrackCount: 5 }),
      });
      expect(countMode.validatedTracks).toEqual([]);
      expect(countMode.rejectedTracks).toEqual(allZero);
      expect(countMode.gapReport).toEqual({
        satisfied: false,
        missingTracks: 5,
        missingDurationSec: 0,
        reason: 'all_tracks_unknown_duration',
      });

      const defaultMode = validateAndFit({
        resolvedTracks: allZero,
        constraints: createConstraints(),
      });
      expect(defaultMode.validatedTracks).toEqual([]);
      expect(defaultMode.rejectedTracks).toEqual(allZero);
      expect(defaultMode.gapReport).toEqual({
        satisfied: false,
        missingTracks: DEFAULT_MIN_TRACKS,
        missingDurationSec: 0,
        reason: 'all_tracks_unknown_duration',
      });

      const durationMode = validateAndFit({
        resolvedTracks: allZero,
        constraints: createConstraints({ targetDurationSec: 1800 }),
      });
      expect(durationMode.validatedTracks).toEqual([]);
      expect(durationMode.rejectedTracks).toEqual(allZero);
      expect(durationMode.gapReport).toEqual({
        satisfied: false,
        missingTracks: 0,
        missingDurationSec: 1800,
        reason: 'all_tracks_unknown_duration',
      });
    });

    it('CA-3: reports all_tracks_filtered when zero-duration coexists with explicit or excluded-artist rejections', () => {
      const zeroTrack = createTrack({
        isrc: 'ZZDUR0000031',
        deezerTrackId: '95031',
        durationSec: 0,
      });

      const withExplicit = validateAndFit({
        resolvedTracks: [zeroTrack, FIXTURE_KENDRICK_EXPLICIT],
        constraints: createConstraints({ allowExplicit: false, targetTrackCount: 2 }),
      });
      expect(withExplicit.validatedTracks).toEqual([]);
      expect(withExplicit.gapReport.reason).toBe('all_tracks_filtered');

      const withExcluded = validateAndFit({
        resolvedTracks: [zeroTrack, FIXTURE_DRAKE],
        constraints: createConstraints({ excludedArtists: ['Drake'], targetTrackCount: 2 }),
      });
      expect(withExcluded.validatedTracks).toEqual([]);
      expect(withExcluded.gapReport.reason).toBe('all_tracks_filtered');
    });

    it('CA-3: defensively excludes zero-duration tracks in direct selectTracksByCount calls', () => {
      const zeroTrack = createTrack({
        isrc: 'ZZDUR0000041',
        deezerTrackId: '95041',
        durationSec: 0,
      });
      const validPool = buildTrackPool(3);

      const countResult = selectTracksByCount(
        [zeroTrack, ...validPool],
        createConstraints({ targetTrackCount: 3 }),
      );
      expect(countResult.selectedTracks).toEqual(validPool);
      expect(countResult.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });

      const allZeroResult = selectTracksByCount(
        [zeroTrack],
        createConstraints({ targetTrackCount: 2 }),
      );
      expect(allZeroResult).toEqual({
        selectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 2,
          missingDurationSec: 0,
          reason: 'all_tracks_unknown_duration',
        },
      });

      const emptyWithSummary = selectTracksByCount([], createConstraints({ targetTrackCount: 2 }), {
        rejectedExplicitCount: 0,
        rejectedExcludedArtistCount: 0,
        rejectedUnknownDurationCount: 3,
      });
      expect(emptyWithSummary.gapReport.reason).toBe('all_tracks_unknown_duration');

      const emptyWithMixedSummary = selectTracksByCount(
        [],
        createConstraints({ targetTrackCount: 2 }),
        {
          rejectedExplicitCount: 1,
          rejectedExcludedArtistCount: 0,
          rejectedUnknownDurationCount: 2,
        },
      );
      expect(emptyWithMixedSummary.gapReport.reason).toBe('all_tracks_filtered');
    });

    it('CA-3: records unknown_duration degradation metric and structured log when createValidateAndFitNode rejects zero-duration tracks', () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const node = createValidateAndFitNode({ metrics });
      const zeroA = createTrack({ isrc: 'ZZDUR0000051', deezerTrackId: '95051', durationSec: 0 });
      const zeroB = createTrack({ isrc: 'ZZDUR0000052', deezerTrackId: '95052', durationSec: -5 });

      const result = runWithRequestContext({ requestId: 'req-ca3-vaf' }, () =>
        node({
          resolvedTracks: [zeroA, FIXTURE_DAFT_PUNK, zeroB],
          constraints: createConstraints({ targetTrackCount: 1 }),
        }),
      );

      expect(result.validatedTracks).toEqual([FIXTURE_DAFT_PUNK]);
      expect(result.rejectedTracks).toEqual([zeroA, zeroB]);
      expect(metrics.snapshot().degradations).toEqual([
        {
          stage: 'validate_and_fit',
          provider: 'deezer',
          reason: 'unknown_duration',
          count: 2,
        },
      ]);

      const parsedLogs = warnSpy.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(parsedLogs).toContainEqual(
        expect.objectContaining({
          stage: 'validate_and_fit',
          provider: 'deezer',
          code: 'UNKNOWN_DURATION',
          count: 2,
          requestId: 'req-ca3-vaf',
        }),
      );
    });

    it('CA-3: omits unknown_duration degradation and marks stage degraded when all tracks are zero-duration', () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const node = createValidateAndFitNode({ metrics });

      node({
        resolvedTracks: [FIXTURE_DAFT_PUNK],
        constraints: createConstraints({ targetTrackCount: 1 }),
      });

      expect(metrics.snapshot().degradations).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();

      const allZeroResult = node({
        resolvedTracks: [
          createTrack({ isrc: 'ZZDUR0000061', deezerTrackId: '95061', durationSec: 0 }),
        ],
        constraints: createConstraints({ targetTrackCount: 1 }),
      });

      expect(allZeroResult.gapReport.reason).toBe('all_tracks_unknown_duration');
      expect(metrics.snapshot().stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'validate_and_fit',
            outcome: 'degraded',
            count: 1,
          }),
        ]),
      );
    });
  });
});
