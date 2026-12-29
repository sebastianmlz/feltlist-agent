import { END, START, StateGraph } from '@langchain/langgraph';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import type { ResolvedCatalogTrack } from '@/catalog';
import type { PipelineMetricsRecorder } from '@/common';
import * as agentBarrel from '../index';
import type {
  DurationAndPopularitySelectionResult,
  DurationBounds,
  DurationFitGapReason,
  DurationFitOptions,
  DurationFitResult,
  FilterRejectionSummary,
  FilterTracksResult,
  FitFilterSummary,
  GapReason,
  TrackSelectionResult,
  TrackSelectorFn,
  ValidateAndFitNodeFn,
  ValidateAndFitNodeOptions,
  ValidateAndFitResult,
} from '../index';
import { MAX_LLM_RETRIES, type ParsedConstraints } from '../schemas';
import {
  PlaylistGraphState,
  type PlaylistGapReport,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from '../state';
import * as durationFitModule from './duration-popularity-fit';
import * as nodeModule from './validate-and-fit.node';

type ValidateAndFitInput = Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>;

interface PassSnapshot {
  validatedTracks: ResolvedCatalogTrack[];
  rejectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport | null;
}

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: false,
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

const FIXTURE_KENDRICK_EXPLICIT = createTrack({
  isrc: 'USUM71703085',
  deezerTrackId: '350171281',
  artist: 'Kendrick Lamar',
  title: 'HUMBLE.',
  album: 'DAMN.',
  durationSec: 177,
  explicit: true,
  popularityRank: 950000,
});

const FIXTURE_KENDRICK_CLEAN = createTrack({
  isrc: 'USUM71703086',
  deezerTrackId: '350171282',
  artist: 'Kendrick Lamar',
  title: 'HUMBLE.',
  album: 'DAMN.',
  durationSec: 177,
  explicit: false,
  popularityRank: 780000,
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

const FIXTURE_FUTURE_AND_DRAKE = createTrack({
  isrc: 'USSM12203871',
  deezerTrackId: '1735756647',
  artist: 'Future & Drake',
  title: 'Wait For U',
  album: 'I NEVER LIKED YOU',
  durationSec: 190,
  explicit: false,
});

function buildCleanPool(count: number): ResolvedCatalogTrack[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    return createTrack({
      isrc: `ZZTST26${String(number).padStart(5, '0')}`,
      deezerTrackId: `2000${number}`,
      artist: `Artist ${number}`,
      title: `Track ${number}`,
      album: `Album ${number}`,
      durationSec: 210 + (index % 4) * 15,
      explicit: false,
    });
  });
}

describe('validate_and_fit barrel exports and StateGraph offline integration', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline validate_and_fit integration');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function compileTestGraph(options: {
    onFillGaps?: (state: PlaylistGraphStateType) => PlaylistGraphUpdateType;
    onAssemble?: (state: PlaylistGraphStateType) => PlaylistGraphUpdateType;
  }) {
    const nodeName = agentBarrel.VALIDATE_AND_FIT_NODE_NAME;
    const validateNode = agentBarrel.createValidateAndFitNode();
    const fillGapsNode = vi.fn((state: PlaylistGraphStateType): PlaylistGraphUpdateType => {
      return options.onFillGaps ? options.onFillGaps(state) : { retryCount: state.retryCount + 1 };
    });
    const assembleNode = vi.fn((state: PlaylistGraphStateType): PlaylistGraphUpdateType => {
      return options.onAssemble ? options.onAssemble(state) : {};
    });

    const graph = new StateGraph(PlaylistGraphState)
      .addNode(nodeName, validateNode)
      .addNode('fill_gaps', fillGapsNode)
      .addNode('assemble_response', assembleNode)
      .addEdge(START, nodeName)
      .addConditionalEdges(
        nodeName,
        (state: PlaylistGraphStateType) =>
          !state.gapReport?.satisfied && state.retryCount < MAX_LLM_RETRIES
            ? 'fill_gaps'
            : 'assemble_response',
        {
          fill_gaps: 'fill_gaps',
          assemble_response: 'assemble_response',
        },
      )
      .addEdge('fill_gaps', nodeName)
      .addEdge('assemble_response', END)
      .compile();

    return { graph, fillGapsNode, assembleNode };
  }

  describe('CA-5: public barrel exports (src/agent/index.ts)', () => {
    it('CA-5: re-exports validate_and_fit constants, helpers, factory, and types from src/agent/index.ts', () => {
      expect(agentBarrel.VALIDATE_AND_FIT_NODE_NAME).toBe(nodeModule.VALIDATE_AND_FIT_NODE_NAME);
      expect(agentBarrel.GAP_REASONS).toBe(nodeModule.GAP_REASONS);
      expect(agentBarrel.filterEligibleTracks).toBe(nodeModule.filterEligibleTracks);
      expect(agentBarrel.selectTracksByCount).toBe(nodeModule.selectTracksByCount);
      expect(agentBarrel.validateAndFit).toBe(nodeModule.validateAndFit);
      expect(agentBarrel.createValidateAndFitNode).toBe(nodeModule.createValidateAndFitNode);

      expect(agentBarrel.DURATION_FIT_GAP_REASONS).toBe(durationFitModule.DURATION_FIT_GAP_REASONS);
      expect(agentBarrel.computeDurationBounds).toBe(durationFitModule.computeDurationBounds);
      expect(agentBarrel.orderTrackIndicesByPopularity).toBe(
        durationFitModule.orderTrackIndicesByPopularity,
      );
      expect(agentBarrel.fitTracksToDurationAndPopularity).toBe(
        durationFitModule.fitTracksToDurationAndPopularity,
      );
      expect(agentBarrel.selectTracksByDurationAndPopularity).toBe(
        durationFitModule.selectTracksByDurationAndPopularity,
      );

      expectTypeOf<DurationFitGapReason>().toEqualTypeOf<durationFitModule.DurationFitGapReason>();
      expectTypeOf<DurationBounds>().toEqualTypeOf<durationFitModule.DurationBounds>();
      expectTypeOf<DurationFitOptions>().toEqualTypeOf<durationFitModule.DurationFitOptions>();
      expectTypeOf<FitFilterSummary>().toEqualTypeOf<durationFitModule.FitFilterSummary>();
      expectTypeOf<DurationFitResult>().toEqualTypeOf<durationFitModule.DurationFitResult>();
      expectTypeOf<DurationAndPopularitySelectionResult>().toEqualTypeOf<durationFitModule.DurationAndPopularitySelectionResult>();
      expectTypeOf(agentBarrel.selectTracksByDurationAndPopularity).toExtend<TrackSelectorFn>();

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
      expectTypeOf<FilterTracksResult>().toEqualTypeOf<nodeModule.FilterTracksResult>();
      expectTypeOf<FilterRejectionSummary>().toEqualTypeOf<{
        rejectedExplicitCount: number;
        rejectedExcludedArtistCount: number;
        rejectedUnknownDurationCount?: number;
      }>();
      expectTypeOf<TrackSelectionResult>().toEqualTypeOf<nodeModule.TrackSelectionResult>();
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
    });
  });

  describe('CA-1, CA-2, CA-3, CA-4: offline StateGraph execution', () => {
    it('CA-1, CA-2, CA-3: finishes in a single pass with zero retries when default 10-15 range is satisfied', async () => {
      const cleanPool = buildCleanPool(12);
      const { graph, fillGapsNode, assembleNode } = compileTestGraph({});

      const finalState = await graph.invoke({
        prompt: '12 focus indie tracks without explicit lyrics',
        constraints: createConstraints({ allowExplicit: false }),
        resolvedTracks: [
          ...cleanPool.slice(0, 6),
          FIXTURE_KENDRICK_EXPLICIT,
          ...cleanPool.slice(6),
          FIXTURE_DR_DRE_EXPLICIT,
        ],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(fillGapsNode).not.toHaveBeenCalled();
      expect(assembleNode).toHaveBeenCalledTimes(1);
      expect(finalState.retryCount).toBe(0);
      expect(finalState.validatedTracks).toEqual(cleanPool);
      expect(finalState.rejectedTracks).toEqual([
        FIXTURE_KENDRICK_EXPLICIT,
        FIXTURE_DR_DRE_EXPLICIT,
      ]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.gapReport !== null && 'reason' in finalState.gapReport).toBe(false);
    });

    it('CA-2, CA-3, CA-4: recovers exact missingTracks gap in 2 passes with fill_gaps and mergeResolvedTracks preferClean promotion', async () => {
      const passSnapshots: PassSnapshot[] = [];
      const { graph, fillGapsNode, assembleNode } = compileTestGraph({
        onFillGaps: (state) => {
          passSnapshots.push({
            validatedTracks: state.validatedTracks,
            rejectedTracks: state.rejectedTracks,
            gapReport: state.gapReport,
          });
          // Mismo artista/título que FIXTURE_KENDRICK_EXPLICIT para que mergeResolvedTracks promueva la versión limpia.
          return {
            retryCount: state.retryCount + 1,
            resolvedTracks: [FIXTURE_KENDRICK_CLEAN, FIXTURE_TAME_IMPALA],
          };
        },
      });

      const finalState = await graph.invoke({
        prompt: '3 clean songs without Drake',
        constraints: createConstraints({
          targetTrackCount: 3,
          allowExplicit: false,
          excludedArtists: ['Drake'],
        }),
        resolvedTracks: [FIXTURE_DAFT_PUNK, FIXTURE_KENDRICK_EXPLICIT, FIXTURE_FUTURE_AND_DRAKE],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(fillGapsNode).toHaveBeenCalledTimes(1);
      expect(assembleNode).toHaveBeenCalledTimes(1);
      expect(passSnapshots).toEqual([
        {
          validatedTracks: [FIXTURE_DAFT_PUNK],
          rejectedTracks: [FIXTURE_KENDRICK_EXPLICIT, FIXTURE_FUTURE_AND_DRAKE],
          gapReport: {
            satisfied: false,
            missingTracks: 2,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
        },
      ]);

      expect(finalState.retryCount).toBe(MAX_LLM_RETRIES);
      expect(finalState.resolvedTracks).toEqual([
        FIXTURE_DAFT_PUNK,
        FIXTURE_KENDRICK_CLEAN,
        FIXTURE_FUTURE_AND_DRAKE,
        FIXTURE_TAME_IMPALA,
      ]);
      expect(finalState.validatedTracks).toEqual([
        FIXTURE_DAFT_PUNK,
        FIXTURE_KENDRICK_CLEAN,
        FIXTURE_TAME_IMPALA,
      ]);
      expect(finalState.rejectedTracks).toEqual([FIXTURE_FUTURE_AND_DRAKE]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.gapReport !== null && 'reason' in finalState.gapReport).toBe(false);
    });

    it('CA-4, CA-5: stops at MAX_LLM_RETRIES on an all-explicit pool without throwing INSUFFICIENT_TRACKS', async () => {
      const passSnapshots: PassSnapshot[] = [];
      const { graph, fillGapsNode, assembleNode } = compileTestGraph({
        onFillGaps: (state) => {
          passSnapshots.push({
            validatedTracks: state.validatedTracks,
            rejectedTracks: state.rejectedTracks,
            gapReport: state.gapReport,
          });
          return {
            retryCount: state.retryCount + 1,
            resolvedTracks: [FIXTURE_DR_DRE_EXPLICIT],
          };
        },
      });

      const finalState = await graph.invoke({
        prompt: '2 clean hip-hop anthems',
        constraints: createConstraints({
          targetTrackCount: 2,
          allowExplicit: false,
        }),
        resolvedTracks: [FIXTURE_KENDRICK_EXPLICIT],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(fillGapsNode).toHaveBeenCalledTimes(1);
      expect(assembleNode).toHaveBeenCalledTimes(1);
      expect(passSnapshots).toEqual([
        {
          validatedTracks: [],
          rejectedTracks: [FIXTURE_KENDRICK_EXPLICIT],
          gapReport: {
            satisfied: false,
            missingTracks: 2,
            missingDurationSec: 0,
            reason: 'all_tracks_explicit',
          },
        },
      ]);

      expect(finalState.retryCount).toBe(MAX_LLM_RETRIES);
      expect(finalState.validatedTracks).toEqual([]);
      expect(finalState.rejectedTracks).toEqual([
        FIXTURE_KENDRICK_EXPLICIT,
        FIXTURE_DR_DRE_EXPLICIT,
      ]);
      expect(finalState.gapReport).toEqual({
        satisfied: false,
        missingTracks: 2,
        missingDurationSec: 0,
        reason: 'all_tracks_explicit',
      });
    });

    it('CA-1, CA-3, CA-4: fits ±5% duration with popularityBalance discovery after explicit filtering in a single pass', async () => {
      const explicitHit = createTrack({
        isrc: 'ZZINT0000001',
        deezerTrackId: '9101',
        artist: 'Kendrick Lamar',
        title: 'Explicit Hit',
        durationSec: 300,
        explicit: true,
        popularityRank: 990000,
      });
      const discoveryA = createTrack({
        isrc: 'ZZINT0000002',
        deezerTrackId: '9102',
        artist: 'Men I Trust',
        title: 'Show Me How',
        durationSec: 300,
        explicit: false,
        popularityRank: 120000,
      });
      const hitA = createTrack({
        isrc: 'ZZINT0000003',
        deezerTrackId: '9103',
        artist: 'Daft Punk',
        title: 'Get Lucky',
        durationSec: 300,
        explicit: false,
        popularityRank: 920000,
      });
      const discoveryB = createTrack({
        isrc: 'ZZINT0000004',
        deezerTrackId: '9104',
        artist: 'Crumb',
        title: 'Locket',
        durationSec: 300,
        explicit: false,
        popularityRank: 110000,
      });
      const hitB = createTrack({
        isrc: 'ZZINT0000005',
        deezerTrackId: '9105',
        artist: 'Phoenix',
        title: '1901',
        durationSec: 300,
        explicit: false,
        popularityRank: 900000,
      });

      const { graph, fillGapsNode, assembleNode } = compileTestGraph({});

      const finalState = await graph.invoke({
        prompt: '10 minutes of clean discovery tracks',
        constraints: createConstraints({
          allowExplicit: false,
          targetDurationSec: 600,
          popularityBalance: 'discovery',
        }),
        resolvedTracks: [explicitHit, discoveryA, hitA, discoveryB, hitB],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(fillGapsNode).not.toHaveBeenCalled();
      expect(assembleNode).toHaveBeenCalledTimes(1);
      expect(finalState.retryCount).toBe(0);
      expect(finalState.validatedTracks).toEqual([discoveryA, discoveryB]);
      expect(finalState.rejectedTracks).toEqual([explicitHit]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.gapReport !== null && 'reason' in finalState.gapReport).toBe(false);
    });

    it('CA-1, CA-2, CA-3, CA-5: recovers exact missingDurationSec in 2 passes via fill_gaps', async () => {
      const trackA = createTrack({
        isrc: 'ZZDUR0000001',
        deezerTrackId: '9201',
        artist: 'Soda Stereo',
        title: 'Persiana Americana',
        durationSec: 300,
        explicit: false,
        popularityRank: 800000,
      });
      const trackB = createTrack({
        isrc: 'ZZDUR0000002',
        deezerTrackId: '9202',
        artist: 'Gustavo Cerati',
        title: 'Puente',
        durationSec: 350,
        explicit: false,
        popularityRank: 700000,
      });
      const trackC = createTrack({
        isrc: 'ZZDUR0000003',
        deezerTrackId: '9203',
        artist: 'Khruangbin',
        title: 'White Gloves',
        durationSec: 280,
        explicit: false,
        popularityRank: 650000,
      });
      const trackD = createTrack({
        isrc: 'ZZDUR0000004',
        deezerTrackId: '9204',
        artist: 'Parcels',
        title: 'Overnight',
        durationSec: 270,
        explicit: false,
        popularityRank: 600000,
      });

      const passSnapshots: PassSnapshot[] = [];
      const { graph, fillGapsNode, assembleNode } = compileTestGraph({
        onFillGaps: (state) => {
          passSnapshots.push({
            validatedTracks: state.validatedTracks,
            rejectedTracks: state.rejectedTracks,
            gapReport: state.gapReport,
          });
          return {
            retryCount: state.retryCount + 1,
            resolvedTracks: [trackC, trackD],
          };
        },
      });

      const finalState = await graph.invoke({
        prompt: '20 minutes of clean chill rock',
        constraints: createConstraints({
          allowExplicit: false,
          targetDurationSec: 1200,
          popularityBalance: 'balanced',
        }),
        resolvedTracks: [trackA, trackB, FIXTURE_KENDRICK_EXPLICIT],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(fillGapsNode).toHaveBeenCalledTimes(1);
      expect(assembleNode).toHaveBeenCalledTimes(1);
      expect(passSnapshots).toEqual([
        {
          validatedTracks: [trackA, trackB],
          rejectedTracks: [FIXTURE_KENDRICK_EXPLICIT],
          gapReport: {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 550,
            reason: 'insufficient_duration',
          },
        },
      ]);
      expect(finalState.retryCount).toBe(MAX_LLM_RETRIES);
      expect(finalState.validatedTracks).toEqual([trackA, trackB, trackC, trackD]);
      expect(finalState.rejectedTracks).toEqual([FIXTURE_KENDRICK_EXPLICIT]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.gapReport !== null && 'reason' in finalState.gapReport).toBe(false);
    });
  });
});
