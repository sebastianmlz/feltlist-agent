import { HttpStatus } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import type { ParsedConstraints } from '../schemas';
import type {
  AssembledPlaylist,
  PlaylistFulfillment,
  PlaylistGapReport,
  PlaylistGraphStateType,
  PlaylistResponseMetrics,
} from '../state';
import {
  ASSEMBLE_RESPONSE_NODE_NAME,
  MAX_COVER_COLLAGE_URLS,
  assembleResponse,
  computeLatencyMs,
  createAssembleResponseNode,
  extractCoverCollageUrls,
  resolveFinalAttribution,
  resolvePlaylistFulfillment,
  type AssembleResponseNodeFn,
  type AssembleResponseNodeOptions,
  type AssembleResponseResult,
  type InsufficientTracksDetails,
} from './assemble-response.node';

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    targetTrackCount: 5,
    allowExplicit: false,
    popularityBalance: 'balanced',
    moodTags: ['indie', 'night'],
    seedArtists: ['M83'],
    excludedArtists: ['Drake'],
    ...overrides,
  };
}

function createTrack(overrides: Partial<ResolvedCatalogTrack> = {}): ResolvedCatalogTrack {
  return {
    isrc: 'FRZ010900010',
    deezerTrackId: '1001',
    title: 'Midnight City',
    artist: 'M83',
    album: 'Hurry Up, We Are Dreaming',
    durationSec: 243,
    explicit: false,
    popularityRank: 850000,
    coverUrl: 'https://cdn-images.dzcdn.net/images/cover/album-1/500x500.jpg',
    previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/midnight.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/1001',
    reason: 'Atmospheric synth anthem.',
    ...overrides,
  };
}

function createUnresolved(
  artist: string,
  title: string,
  reason: UnresolvedCatalogProposal['reason'] = 'not_found',
): UnresolvedCatalogProposal {
  return {
    proposal: { artist, title, reason: 'Matches the mood.' },
    reason,
  };
}

function createState(overrides: Partial<PlaylistGraphStateType> = {}): PlaylistGraphStateType {
  const defaultTrack = createTrack();
  return {
    prompt: 'Late night indie synths without explicit tracks',
    title: 'Midnight Drive',
    moodSummary: 'Nocturnal synths with crisp momentum.',
    constraints: createConstraints(),
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: [defaultTrack],
    unresolvedProposals: [],
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: [defaultTrack],
    rejectedTracks: [],
    gapReport: {
      satisfied: true,
      missingTracks: 0,
      missingDurationSec: 0,
    },
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1_700_000_000_000,
    },
    finalPlaylist: null,
    ...overrides,
  };
}

function catchDomainException(fn: () => unknown): DomainException {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainException) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected function to throw DomainException');
}

describe('assemble-response.node', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network calls are forbidden in unit tests');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('contracts and constants', () => {
    it('CA-1: exports assemble_response constants and typed helper signatures', () => {
      expect(ASSEMBLE_RESPONSE_NODE_NAME).toBe('assemble_response');
      expect(MAX_COVER_COLLAGE_URLS).toBe(4);

      expectTypeOf<AssembleResponseNodeOptions>().toEqualTypeOf<{
        now?: () => number;
        metrics?: PipelineMetricsRecorder;
      }>();
      expectTypeOf<InsufficientTracksDetails>().toEqualTypeOf<{
        reason: string;
        resolvedCount: number;
        rejectedCount: number;
        unresolvedCount: number;
        retryCount: number;
      }>();
      expectTypeOf<AssembleResponseResult>().toEqualTypeOf<{
        finalPlaylist: AssembledPlaylist;
      }>();
      expectTypeOf<AssembleResponseNodeFn>().toEqualTypeOf<
        (state: PlaylistGraphStateType) => AssembleResponseResult
      >();
      expectTypeOf(extractCoverCollageUrls).toEqualTypeOf<
        (tracks: readonly ResolvedCatalogTrack[], maxCount?: number) => string[]
      >();
      expectTypeOf(resolveFinalAttribution).toEqualTypeOf<
        (
          attribution: CatalogAttribution,
          tracks: readonly ResolvedCatalogTrack[],
        ) => CatalogAttribution
      >();
      expectTypeOf(computeLatencyMs).toEqualTypeOf<
        (startedAtMs: number, nowMs: number) => number
      >();
      expectTypeOf(resolvePlaylistFulfillment).toEqualTypeOf<
        (
          gapReport: PlaylistGapReport | null,
          constraints: ParsedConstraints | null,
          totalDurationSec: number,
        ) => PlaylistFulfillment
      >();
      expectTypeOf(assembleResponse).toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          options?: AssembleResponseNodeOptions,
        ) => AssembleResponseResult
      >();
      expectTypeOf(createAssembleResponseNode).toEqualTypeOf<
        (options?: AssembleResponseNodeOptions) => AssembleResponseNodeFn
      >();
    });
  });

  describe('extractCoverCollageUrls', () => {
    it('CA-1: deduplicates repeated covers, ignores null/blank URLs, trims, and preserves first-appearance order', () => {
      const tracks = [
        createTrack({ deezerTrackId: '1', coverUrl: null }),
        createTrack({
          deezerTrackId: '2',
          coverUrl: '  https://img.example/cover-a.jpg  ',
        }),
        createTrack({ deezerTrackId: '3', coverUrl: '   ' }),
        createTrack({
          deezerTrackId: '4',
          coverUrl: 'https://img.example/cover-a.jpg',
        }),
        createTrack({
          deezerTrackId: '5',
          coverUrl: 'https://img.example/cover-b.jpg',
        }),
        createTrack({
          deezerTrackId: '6',
          coverUrl: '',
        }),
        createTrack({
          deezerTrackId: '7',
          coverUrl: 'https://img.example/cover-c.jpg',
        }),
      ];

      expect(extractCoverCollageUrls(tracks)).toEqual([
        'https://img.example/cover-a.jpg',
        'https://img.example/cover-b.jpg',
        'https://img.example/cover-c.jpg',
      ]);
    });

    it('CA-1: caps unique collage URLs at 4 by default when more than 4 unique covers exist', () => {
      const tracks = [1, 2, 3, 4, 5, 6].map((idx) =>
        createTrack({
          deezerTrackId: String(idx),
          coverUrl: `https://img.example/cover-${idx}.jpg`,
        }),
      );

      expect(extractCoverCollageUrls(tracks)).toEqual([
        'https://img.example/cover-1.jpg',
        'https://img.example/cover-2.jpg',
        'https://img.example/cover-3.jpg',
        'https://img.example/cover-4.jpg',
      ]);
    });

    it('CA-1: returns an empty array when no track has a usable cover URL', () => {
      const tracks = [
        createTrack({ deezerTrackId: '1', coverUrl: null }),
        createTrack({ deezerTrackId: '2', coverUrl: '   ' }),
      ];

      expect(extractCoverCollageUrls(tracks)).toEqual([]);
      expect(extractCoverCollageUrls([])).toEqual([]);
    });

    it('CA-1: respects custom maxCount and returns empty array for non-positive or non-finite limits', () => {
      const tracks = [1, 2, 3, 4].map((idx) =>
        createTrack({
          deezerTrackId: String(idx),
          coverUrl: `https://img.example/cover-${idx}.jpg`,
        }),
      );

      expect(extractCoverCollageUrls(tracks, 2)).toEqual([
        'https://img.example/cover-1.jpg',
        'https://img.example/cover-2.jpg',
      ]);
      expect(extractCoverCollageUrls(tracks, 2.9)).toEqual([
        'https://img.example/cover-1.jpg',
        'https://img.example/cover-2.jpg',
      ]);
      expect(extractCoverCollageUrls(tracks, 0)).toEqual([]);
      expect(extractCoverCollageUrls(tracks, -3)).toEqual([]);
      expect(extractCoverCollageUrls(tracks, Number.NaN)).toEqual([]);
      expect(extractCoverCollageUrls(tracks, Number.POSITIVE_INFINITY)).toEqual([]);
    });
  });

  describe('resolveFinalAttribution', () => {
    it('CA-2: returns only deezer attribution and omits itunes key when iTunes was not used', () => {
      const result = resolveFinalAttribution(
        { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
        [createTrack({ previewSource: 'deezer' }), createTrack({ previewSource: 'none' })],
      );

      expect(result).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result).toBe(false);
    });

    it('CA-5: omits iTunes attribution when state.attribution includes itunes but surviving tracks only use Deezer or none', () => {
      const result = resolveFinalAttribution(
        {
          providers: ['itunes', 'deezer'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        [createTrack({ previewSource: 'deezer', coverSource: 'deezer' })],
      );

      expect(result).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result).toBe(false);
    });

    it('CA-5: omits iTunes attribution when state.attribution.itunes is set but no surviving track references iTunes', () => {
      const result = resolveFinalAttribution(
        {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        [createTrack({ previewSource: 'deezer' })],
      );

      expect(result).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result).toBe(false);
    });

    it('CA-5: includes iTunes attribution when a surviving track has coverSource="itunes" even without previewSource="itunes"', () => {
      const result = resolveFinalAttribution(
        {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        [
          createTrack({ deezerTrackId: '1', previewSource: 'deezer', coverSource: 'deezer' }),
          createTrack({
            deezerTrackId: '2',
            previewSource: 'deezer',
            coverSource: 'itunes',
            coverUrl: 'https://is1-ssl.mzstatic.com/image/thumb/cover.jpg',
          }),
        ],
      );

      expect(result).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(result.itunes?.notice).toBe('provided courtesy of iTunes');
    });

    it('CA-5: includes iTunes attribution when a surviving track has previewSource="itunes" and coverSource="deezer"', () => {
      const result = resolveFinalAttribution(
        {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        [
          createTrack({
            deezerTrackId: '2',
            previewSource: 'itunes',
            coverSource: 'deezer',
            previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a',
          }),
        ],
      );

      expect(result).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-2: detects iTunes usage from previewSource on tracks even when state.attribution.providers is empty', () => {
      const result = resolveFinalAttribution({ providers: [], deezer: DEEZER_ATTRIBUTION }, [
        createTrack({ deezerTrackId: '1', previewSource: 'deezer' }),
        createTrack({
          deezerTrackId: '2',
          previewSource: 'itunes',
          previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a',
        }),
      ]);

      expect(result).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });
  });

  describe('computeLatencyMs', () => {
    it('CA-2: computes rounded non-negative elapsed milliseconds', () => {
      expect(computeLatencyMs(1_000, 1_245)).toBe(245);
      expect(computeLatencyMs(1_000, 1_245.6)).toBe(246);
    });

    it('CA-2: clamps latency to 0 for zero/negative start, backwards clock, or non-finite values', () => {
      expect(computeLatencyMs(0, 1_245)).toBe(0);
      expect(computeLatencyMs(-50, 1_245)).toBe(0);
      expect(computeLatencyMs(2_000, 1_500)).toBe(0);
      expect(computeLatencyMs(Number.NaN, 1_500)).toBe(0);
      expect(computeLatencyMs(1_000, Number.POSITIVE_INFINITY)).toBe(0);
      expect(computeLatencyMs(Number.NEGATIVE_INFINITY, 1_500)).toBe(0);
    });
  });

  describe('resolvePlaylistFulfillment', () => {
    it('CA-1: returns complete fulfillment with null duration fields when no targetDurationSec was requested', () => {
      const gapSatisfied: PlaylistGapReport = {
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      };

      expect(resolvePlaylistFulfillment(gapSatisfied, createConstraints(), 900)).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(
        resolvePlaylistFulfillment(
          null,
          { allowExplicit: true, popularityBalance: 'balanced', moodTags: ['chill'] },
          1200,
        ),
      ).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(resolvePlaylistFulfillment(null, null, 600)).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
    });

    it('CA-1: populates durationDeltaSec and durationWithinTolerance when targetDurationSec is satisfied within ±5%', () => {
      const constraints = createConstraints({
        targetTrackCount: undefined,
        targetDurationSec: 600,
      });
      const gapSatisfied: PlaylistGapReport = {
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      };

      expect(resolvePlaylistFulfillment(gapSatisfied, constraints, 600)).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 0,
        durationWithinTolerance: true,
      });
      expect(resolvePlaylistFulfillment(gapSatisfied, constraints, 570)).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: -30,
        durationWithinTolerance: true,
      });
      expect(resolvePlaylistFulfillment(gapSatisfied, constraints, 630)).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 30,
        durationWithinTolerance: true,
      });
    });

    it('CA-1: maps partial gap reports for insufficient_tracks, insufficient_duration, and duration_exceeds_target', () => {
      expect(
        resolvePlaylistFulfillment(
          {
            satisfied: false,
            missingTracks: 2,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
          createConstraints({ targetTrackCount: 5 }),
          600,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 2,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });

      expect(
        resolvePlaylistFulfillment(
          {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 180,
            reason: 'insufficient_duration',
          },
          createConstraints({ targetTrackCount: undefined, targetDurationSec: 600 }),
          420,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'insufficient_duration',
        missingTracks: 0,
        missingDurationSec: 180,
        durationDeltaSec: -180,
        durationWithinTolerance: false,
      });

      expect(
        resolvePlaylistFulfillment(
          {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 0,
            reason: 'duration_exceeds_target',
          },
          createConstraints({ targetTrackCount: undefined, targetDurationSec: 300 }),
          400,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'duration_exceeds_target',
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 100,
        durationWithinTolerance: false,
      });
    });

    it('CA-1: falls back deterministically when gapReport.reason is missing or unrecognized', () => {
      expect(
        resolvePlaylistFulfillment(
          { satisfied: false, missingTracks: 1, missingDurationSec: 0, reason: 'unexpected' },
          createConstraints({ targetTrackCount: 3 }),
          400,
        ).reason,
      ).toBe('insufficient_tracks');

      expect(
        resolvePlaylistFulfillment(
          { satisfied: false, missingTracks: 0, missingDurationSec: 120 },
          createConstraints({ targetTrackCount: undefined, targetDurationSec: 600 }),
          480,
        ).reason,
      ).toBe('insufficient_duration');

      expect(
        resolvePlaylistFulfillment(
          { satisfied: false, missingTracks: 0, missingDurationSec: 0 },
          createConstraints({ targetTrackCount: undefined, targetDurationSec: 300 }),
          380,
        ).reason,
      ).toBe('duration_exceeds_target');
    });

    it('CA-2: handles combined mode (targetTrackCount + targetDurationSec) across missing tracks, in-tolerance, and out-of-tolerance duration', () => {
      const combined = createConstraints({
        targetTrackCount: 3,
        targetDurationSec: 600,
      });

      // Missing tracks
      expect(
        resolvePlaylistFulfillment(
          {
            satisfied: false,
            missingTracks: 1,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
          combined,
          420,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 1,
        missingDurationSec: 180,
        durationDeltaSec: -180,
        durationWithinTolerance: false,
      });

      // Exact count and duration within ±5%
      expect(
        resolvePlaylistFulfillment(
          { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
          combined,
          615,
        ),
      ).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 15,
        durationWithinTolerance: true,
      });

      // Exact count and duration BELOW -5%
      expect(
        resolvePlaylistFulfillment(
          { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
          combined,
          500,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 100,
        durationDeltaSec: -100,
        durationWithinTolerance: false,
      });

      // Exact count and duration ABOVE +5%
      expect(
        resolvePlaylistFulfillment(
          { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
          combined,
          720,
        ),
      ).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 120,
        durationWithinTolerance: false,
      });
    });
  });

  describe('assembleResponse and createAssembleResponseNode', () => {
    it('CA-1: assembles collage, exact duration, trackCount, and preserves tracks without preview', () => {
      const trackA = createTrack({
        deezerTrackId: '1',
        album: 'Shared Album',
        durationSec: 200,
        coverUrl: 'https://img.example/shared.jpg',
        previewSource: 'deezer',
      });
      const trackB = createTrack({
        deezerTrackId: '2',
        album: 'Shared Album',
        durationSec: 185,
        coverUrl: 'https://img.example/shared.jpg',
        previewUrl: null,
        previewSource: 'none',
      });
      const trackC = createTrack({
        deezerTrackId: '3',
        album: 'Second Album',
        durationSec: 210,
        coverUrl: 'https://img.example/second.jpg',
        previewUrl: 'https://audio-ssl.itunes.apple.com/track-3.m4a',
        previewSource: 'itunes',
      });
      const trackD = createTrack({
        deezerTrackId: '4',
        album: 'No Cover Album',
        durationSec: 155,
        coverUrl: null,
        previewSource: 'deezer',
      });
      const trackE = createTrack({
        deezerTrackId: '5',
        album: 'Third Album',
        durationSec: 250,
        coverUrl: 'https://img.example/third.jpg',
        previewSource: 'deezer',
      });
      const extraResolved = createTrack({ deezerTrackId: '6', durationSec: 300 });

      const state = createState({
        title: '  Midnight Drive  ',
        moodSummary: '  Nocturnal synths with crisp momentum.  ',
        validatedTracks: [trackA, trackB, trackC, trackD, trackE],
        resolvedTracks: [trackA, trackB, trackC, trackD, trackE, extraResolved],
        attribution: {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        retryCount: 1,
        retryOutcome: 'succeeded',
        metrics: {
          llmCalls: 2,
          fallbackUsedCount: 1,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const result = assembleResponse(state, { now: () => 1_700_000_000_320 });
      const playlist = result.finalPlaylist;

      expect(playlist.title).toBe('Midnight Drive');
      expect(playlist.moodSummary).toBe('Nocturnal synths with crisp momentum.');
      expect(playlist.coverCollageUrls).toEqual([
        'https://img.example/shared.jpg',
        'https://img.example/second.jpg',
        'https://img.example/third.jpg',
      ]);
      expect(playlist.trackCount).toBe(5);
      expect(playlist.totalDurationSec).toBe(200 + 185 + 210 + 155 + 250);
      expect(playlist.fulfillment).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(playlist.tracks).toHaveLength(5);
      expect(playlist.tracks[1]).toEqual(trackB);
      expect(playlist.tracks[1]?.previewUrl).toBeNull();
      expect(playlist.tracks[1]?.previewSource).toBe('none');
      expect(playlist.constraintsApplied).toEqual(state.constraints);
      expect(playlist.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });

      const expectedMetrics: PlaylistResponseMetrics = {
        llmCalls: 2,
        retryCount: 1,
        retryOutcome: 'succeeded',
        resolvedCount: 6,
        fallbackUsedCount: 1,
        latencyMs: 320,
      };
      expect(playlist.metrics).toEqual(expectedMetrics);
    });

    it('CA-1: ignores non-positive or non-finite durationSec values when summing totalDurationSec', () => {
      const state = createState({
        validatedTracks: [
          createTrack({ deezerTrackId: '1', durationSec: 180 }),
          createTrack({ deezerTrackId: '2', durationSec: 0 }),
          createTrack({ deezerTrackId: '3', durationSec: -40 }),
          createTrack({ deezerTrackId: '4', durationSec: Number.NaN }),
          createTrack({ deezerTrackId: '5', durationSec: 220 }),
        ],
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_050 });
      expect(finalPlaylist.trackCount).toBe(5);
      expect(finalPlaylist.totalDurationSec).toBe(400);
    });

    it('CA-2: falls back to validatedTracks.length for resolvedCount when resolvedTracks is shorter', () => {
      const tracks = [
        createTrack({ deezerTrackId: '1', durationSec: 200 }),
        createTrack({ deezerTrackId: '2', durationSec: 210 }),
      ];
      const state = createState({
        validatedTracks: tracks,
        resolvedTracks: [],
        metrics: {
          llmCalls: 1,
          fallbackUsedCount: 0,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_120 });
      expect(finalPlaylist.metrics.resolvedCount).toBe(2);
      expect(finalPlaylist.metrics.latencyMs).toBe(120);
      expect(finalPlaylist.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in finalPlaylist.attribution).toBe(false);
    });

    it('CA-2: uses safe default constraintsApplied when state.constraints is null', () => {
      const state = createState({ constraints: null });
      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_100 });

      expect(finalPlaylist.constraintsApplied).toEqual({
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: [],
      });
    });

    it('CA-1: does not mutate input state arrays or objects when output is mutated', () => {
      const originalTrack = createTrack({ deezerTrackId: '1', title: 'Original' });
      const constraints = createConstraints({
        moodTags: ['indie'],
        seedArtists: ['M83'],
        excludedArtists: ['Drake'],
      });
      const state = createState({
        validatedTracks: [originalTrack],
        constraints,
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_010 });
      const firstOutputTrack = finalPlaylist.tracks[0];
      if (!firstOutputTrack) {
        throw new Error('Expected at least one assembled track');
      }
      firstOutputTrack.title = 'Mutated';
      finalPlaylist.tracks.push(createTrack({ deezerTrackId: '99' }));
      finalPlaylist.constraintsApplied.moodTags.push('mutated');
      finalPlaylist.constraintsApplied.seedArtists?.push('Mutated Seed');
      finalPlaylist.constraintsApplied.excludedArtists?.push('Mutated Excluded');

      expect(state.validatedTracks).toHaveLength(1);
      expect(state.validatedTracks[0]?.title).toBe('Original');
      expect(state.constraints?.moodTags).toEqual(['indie']);
      expect(state.constraints?.seedArtists).toEqual(['M83']);
      expect(state.constraints?.excludedArtists).toEqual(['Drake']);
    });

    it('CA-4: assembles a partial valid playlist without throwing when gapReport.satisfied is false', () => {
      const tracks = [
        createTrack({ deezerTrackId: '1', durationSec: 210 }),
        createTrack({ deezerTrackId: '2', durationSec: 190 }),
      ];
      const state = createState({
        validatedTracks: tracks,
        resolvedTracks: tracks,
        gapReport: {
          satisfied: false,
          missingTracks: 1,
          missingDurationSec: 0,
          reason: 'insufficient_tracks',
        },
        retryCount: 1,
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_250 });
      expect(finalPlaylist.trackCount).toBe(2);
      expect(finalPlaylist.totalDurationSec).toBe(400);
      expect(finalPlaylist.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 1,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(finalPlaylist.metrics.retryCount).toBe(1);
    });

    it('CA-2: assembleResponse exposes duration_outside_tolerance in combined mode when trackCount is met', () => {
      const tracks = [
        createTrack({ deezerTrackId: '1', durationSec: 180 }),
        createTrack({ deezerTrackId: '2', durationSec: 170 }),
      ];
      const belowState = createState({
        constraints: createConstraints({ targetTrackCount: 2, targetDurationSec: 600 }),
        validatedTracks: tracks,
        resolvedTracks: tracks,
        gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
      });
      expect(
        assembleResponse(belowState, { now: () => 1_700_000_000_100 }).finalPlaylist.fulfillment,
      ).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 250,
        durationDeltaSec: -250,
        durationWithinTolerance: false,
      });

      const aboveTracks = [
        createTrack({ deezerTrackId: '1', durationSec: 360 }),
        createTrack({ deezerTrackId: '2', durationSec: 360 }),
      ];
      const aboveState = createState({
        constraints: createConstraints({ targetTrackCount: 2, targetDurationSec: 600 }),
        validatedTracks: aboveTracks,
        resolvedTracks: aboveTracks,
        gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
      });
      expect(
        assembleResponse(aboveState, { now: () => 1_700_000_000_100 }).finalPlaylist.fulfillment,
      ).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 120,
        durationWithinTolerance: false,
      });
    });

    it('CA-4: propagates retryOutcome and retryCount accurately across all retry outcomes', () => {
      const cases = [
        { retryCount: 0, llmCalls: 1, retryOutcome: 'not_needed' as const },
        { retryCount: 0, llmCalls: 1, retryOutcome: 'skipped_budget' as const },
        { retryCount: 1, llmCalls: 2, retryOutcome: 'failed' as const },
        { retryCount: 1, llmCalls: 2, retryOutcome: 'succeeded' as const },
      ];

      for (const { retryCount, llmCalls, retryOutcome } of cases) {
        const state = createState({
          retryCount,
          retryOutcome,
          metrics: {
            llmCalls,
            fallbackUsedCount: 0,
            startedAtMs: 1_700_000_000_000,
          },
        });
        const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_100 });
        expect(finalPlaylist.metrics.llmCalls).toBe(llmCalls);
        expect(finalPlaylist.metrics.retryCount).toBe(retryCount);
        expect(finalPlaylist.metrics.retryOutcome).toBe(retryOutcome);
      }
    });

    it('CA-4: throws DomainException INSUFFICIENT_TRACKS (422) with diagnostic details when validatedTracks is empty', () => {
      const state = createState({
        validatedTracks: [],
        resolvedTracks: [createTrack({ deezerTrackId: '1', explicit: true })],
        rejectedTracks: [
          createTrack({ deezerTrackId: '1', explicit: true }),
          createTrack({ deezerTrackId: '2', explicit: true }),
        ],
        unresolvedProposals: [createUnresolved('Unknown Artist', 'Ghost Song', 'not_found')],
        gapReport: {
          satisfied: false,
          missingTracks: 5,
          missingDurationSec: 0,
          reason: 'all_tracks_explicit',
        },
        retryCount: 1,
      });

      const error = catchDomainException(() => assembleResponse(state));

      expect(error.code).toBe('INSUFFICIENT_TRACKS');
      expect(error.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(error.message).toBe('Could not assemble a playlist with any valid tracks');
      expect(error.details).toEqual({
        reason: 'all_tracks_explicit',
        resolvedCount: 1,
        rejectedCount: 2,
        unresolvedCount: 1,
        retryCount: 1,
      });
    });

    it('CA-4: defaults details.reason to no_resolved_tracks when gapReport is null or omits reason', () => {
      const nullGapState = createState({
        validatedTracks: [],
        resolvedTracks: [],
        rejectedTracks: [],
        unresolvedProposals: [],
        gapReport: null,
        retryCount: 0,
      });

      const nullGapError = catchDomainException(() => assembleResponse(nullGapState));
      expect(nullGapError.code).toBe('INSUFFICIENT_TRACKS');
      expect(nullGapError.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(nullGapError.details).toEqual({
        reason: 'no_resolved_tracks',
        resolvedCount: 0,
        rejectedCount: 0,
        unresolvedCount: 0,
        retryCount: 0,
      });

      const noReasonGapState = createState({
        validatedTracks: [],
        resolvedTracks: [],
        rejectedTracks: [],
        unresolvedProposals: [],
        gapReport: {
          satisfied: false,
          missingTracks: 3,
          missingDurationSec: 0,
        },
        retryCount: 1,
      });

      const noReasonError = catchDomainException(() => assembleResponse(noReasonGapState));
      expect(noReasonError.details).toEqual({
        reason: 'no_resolved_tracks',
        resolvedCount: 0,
        rejectedCount: 0,
        unresolvedCount: 0,
        retryCount: 1,
      });
    });

    it('CA-2: createAssembleResponseNode forwards injected clock and preserves INSUFFICIENT_TRACKS error', () => {
      const now = vi.fn(() => 1_700_000_000_400);
      const node = createAssembleResponseNode({ now });
      const result = node(createState());

      expect(now).toHaveBeenCalledTimes(1);
      expect(result.finalPlaylist.metrics.latencyMs).toBe(400);

      const defaultNode = createAssembleResponseNode();
      const error = catchDomainException(() => defaultNode(createState({ validatedTracks: [] })));
      expect(error.code).toBe('INSUFFICIENT_TRACKS');
      expect(error.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    });

    it('CA-5: includes iTunes attribution for cover-only fallback and omits internal coverSource from finalPlaylist.tracks', () => {
      const coverFallbackTrack = createTrack({
        deezerTrackId: '201',
        previewSource: 'deezer',
        coverSource: 'itunes',
        coverUrl: 'https://is1-ssl.mzstatic.com/image/thumb/cover-201.jpg',
      });
      const state = createState({
        validatedTracks: [coverFallbackTrack],
        resolvedTracks: [coverFallbackTrack],
        attribution: {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          fallbackUsedCount: 1,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_120 });

      expect(finalPlaylist.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalPlaylist.attribution.itunes?.notice).toBe('provided courtesy of iTunes');
      expect(finalPlaylist.metrics.fallbackUsedCount).toBe(1);
      expect('coverSource' in finalPlaylist.tracks[0]!).toBe(false);
      expect(state.validatedTracks[0]?.coverSource).toBe('itunes');
    });

    it('CA-5: includes iTunes attribution for preview-only fallback and omits internal coverSource from finalPlaylist.tracks', () => {
      const previewFallbackTrack = createTrack({
        deezerTrackId: '202',
        previewSource: 'itunes',
        coverSource: 'deezer',
        previewUrl: 'https://audio-ssl.itunes.apple.com/preview-202.m4a',
      });
      const state = createState({
        validatedTracks: [previewFallbackTrack],
        resolvedTracks: [previewFallbackTrack],
        attribution: {
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          fallbackUsedCount: 1,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_120 });

      expect(finalPlaylist.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalPlaylist.metrics.fallbackUsedCount).toBe(1);
      expect('coverSource' in finalPlaylist.tracks[0]!).toBe(false);
    });

    it('CA-5: omits iTunes attribution when iTunes only enriched discarded tracks while preserving metrics.fallbackUsedCount', () => {
      const survivingDeezerTrack = createTrack({
        deezerTrackId: '301',
        previewSource: 'deezer',
        coverSource: 'deezer',
      });
      const discardedItunesTrack = createTrack({
        deezerTrackId: '302',
        artist: 'Excluded Artist',
        previewSource: 'deezer',
        coverSource: 'itunes',
        coverUrl: 'https://is1-ssl.mzstatic.com/image/thumb/cover-302.jpg',
      });
      const state = createState({
        validatedTracks: [survivingDeezerTrack],
        resolvedTracks: [survivingDeezerTrack, discardedItunesTrack],
        rejectedTracks: [discardedItunesTrack],
        attribution: {
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          fallbackUsedCount: 1,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_150 });

      expect(finalPlaylist.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in finalPlaylist.attribution).toBe(false);
      expect(finalPlaylist.metrics.fallbackUsedCount).toBe(1);
      expect('coverSource' in finalPlaylist.tracks[0]!).toBe(false);
    });

    it('CA-5: treats missing coverSource as non-iTunes on legacy fixtures without failing', () => {
      const legacyTrack = createTrack({
        deezerTrackId: '401',
        previewSource: 'deezer',
      });
      const state = createState({
        validatedTracks: [legacyTrack],
        resolvedTracks: [legacyTrack],
        attribution: {
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          fallbackUsedCount: 1,
          startedAtMs: 1_700_000_000_000,
        },
      });

      const { finalPlaylist } = assembleResponse(state, { now: () => 1_700_000_000_090 });

      expect(finalPlaylist.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in finalPlaylist.attribution).toBe(false);
      expect(finalPlaylist.metrics.fallbackUsedCount).toBe(1);
      expect('coverSource' in finalPlaylist.tracks[0]!).toBe(false);
    });
  });
});
