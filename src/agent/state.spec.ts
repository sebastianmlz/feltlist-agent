import { END, START, StateGraph } from '@langchain/langgraph';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import type { ParsedConstraints, ProposedTrack } from './schemas';
import {
  FULFILLMENT_REASONS,
  PLAYLIST_FULFILLMENT_STATUSES,
  PlaylistGraphState,
  RETRY_OUTCOMES,
  mergeCatalogAttribution,
  mergePlaylistMetrics,
  mergeProposedTracks,
  mergeResolvedTracks,
  mergeRetryCount,
  mergeUnresolvedProposals,
} from './state';
import type {
  AssembledPlaylist,
  FulfillmentReason,
  PlaylistFulfillment,
  PlaylistFulfillmentStatus,
  PlaylistGapReport,
  PlaylistGraphMetrics,
  PlaylistGraphMetricsUpdate,
  PlaylistGraphStateType,
  PlaylistGraphUpdateType,
  PlaylistResponseMetrics,
  RetryOutcome,
} from './state';

function createProposal(overrides: Partial<ProposedTrack> = {}): ProposedTrack {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Warm nostalgic synth-pop groove matching the reflective late-night mood.',
    ...overrides,
  };
}

function createResolvedTrack(overrides: Partial<ResolvedCatalogTrack> = {}): ResolvedCatalogTrack {
  return {
    isrc: 'USUM71703085',
    deezerTrackId: '350171591',
    title: 'HUMBLE.',
    artist: 'Kendrick Lamar',
    album: 'DAMN.',
    durationSec: 177,
    explicit: true,
    popularityRank: 950_000,
    coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/humble/500x500.jpg',
    previewUrl: 'https://cdns-preview-d.dzcdn.net/stream/c-humble.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/350171591',
    ...overrides,
  };
}

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    targetDurationSec: 2700,
    allowExplicit: false,
    popularityBalance: 'balanced',
    moodTags: ['melancholic', 'nocturnal'],
    seedArtists: ['Daft Punk'],
    ...overrides,
  };
}

describe('mergeProposedTracks', () => {
  it('CA-1: accumulates pass 1 and pass 2 preserving first-appearance order', () => {
    const first = createProposal({ artist: 'Daft Punk', title: 'Instant Crush', reason: 'Pass 1' });
    const second = createProposal({
      artist: 'Tame Impala',
      title: 'Let It Happen',
      reason: 'Pass 1 second',
    });
    const third = createProposal({
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      reason: 'Pass 2 fill',
    });

    const merged = mergeProposedTracks([first, second], [third]);

    expect(merged).toEqual([first, second, third]);
  });

  it('CA-1: deduplicates across casing and accents keeping the first occurrence and preserves conditional variants', () => {
    const original = createProposal({
      artist: 'Soda Stereo',
      title: 'De Musica Ligera',
      reason: 'First reason',
    });
    const duplicate = createProposal({
      artist: '  SODA STEREO ',
      title: 'De Música Ligera',
      reason: 'Duplicate reason',
    });
    const liveVariant = createProposal({
      artist: 'Soda Stereo',
      title: 'De Música Ligera (En Vivo)',
      reason: 'Live stadium energy',
    });

    const merged = mergeProposedTracks([original], [duplicate, liveVariant]);

    expect(merged).toEqual([original, liveVariant]);
  });

  it('CA-1: falls back to trimmed lowercased artist::title when normalized key is empty', () => {
    const emptyFirst = createProposal({ artist: '   ', title: '   ', reason: 'First blank' });
    const emptyDuplicate = createProposal({ artist: '', title: '', reason: 'Second blank' });
    const onlyArtist = createProposal({ artist: '  Daft Punk ', title: '   ', reason: 'No title' });

    const merged = mergeProposedTracks([emptyFirst], [emptyDuplicate, onlyArtist]);

    expect(merged).toEqual([emptyFirst, onlyArtist]);
  });

  it('CA-1: does not mutate left or right arrays and returns a new array instance', () => {
    const left = Object.freeze([createProposal()]);
    const right = Object.freeze([
      createProposal({ artist: 'Tame Impala', title: 'Let It Happen' }),
    ]);

    const merged = mergeProposedTracks(left, right);

    expect(merged).not.toBe(left);
    expect(merged).not.toBe(right);
    expect(left).toHaveLength(1);
    expect(right).toHaveLength(1);

    const onlyLeft = mergeProposedTracks(left, []);
    expect(onlyLeft).not.toBe(left);
    expect(onlyLeft).toEqual(left);
  });
});

describe('mergeResolvedTracks', () => {
  it('CA-1: accumulates distinct tracks across passes without mutating inputs', () => {
    const trackOne = createResolvedTrack({
      isrc: 'GBDUW1300024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      album: 'Random Access Memories',
      durationSec: 337,
      explicit: false,
    });
    const trackTwo = createResolvedTrack({
      isrc: 'AUUM71500394',
      deezerTrackId: '103067844',
      artist: 'Tame Impala',
      title: 'Let It Happen',
      album: 'Currents',
      durationSec: 467,
      explicit: false,
    });
    const left = Object.freeze([trackOne]);
    const right = Object.freeze([trackTwo]);

    const merged = mergeResolvedTracks(left, right);

    expect(merged).toEqual([trackOne, trackTwo]);
    expect(merged).not.toBe(left);
    expect(merged).not.toBe(right);
    expect(left).toHaveLength(1);
    expect(right).toHaveLength(1);
  });

  it('CA-1: deduplicates tracks with the same normalized ISRC preferring higher quality (previewUrl present)', () => {
    const withoutPreview = createResolvedTrack({
      isrc: 'USUM71703085',
      previewUrl: null,
      previewSource: 'none',
    });
    const withItunesPreview = createResolvedTrack({
      isrc: 'us-um7-17-03085',
      previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/humble.m4a',
      previewSource: 'itunes',
    });

    const merged = mergeResolvedTracks([withoutPreview], [withItunesPreview]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(withItunesPreview);
  });

  it('CA-1: keeps the clean version regardless of pass order, even over a more complete explicit one', () => {
    const explicit = createResolvedTrack();
    const clean = createResolvedTrack({
      isrc: 'USUM71703086',
      deezerTrackId: '350171592',
      title: 'HUMBLE. (Clean)',
      explicit: false,
      popularityRank: 1,
      previewUrl: null,
      previewSource: 'none',
    });

    expect(mergeResolvedTracks([explicit], [clean])).toEqual([clean]);
    expect(mergeResolvedTracks([clean], [explicit])).toEqual([clean]);
  });

  it('CA-1: deduplicates different ISRCs sharing normalized artist::title (original vs remaster)', () => {
    const originalNoPreview = createResolvedTrack({
      isrc: 'ARBB49000010',
      deezerTrackId: '1001',
      artist: 'Soda Stereo',
      title: 'De Música Ligera',
      album: 'Canción Animal',
      durationSec: 213,
      explicit: false,
      previewUrl: null,
      previewSource: 'none',
    });
    const remasterWithPreview = createResolvedTrack({
      isrc: 'ARBB40700010',
      deezerTrackId: '1002',
      artist: 'Soda Stereo',
      title: 'De Música Ligera - Remasterizado 2007',
      album: 'Canción Animal (Remasterizado 2007)',
      durationSec: 213,
      explicit: false,
      previewUrl: 'https://cdns-preview-a.dzcdn.net/stream/c-soda-remaster.mp3',
      previewSource: 'deezer',
    });

    const merged = mergeResolvedTracks([originalNoPreview], [remasterWithPreview]);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(remasterWithPreview);
  });

  it('CA-1: preserves distinct conditional variants such as studio vs En Vivo', () => {
    const studio = createResolvedTrack({
      isrc: 'ARBB49000010',
      deezerTrackId: '1001',
      artist: 'Soda Stereo',
      title: 'De Música Ligera',
      album: 'Canción Animal',
      explicit: false,
    });
    const live = createResolvedTrack({
      isrc: 'ARBB40700099',
      deezerTrackId: '1003',
      artist: 'Soda Stereo',
      title: 'De Música Ligera (En Vivo)',
      album: 'Me Verás Volver',
      explicit: false,
    });

    const merged = mergeResolvedTracks([studio], [live]);

    expect(merged).toEqual([studio, live]);
  });
});

describe('mergeUnresolvedProposals', () => {
  it('CA-1: accumulates unresolved proposals and deduplicates by normalized key keeping first reason', () => {
    const firstNotFound: UnresolvedCatalogProposal = {
      proposal: createProposal({ artist: 'Soda Stereo', title: 'De Musica Ligera' }),
      reason: 'not_found',
    };
    const secondDeezerError: UnresolvedCatalogProposal = {
      proposal: createProposal({ artist: 'Soda Stereo', title: 'De Música Ligera' }),
      reason: 'deezer_error',
    };
    const liveNoMatch: UnresolvedCatalogProposal = {
      proposal: createProposal({ artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' }),
      reason: 'no_match',
    };

    const left = Object.freeze([firstNotFound]);
    const right = Object.freeze([secondDeezerError, liveNoMatch]);

    const merged = mergeUnresolvedProposals(left, right);

    expect(merged).toEqual([firstNotFound, liveNoMatch]);
    expect(merged).not.toBe(left);
    expect(merged).not.toBe(right);
    expect(left).toHaveLength(1);
    expect(right).toHaveLength(2);
  });

  it('CA-1: keeps distinct invalid proposals separate without spurious collisions while deduplicating exact repeats', () => {
    const missingArtist: UnresolvedCatalogProposal = {
      proposal: { artist: '', title: 'Instant Crush' },
      reason: 'invalid_proposal',
    };
    const missingTitle: UnresolvedCatalogProposal = {
      proposal: { artist: 'Daft Punk', title: '' },
      reason: 'invalid_proposal',
    };
    const missingArtistRepeat: UnresolvedCatalogProposal = {
      proposal: { artist: '   ', title: 'Instant Crush' },
      reason: 'invalid_proposal',
    };
    const missingArtistOtherReason: UnresolvedCatalogProposal = {
      proposal: { artist: '', title: 'Instant Crush' },
      reason: 'not_found',
    };

    const merged = mergeUnresolvedProposals(
      [missingArtist],
      [missingTitle, missingArtistRepeat, missingArtistOtherReason],
    );

    expect(merged).toEqual([missingArtist, missingTitle, missingArtistOtherReason]);
  });
});

describe('mergeCatalogAttribution', () => {
  it('CA-1: merges empty and deezer-only attributions without adding an itunes block', () => {
    const empty: CatalogAttribution = Object.freeze({
      providers: Object.freeze([]),
      deezer: DEEZER_ATTRIBUTION,
    });
    const deezerOnly: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['deezer'] as const),
      deezer: DEEZER_ATTRIBUTION,
    });

    const bothEmpty = mergeCatalogAttribution(empty, empty);
    expect(bothEmpty).toEqual({ providers: [], deezer: DEEZER_ATTRIBUTION });
    expect('itunes' in bothEmpty).toBe(false);

    const addedDeezer = mergeCatalogAttribution(empty, deezerOnly);
    expect(addedDeezer).toEqual({ providers: ['deezer'], deezer: DEEZER_ATTRIBUTION });
    expect('itunes' in addedDeezer).toBe(false);

    const keptDeezer = mergeCatalogAttribution(deezerOnly, empty);
    expect(keptDeezer).toEqual({ providers: ['deezer'], deezer: DEEZER_ATTRIBUTION });
    expect('itunes' in keptDeezer).toBe(false);
  });

  it('CA-1: preserves deezer and iTunes notice when a later pass uses only deezer or returns empty', () => {
    const withItunes: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['deezer', 'itunes'] as const),
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    const deezerOnly: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['deezer'] as const),
      deezer: DEEZER_ATTRIBUTION,
    });
    const empty: CatalogAttribution = Object.freeze({
      providers: Object.freeze([]),
      deezer: DEEZER_ATTRIBUTION,
    });

    const afterDeezerPass = mergeCatalogAttribution(withItunes, deezerOnly);
    expect(afterDeezerPass).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(afterDeezerPass.itunes?.notice).toBe('provided courtesy of iTunes');

    const afterEmptyPass = mergeCatalogAttribution(withItunes, empty);
    expect(afterEmptyPass).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
  });

  it('CA-1: preserves actual providers without forcing deezer and only includes itunes block when provided', () => {
    const empty: CatalogAttribution = Object.freeze({
      providers: Object.freeze([]),
      deezer: DEEZER_ATTRIBUTION,
    });
    const deezerOnly: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['deezer'] as const),
      deezer: DEEZER_ATTRIBUTION,
    });
    const itunesOnlyProviderNoBlock: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['itunes'] as const),
      deezer: DEEZER_ATTRIBUTION,
    });
    const itunesOnlyWithBlock: CatalogAttribution = Object.freeze({
      providers: Object.freeze(['itunes'] as const),
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    const itunesBlockOnly: CatalogAttribution = Object.freeze({
      providers: Object.freeze([]),
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });

    const providerWithoutBlock = mergeCatalogAttribution(empty, itunesOnlyProviderNoBlock);
    expect(providerWithoutBlock).toEqual({
      providers: ['itunes'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect('itunes' in providerWithoutBlock).toBe(false);

    const providerWithBlock = mergeCatalogAttribution(itunesOnlyWithBlock, empty);
    expect(providerWithBlock).toEqual({
      providers: ['itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(providerWithBlock.itunes?.notice).toBe('provided courtesy of iTunes');

    const blockOnly = mergeCatalogAttribution(itunesBlockOnly, empty);
    expect(blockOnly).toEqual({
      providers: [],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(blockOnly.itunes?.notice).toBe('provided courtesy of iTunes');

    const deezerAndItunesNoBlock = mergeCatalogAttribution(deezerOnly, itunesOnlyProviderNoBlock);
    expect(deezerAndItunesNoBlock).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect('itunes' in deezerAndItunesNoBlock).toBe(false);

    const deezerAndItunesWithBlock = mergeCatalogAttribution(deezerOnly, itunesOnlyWithBlock);
    expect(deezerAndItunesWithBlock).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(deezerAndItunesWithBlock.itunes?.notice).toBe('provided courtesy of iTunes');
  });
});

describe('mergePlaylistMetrics', () => {
  it('CA-1: accumulates llmCallsDelta and fallbackUsedDelta while preserving startedAtMs', () => {
    const initial: PlaylistGraphMetrics = Object.freeze({
      llmCalls: 0,
      fallbackUsedCount: 0,
      startedAtMs: 0,
    });

    const afterPlan = mergePlaylistMetrics(initial, {
      llmCallsDelta: 1,
      startedAtMs: 1_700_000_000_000,
    });
    expect(afterPlan).toEqual({
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1_700_000_000_000,
    });
    expect(afterPlan).not.toBe(initial);

    const afterResolve = mergePlaylistMetrics(afterPlan, {
      fallbackUsedDelta: 2,
    });
    expect(afterResolve).toEqual({
      llmCalls: 1,
      fallbackUsedCount: 2,
      startedAtMs: 1_700_000_000_000,
    });

    const afterRetry = mergePlaylistMetrics(afterResolve, {
      llmCallsDelta: 1,
      fallbackUsedDelta: 1,
    });
    expect(afterRetry).toEqual({
      llmCalls: 2,
      fallbackUsedCount: 3,
      startedAtMs: 1_700_000_000_000,
    });
  });

  it('CA-1: sanitizes negative, decimal, NaN, and infinite deltas and ignores non-positive startedAtMs', () => {
    const current: PlaylistGraphMetrics = {
      llmCalls: 2,
      fallbackUsedCount: 1,
      startedAtMs: 1_700_000_000_000,
    };

    expect(
      mergePlaylistMetrics(current, {
        llmCallsDelta: -3,
        fallbackUsedDelta: Number.NaN,
        startedAtMs: 0,
      }),
    ).toEqual(current);

    expect(
      mergePlaylistMetrics(current, {
        llmCallsDelta: Number.POSITIVE_INFINITY,
        fallbackUsedDelta: Number.NEGATIVE_INFINITY,
        startedAtMs: -500,
      }),
    ).toEqual(current);

    expect(
      mergePlaylistMetrics(current, {
        llmCallsDelta: 1.9,
        fallbackUsedDelta: 2.7,
        startedAtMs: Number.NaN,
      }),
    ).toEqual({
      llmCalls: 3,
      fallbackUsedCount: 3,
      startedAtMs: 1_700_000_000_000,
    });

    expect(
      mergePlaylistMetrics(current, {
        startedAtMs: 1_700_000_001_500,
      }),
    ).toEqual({
      llmCalls: 2,
      fallbackUsedCount: 1,
      startedAtMs: 1_700_000_001_500,
    });
  });
});

describe('mergeRetryCount', () => {
  it('CA-1: advances monotonically and never regresses or produces NaN on invalid inputs', () => {
    expect(mergeRetryCount(0, 0)).toBe(0);
    expect(mergeRetryCount(0, 1)).toBe(1);
    expect(mergeRetryCount(1, 2)).toBe(2);

    // Regressions and invalid right values preserve left.
    expect(mergeRetryCount(1, 0)).toBe(1);
    expect(mergeRetryCount(2, 1)).toBe(2);
    expect(mergeRetryCount(1, -2)).toBe(1);
    expect(mergeRetryCount(1, Number.NaN)).toBe(1);
    expect(mergeRetryCount(1, Number.POSITIVE_INFINITY)).toBe(1);
    expect(mergeRetryCount(1, Number.NEGATIVE_INFINITY)).toBe(1);

    // Invalid left values sanitize to 0 and positive decimals truncate.
    expect(mergeRetryCount(Number.NaN, -3)).toBe(0);
    expect(mergeRetryCount(Number.POSITIVE_INFINITY, 0)).toBe(0);
    expect(mergeRetryCount(0, 1.9)).toBe(1);
    expect(mergeRetryCount(1.8, 2.7)).toBe(2);
  });
});

describe('PlaylistGraphState', () => {
  it('CA-4: exposes expected state and update TypeScript contracts', () => {
    expectTypeOf<PlaylistGraphStateType['prompt']>().toEqualTypeOf<string>();
    expectTypeOf<PlaylistGraphStateType['constraints']>().toEqualTypeOf<ParsedConstraints | null>();
    expectTypeOf<PlaylistGraphStateType['attribution']>().toEqualTypeOf<CatalogAttribution>();
    expectTypeOf<PlaylistGraphStateType['gapReport']>().toEqualTypeOf<PlaylistGapReport | null>();
    expectTypeOf<PlaylistGraphStateType['retryCount']>().toEqualTypeOf<number>();
    expectTypeOf<PlaylistGraphStateType['retryOutcome']>().toEqualTypeOf<RetryOutcome>();
    expectTypeOf<PlaylistGraphStateType['metrics']>().toEqualTypeOf<PlaylistGraphMetrics>();
    expectTypeOf<
      PlaylistGraphStateType['finalPlaylist']
    >().toEqualTypeOf<AssembledPlaylist | null>();
    expectTypeOf<PlaylistGraphMetricsUpdate>().toEqualTypeOf<{
      llmCallsDelta?: number;
      fallbackUsedDelta?: number;
      startedAtMs?: number;
    }>();
    expectTypeOf<PlaylistResponseMetrics>().toEqualTypeOf<{
      llmCalls: number;
      retryCount: number;
      retryOutcome: RetryOutcome;
      resolvedCount: number;
      fallbackUsedCount: number;
      latencyMs: number;
    }>();

    expect(RETRY_OUTCOMES).toEqual(['not_needed', 'succeeded', 'failed', 'skipped_budget']);
    expect(PLAYLIST_FULFILLMENT_STATUSES).toEqual(['complete', 'partial']);
    expect(FULFILLMENT_REASONS).toEqual([
      'insufficient_tracks',
      'insufficient_duration',
      'duration_exceeds_target',
      'duration_outside_tolerance',
    ]);
    expectTypeOf<PlaylistFulfillment>().toEqualTypeOf<{
      status: PlaylistFulfillmentStatus;
      reason: FulfillmentReason | null;
      missingTracks: number;
      missingDurationSec: number;
      durationDeltaSec: number | null;
      durationWithinTolerance: boolean | null;
    }>();
    expectTypeOf<AssembledPlaylist['fulfillment']>().toEqualTypeOf<PlaylistFulfillment>();

    const update: PlaylistGraphUpdateType = {
      metrics: { llmCallsDelta: 1, fallbackUsedDelta: 1, startedAtMs: 1_700_000_000_000 },
      retryCount: 1,
      retryOutcome: 'succeeded',
    };
    expect(update.retryCount).toBe(1);
    expect(update.retryOutcome).toBe('succeeded');
  });

  it('CA-1: initializes all 16 channels with documented default values', async () => {
    let captured: PlaylistGraphStateType | undefined;
    const graph = new StateGraph(PlaylistGraphState)
      .addNode('inspect', (state) => {
        captured = state;
        return { prompt: state.prompt };
      })
      .addEdge(START, 'inspect')
      .addEdge('inspect', END)
      .compile();

    const result = await graph.invoke({});

    expect(captured).toBeDefined();
    for (const state of [captured!, result]) {
      expect(state).toEqual({
        prompt: '',
        title: '',
        moodSummary: '',
        constraints: null,
        pendingProposals: [],
        proposedTracks: [],
        resolvedTracks: [],
        unresolvedProposals: [],
        attribution: {
          providers: [],
          deezer: DEEZER_ATTRIBUTION,
        },
        validatedTracks: [],
        rejectedTracks: [],
        gapReport: null,
        retryCount: 0,
        retryOutcome: 'not_needed',
        metrics: {
          llmCalls: 0,
          fallbackUsedCount: 0,
          startedAtMs: 0,
        },
        finalPlaylist: null,
      });
      expect('itunes' in state.attribution).toBe(false);
    }
  });

  it('CA-1: overwrites per-pass channels cleanly while accumulating history, attribution, metrics, and retryCount', async () => {
    const proposal1 = createProposal({ artist: 'Daft Punk', title: 'Instant Crush' });
    const proposal2 = createProposal({ artist: 'Tame Impala', title: 'Let It Happen' });
    const track1 = createResolvedTrack({
      isrc: 'GBDUW1300024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      explicit: false,
      previewSource: 'itunes',
      previewUrl: 'https://audio-ssl.itunes.apple.com/instant-crush.m4a',
    });
    const track1Duplicate = createResolvedTrack({
      isrc: 'gb-duw-13-00024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      explicit: false,
      previewSource: 'none',
      previewUrl: null,
    });
    const track2 = createResolvedTrack({
      isrc: 'AUUM71500394',
      deezerTrackId: '103067844',
      artist: 'Tame Impala',
      title: 'Let It Happen',
      explicit: false,
    });
    const rejected1 = createResolvedTrack({
      isrc: 'USUM71703085',
      deezerTrackId: '350171591',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      explicit: true,
    });
    const unresolved1: UnresolvedCatalogProposal = {
      proposal: createProposal({ artist: 'Soda Stereo', title: 'De Música Ligera' }),
      reason: 'not_found',
    };
    const constraints1 = createConstraints({ targetDurationSec: 1800, seedArtists: ['Daft Punk'] });
    const constraints2 = createConstraints({
      targetDurationSec: 2400,
      allowExplicit: true,
      popularityBalance: 'discovery',
    });
    const gap1: PlaylistGapReport = {
      satisfied: false,
      missingTracks: 1,
      missingDurationSec: 300,
      reason: 'explicit_track_filtered',
    };
    const gap2: PlaylistGapReport = {
      satisfied: true,
      missingTracks: 0,
      missingDurationSec: 0,
    };
    const finalPlaylist: AssembledPlaylist = {
      title: 'Final Playlist',
      moodSummary: 'Resolved mood summary',
      coverCollageUrls: [track1.coverUrl!, track2.coverUrl!],
      totalDurationSec: track1.durationSec + track2.durationSec,
      trackCount: 2,
      fulfillment: {
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: track1.durationSec + track2.durationSec - 2400,
        durationWithinTolerance: false,
      },
      constraintsApplied: constraints2,
      attribution: {
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      },
      metrics: {
        llmCalls: 2,
        retryCount: 1,
        retryOutcome: 'succeeded',
        resolvedCount: 2,
        fallbackUsedCount: 1,
        latencyMs: 120,
      },
      tracks: [track1, track2],
    };

    const pendingPass1 = [proposal1];
    const validatedPass1 = [track1];
    const rejectedPass1 = [rejected1];
    let pendingSeenInPass2: ProposedTrack[] = [];
    let validatedSeenInPass2: ResolvedCatalogTrack[] = [];
    let rejectedSeenInPass2: ResolvedCatalogTrack[] = [];

    const graph = new StateGraph(PlaylistGraphState)
      .addNode('pass1', () => ({
        prompt: 'late night drive',
        title: 'Draft Title',
        moodSummary: 'Draft Summary',
        constraints: constraints1,
        pendingProposals: pendingPass1,
        proposedTracks: [proposal1],
        resolvedTracks: [track1],
        unresolvedProposals: [unresolved1],
        attribution: {
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        validatedTracks: validatedPass1,
        rejectedTracks: rejectedPass1,
        gapReport: gap1,
        metrics: { llmCallsDelta: 1, fallbackUsedDelta: 1, startedAtMs: 1_700_000_000_000 },
      }))
      .addNode('pass2', (state) => {
        pendingSeenInPass2 = state.pendingProposals;
        validatedSeenInPass2 = state.validatedTracks;
        rejectedSeenInPass2 = state.rejectedTracks;
        return {
          prompt: 'late night drive v2',
          title: 'Final Playlist',
          moodSummary: 'Resolved mood summary',
          constraints: constraints2,
          pendingProposals: [proposal2],
          proposedTracks: [proposal1, proposal2],
          resolvedTracks: [track1Duplicate, track2],
          unresolvedProposals: [
            {
              proposal: createProposal({ artist: 'Soda Stereo', title: 'De Musica Ligera' }),
              reason: 'deezer_error',
            },
          ],
          attribution: {
            providers: ['deezer'],
            deezer: DEEZER_ATTRIBUTION,
          },
          validatedTracks: [track1, track2],
          rejectedTracks: [],
          gapReport: gap2,
          retryCount: state.retryCount + 1,
          retryOutcome: 'succeeded',
          metrics: { llmCallsDelta: 1, fallbackUsedDelta: 0 },
          finalPlaylist,
        };
      })
      .addEdge(START, 'pass1')
      .addEdge('pass1', 'pass2')
      .addEdge('pass2', END)
      .compile();

    const result = await graph.invoke({});

    // External mutation of arrays supplied to pass 1 does not corrupt the copied state arrays.
    pendingPass1.push(proposal2);
    validatedPass1.length = 0;
    rejectedPass1.length = 0;
    expect(pendingSeenInPass2).not.toBe(pendingPass1);
    expect(validatedSeenInPass2).not.toBe(validatedPass1);
    expect(rejectedSeenInPass2).not.toBe(rejectedPass1);
    expect(pendingSeenInPass2).toEqual([proposal1]);
    expect(validatedSeenInPass2).toEqual([track1]);
    expect(rejectedSeenInPass2).toEqual([rejected1]);

    // Overwrite channels have only pass 2 values.
    expect(result.prompt).toBe('late night drive v2');
    expect(result.title).toBe('Final Playlist');
    expect(result.moodSummary).toBe('Resolved mood summary');
    expect(result.constraints).toEqual(constraints2);
    expect(result.pendingProposals).toEqual([proposal2]);
    expect(result.validatedTracks).toEqual([track1, track2]);
    expect(result.rejectedTracks).toEqual([]);
    expect(result.gapReport).toEqual(gap2);
    expect(result.finalPlaylist).toEqual(finalPlaylist);

    // Accumulating channels keep history and invariants across passes.
    expect(result.proposedTracks).toEqual([proposal1, proposal2]);
    expect(result.resolvedTracks).toEqual([track1, track2]);
    expect(result.unresolvedProposals).toEqual([unresolved1]);
    expect(result.attribution).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(result.retryCount).toBe(1);
    expect(result.retryOutcome).toBe('succeeded');
    expect(result.metrics).toEqual({
      llmCalls: 2,
      fallbackUsedCount: 1,
      startedAtMs: 1_700_000_000_000,
    });
  });

  it('CA-4: updates retryOutcome to skipped_budget without incrementing retryCount', async () => {
    const graph = new StateGraph(PlaylistGraphState)
      .addNode('skip', () => ({ retryOutcome: 'skipped_budget' as const }))
      .addEdge(START, 'skip')
      .addEdge('skip', END)
      .compile();

    const result = await graph.invoke({});

    expect(result.retryCount).toBe(0);
    expect(result.retryOutcome).toBe('skipped_budget');
    expect(result.metrics.llmCalls).toBe(0);
  });
});
