import { END, START, StateGraph } from '@langchain/langgraph';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogTrackProposal,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import {
  AgentSchemaError,
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  DURATION_TOLERANCE_RATIO,
  MAX_ARTIST_NAME_LENGTH,
  MAX_EXCLUDED_ARTISTS,
  MAX_LLM_RETRIES,
  MAX_MOOD_SUMMARY_LENGTH,
  MAX_MOOD_TAGS,
  MAX_MOOD_TAG_LENGTH,
  MAX_PLAYLIST_TITLE_LENGTH,
  MAX_PROPOSED_TRACKS,
  MAX_SEED_ARTISTS,
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  MAX_TRACK_REASON_LENGTH,
  MAX_TRACK_TITLE_LENGTH,
  MIN_MOOD_TAGS,
  MIN_PROPOSED_TRACKS,
  MIN_TARGET_DURATION_SEC,
  MIN_TARGET_TRACK_COUNT,
  POPULARITY_BALANCES,
  PlaylistGraphState,
  fillGapsOutputSchema,
  formatAgentSchemaIssues,
  mergeCatalogAttribution,
  mergePlaylistMetrics,
  mergeProposedTracks,
  mergeResolvedTracks,
  mergeRetryCount,
  mergeUnresolvedProposals,
  parseFillGapsOutput,
  parseParsedConstraints,
  parsePlanAndProposeOutput,
  parsedConstraintsSchema,
  planAndProposeOutputSchema,
  popularityBalanceSchema,
  proposedTrackSchema,
} from './index';
import type {
  AgentSchemaIssue,
  AgentSchemaName,
  AssembledPlaylist,
  FillGapsOutput,
  ParsedConstraints,
  PlanAndProposeOutput,
  PlaylistGapReport,
  PlaylistGraphMetrics,
  PlaylistGraphMetricsUpdate,
  PlaylistGraphStateType,
  PlaylistGraphUpdateType,
  PlaylistResponseMetrics,
  PopularityBalance,
  ProposedTrack,
  RawFillGapsOutput,
  RawParsedConstraints,
  RawPlanAndProposeOutput,
} from './index';

const STARTED_AT_MS = 1_700_000_000_000;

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

function buildFinalPlaylist(state: PlaylistGraphStateType): AssembledPlaylist {
  const totalDurationSec = state.validatedTracks.reduce((sum, track) => sum + track.durationSec, 0);
  const coverCollageUrls = state.validatedTracks
    .map((track) => track.coverUrl)
    .filter((url): url is string => url !== null)
    .slice(0, 4);

  return {
    title: state.title,
    moodSummary: state.moodSummary,
    coverCollageUrls,
    totalDurationSec,
    trackCount: state.validatedTracks.length,
    fulfillment: {
      status: 'complete',
      reason: null,
      missingTracks: 0,
      missingDurationSec: 0,
      durationDeltaSec: null,
      durationWithinTolerance: null,
    },
    constraintsApplied: state.constraints!,
    attribution: state.attribution,
    metrics: {
      llmCalls: state.metrics.llmCalls,
      retryCount: state.retryCount,
      retryOutcome: state.retryOutcome,
      resolvedCount: state.resolvedTracks.length,
      fallbackUsedCount: state.metrics.fallbackUsedCount,
      latencyMs: 145,
    },
    tracks: [...state.validatedTracks],
  };
}

function routeAfterValidation(state: PlaylistGraphStateType): 'fill_gaps' | 'assemble_response' {
  if (state.gapReport && !state.gapReport.satisfied && state.retryCount < MAX_LLM_RETRIES) {
    return 'fill_gaps';
  }
  return 'assemble_response';
}

describe('src/agent barrel exports', () => {
  it('CA-4: re-exports all public constants, schemas, error class, helpers, reducers, state, and types', () => {
    expect(POPULARITY_BALANCES).toEqual(['hits', 'balanced', 'discovery']);
    expect(DEFAULT_MIN_TRACKS).toBe(10);
    expect(DEFAULT_MAX_TRACKS).toBe(15);
    expect(DURATION_TOLERANCE_RATIO).toBe(0.05);
    expect(MAX_LLM_RETRIES).toBe(1);

    expect(MIN_TARGET_DURATION_SEC).toBe(180);
    expect(MAX_TARGET_DURATION_SEC).toBe(14_400);
    expect(MIN_TARGET_TRACK_COUNT).toBe(1);
    expect(MAX_TARGET_TRACK_COUNT).toBe(50);
    expect(MIN_PROPOSED_TRACKS).toBe(1);
    expect(MAX_PROPOSED_TRACKS).toBe(75);
    expect(MIN_MOOD_TAGS).toBe(1);
    expect(MAX_MOOD_TAGS).toBe(8);
    expect(MAX_SEED_ARTISTS).toBe(10);
    expect(MAX_EXCLUDED_ARTISTS).toBe(10);

    expect(MAX_PLAYLIST_TITLE_LENGTH).toBe(120);
    expect(MAX_MOOD_SUMMARY_LENGTH).toBe(400);
    expect(MAX_TRACK_REASON_LENGTH).toBe(200);
    expect(MAX_ARTIST_NAME_LENGTH).toBe(120);
    expect(MAX_TRACK_TITLE_LENGTH).toBe(160);
    expect(MAX_MOOD_TAG_LENGTH).toBe(40);

    expect(AgentSchemaError).toBeTypeOf('function');
    expect(popularityBalanceSchema).toBeDefined();
    expect(parsedConstraintsSchema).toBeDefined();
    expect(proposedTrackSchema).toBeDefined();
    expect(planAndProposeOutputSchema).toBeDefined();
    expect(fillGapsOutputSchema).toBeDefined();

    expect(formatAgentSchemaIssues).toBeTypeOf('function');
    expect(parseParsedConstraints).toBeTypeOf('function');
    expect(parsePlanAndProposeOutput).toBeTypeOf('function');
    expect(parseFillGapsOutput).toBeTypeOf('function');

    expect(mergeProposedTracks).toBeTypeOf('function');
    expect(mergeResolvedTracks).toBeTypeOf('function');
    expect(mergeUnresolvedProposals).toBeTypeOf('function');
    expect(mergeCatalogAttribution).toBeTypeOf('function');
    expect(mergePlaylistMetrics).toBeTypeOf('function');
    expect(mergeRetryCount).toBeTypeOf('function');
    expect(PlaylistGraphState).toBeDefined();

    expectTypeOf<ProposedTrack>().toExtend<CatalogTrackProposal>();
    expectTypeOf<PopularityBalance>().toEqualTypeOf<'hits' | 'balanced' | 'discovery'>();
    expectTypeOf<AgentSchemaName>().toEqualTypeOf<
      'ParsedConstraints' | 'PlanAndProposeOutput' | 'FillGapsOutput'
    >();
    expectTypeOf<AgentSchemaIssue>().toEqualTypeOf<{
      path: string;
      message: string;
      code: string;
    }>();
    expectTypeOf<RawParsedConstraints>().toBeObject();
    expectTypeOf<RawPlanAndProposeOutput>().toBeObject();
    expectTypeOf<RawFillGapsOutput>().toBeObject();
    expectTypeOf<ParsedConstraints>().toBeObject();
    expectTypeOf<PlanAndProposeOutput>().toBeObject();
    expectTypeOf<FillGapsOutput>().toBeObject();
    expectTypeOf<PlaylistGapReport>().toBeObject();
    expectTypeOf<PlaylistGraphMetrics>().toBeObject();
    expectTypeOf<PlaylistGraphMetricsUpdate>().toBeObject();
    expectTypeOf<PlaylistResponseMetrics>().toBeObject();
    expectTypeOf<AssembledPlaylist>().toBeObject();
    expectTypeOf<PlaylistGraphStateType>().toBeObject();
    expectTypeOf<PlaylistGraphUpdateType>().toBeObject();
  });
});

describe('StateGraph(PlaylistGraphState) offline integration', () => {
  it('CA-1: CA-3: CA-4: runs full 2-pass cycle with fill_gaps without re-processing batch 1, deduplicates ISRC, and preserves iTunes attribution and metrics', async () => {
    const daftPunkItunes = createResolvedTrack({
      isrc: 'GBDUW1300024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      album: 'Random Access Memories',
      durationSec: 337,
      explicit: false,
      popularityRank: 900_000,
      coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/ram/500x500.jpg',
      previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/instant-crush.m4a',
      previewSource: 'itunes',
      externalUrl: 'https://www.deezer.com/track/67238735',
    });
    const daftPunkDuplicateLowerQuality = createResolvedTrack({
      isrc: 'gb-duw-13-00024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      album: 'Random Access Memories',
      durationSec: 337,
      explicit: false,
      popularityRank: 900_000,
      coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/ram/500x500.jpg',
      previewUrl: null,
      previewSource: 'none',
      externalUrl: 'https://www.deezer.com/track/67238735',
    });
    const kendrickExplicit = createResolvedTrack({
      isrc: 'USUM71703085',
      deezerTrackId: '350171591',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      album: 'DAMN.',
      durationSec: 177,
      explicit: true,
    });
    const tameImpalaDeezer = createResolvedTrack({
      isrc: 'AUUM71500394',
      deezerTrackId: '103067844',
      artist: 'Tame Impala',
      title: 'Let It Happen',
      album: 'Currents',
      durationSec: 467,
      explicit: false,
      popularityRank: 880_000,
      coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/currents/500x500.jpg',
      previewUrl: 'https://cdns-preview-b.dzcdn.net/stream/c-let-it-happen.mp3',
      previewSource: 'deezer',
      externalUrl: 'https://www.deezer.com/track/103067844',
    });
    const unresolvedPass1: UnresolvedCatalogProposal = {
      proposal: {
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Classic rock energy to contrast the synths.',
      },
      reason: 'not_found',
    };

    const resolveBatches: ProposedTrack[][] = [];
    const executedNodes: string[] = [];
    let rejectedSeenInFillGaps: ResolvedCatalogTrack[] = [];

    const graph = new StateGraph(PlaylistGraphState)
      .addNode('plan_and_propose', () => {
        executedNodes.push('plan_and_propose');
        const plan = parsePlanAndProposeOutput({
          title: '  Midnight Synth Drive  ',
          moodSummary: '  Warm nocturnal synths without explicit lyrics.  ',
          constraints: {
            targetDurationSec: null,
            targetTrackCount: 2,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['  nocturnal ', ' synth-pop  '],
            seedArtists: null,
            excludedArtists: [],
          },
          proposedTracks: [
            {
              artist: '  Daft Punk ',
              title: ' Instant Crush  ',
              reason: ' Nostalgic vocoder chorus for late-night drives. ',
            },
            {
              artist: 'Kendrick Lamar',
              title: 'HUMBLE.',
              reason: 'High contrast beat to test explicit filtering.',
            },
            {
              artist: 'Soda Stereo',
              title: 'De Música Ligera',
              reason: 'Classic rock energy to contrast the synths.',
            },
          ],
        });

        return {
          title: plan.title,
          moodSummary: plan.moodSummary,
          constraints: plan.constraints,
          pendingProposals: plan.proposedTracks,
          proposedTracks: plan.proposedTracks,
          metrics: { llmCallsDelta: 1, startedAtMs: STARTED_AT_MS },
        };
      })
      .addNode('resolve_catalog', (state) => {
        const pass = resolveBatches.length + 1;
        executedNodes.push(`resolve_catalog#${pass}`);
        resolveBatches.push(state.pendingProposals.map((item) => ({ ...item })));

        if (pass === 1) {
          return {
            resolvedTracks: [daftPunkItunes, kendrickExplicit],
            unresolvedProposals: [unresolvedPass1],
            attribution: {
              providers: ['deezer', 'itunes'],
              deezer: DEEZER_ATTRIBUTION,
              itunes: ITUNES_ATTRIBUTION,
            },
            metrics: { fallbackUsedDelta: 1 },
          };
        }

        return {
          resolvedTracks: [daftPunkDuplicateLowerQuality, tameImpalaDeezer],
          attribution: {
            providers: ['deezer'],
            deezer: DEEZER_ATTRIBUTION,
          },
          metrics: { fallbackUsedDelta: 0 },
        };
      })
      .addNode('validate_and_fit', (state) => {
        const pass = resolveBatches.length;
        executedNodes.push(`validate_and_fit#${pass}`);
        const cleanTracks = state.resolvedTracks.filter((track) => !track.explicit);
        const explicitTracks = state.resolvedTracks.filter((track) => track.explicit);
        const missingTracks = Math.max(
          0,
          (state.constraints?.targetTrackCount ?? 0) - cleanTracks.length,
        );

        return {
          validatedTracks: cleanTracks,
          // Pass 2 reports only rejections from its own pass so overwrite semantics are verified.
          rejectedTracks: pass === 1 ? explicitTracks : [],
          gapReport:
            missingTracks > 0
              ? {
                  satisfied: false,
                  missingTracks,
                  missingDurationSec: 0,
                  reason: 'explicit_track_filtered',
                }
              : {
                  satisfied: true,
                  missingTracks: 0,
                  missingDurationSec: 0,
                },
        };
      })
      .addNode('fill_gaps', (state) => {
        executedNodes.push('fill_gaps');
        rejectedSeenInFillGaps = state.rejectedTracks;
        const fill = parseFillGapsOutput({
          proposedTracks: [
            {
              artist: '  DAFT PUNK ',
              title: 'Instant Crush',
              reason: 'Duplicate proposal that must be ignored in history.',
            },
            {
              artist: '  Tame Impala  ',
              title: '  Let It Happen ',
              reason: '  Hypnotic psychedelic build-up matching the nocturnal mood.  ',
            },
          ],
        });

        return {
          pendingProposals: fill.proposedTracks,
          proposedTracks: fill.proposedTracks,
          retryCount: state.retryCount + 1,
          retryOutcome: 'succeeded',
          metrics: { llmCallsDelta: 1 },
        };
      })
      .addNode('assemble_response', (state) => {
        executedNodes.push('assemble_response');
        return { finalPlaylist: buildFinalPlaylist(state) };
      })
      .addEdge(START, 'plan_and_propose')
      .addEdge('plan_and_propose', 'resolve_catalog')
      .addEdge('resolve_catalog', 'validate_and_fit')
      .addConditionalEdges('validate_and_fit', routeAfterValidation, {
        fill_gaps: 'fill_gaps',
        assemble_response: 'assemble_response',
      })
      .addEdge('fill_gaps', 'resolve_catalog')
      .addEdge('assemble_response', END)
      .compile();

    const result = await graph.invoke({
      prompt: 'musica nocturna para manejar sin letras explicitas',
    });

    expect(executedNodes).toEqual([
      'plan_and_propose',
      'resolve_catalog#1',
      'validate_and_fit#1',
      'fill_gaps',
      'resolve_catalog#2',
      'validate_and_fit#2',
      'assemble_response',
    ]);

    // Pass 2 must only receive batch 2 in pendingProposals (never re-process batch 1).
    expect(resolveBatches).toHaveLength(2);
    expect(resolveBatches[0]).toEqual([
      {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Nostalgic vocoder chorus for late-night drives.',
      },
      {
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'High contrast beat to test explicit filtering.',
      },
      {
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Classic rock energy to contrast the synths.',
      },
    ]);
    expect(resolveBatches[1]).toEqual([
      {
        artist: 'DAFT PUNK',
        title: 'Instant Crush',
        reason: 'Duplicate proposal that must be ignored in history.',
      },
      {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build-up matching the nocturnal mood.',
      },
    ]);

    // Normalized constraints from parsePlanAndProposeOutput (CA-3).
    expect(result.constraints).toEqual({
      targetTrackCount: 2,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['nocturnal', 'synth-pop'],
    });
    expect('targetDurationSec' in result.constraints!).toBe(false);
    expect('seedArtists' in result.constraints!).toBe(false);
    expect('excludedArtists' in result.constraints!).toBe(false);

    // Accumulated history deduplicates repeated proposals and repeated ISRC preferring higher quality.
    expect(result.proposedTracks).toEqual([
      {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Nostalgic vocoder chorus for late-night drives.',
      },
      {
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'High contrast beat to test explicit filtering.',
      },
      {
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Classic rock energy to contrast the synths.',
      },
      {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build-up matching the nocturnal mood.',
      },
    ]);
    expect(result.resolvedTracks).toEqual([daftPunkItunes, kendrickExplicit, tameImpalaDeezer]);
    expect(result.resolvedTracks[0]?.previewSource).toBe('itunes');
    expect(result.unresolvedProposals).toEqual([unresolvedPass1]);

    // Attribution preserves iTunes notice from pass 1 even though pass 2 was Deezer-only.
    expect(result.attribution).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(result.attribution.itunes?.notice).toBe('provided courtesy of iTunes');

    // Overwritten per-pass state reflects pass 2 (pass 1 rejection seen in fill_gaps is replaced).
    expect(rejectedSeenInFillGaps).toEqual([kendrickExplicit]);
    expect(result.title).toBe('Midnight Synth Drive');
    expect(result.moodSummary).toBe('Warm nocturnal synths without explicit lyrics.');
    expect(result.validatedTracks).toEqual([daftPunkItunes, tameImpalaDeezer]);
    expect(result.rejectedTracks).toEqual([]);
    expect(result.gapReport).toEqual({
      satisfied: true,
      missingTracks: 0,
      missingDurationSec: 0,
    });

    // Bounded retries and accumulated delta metrics.
    expect(result.retryCount).toBe(1);
    expect(result.metrics).toEqual({
      llmCalls: 2,
      fallbackUsedCount: 1,
      startedAtMs: STARTED_AT_MS,
    });

    expect(result.finalPlaylist).toEqual({
      title: 'Midnight Synth Drive',
      moodSummary: 'Warm nocturnal synths without explicit lyrics.',
      coverCollageUrls: [daftPunkItunes.coverUrl!, tameImpalaDeezer.coverUrl!],
      totalDurationSec: daftPunkItunes.durationSec + tameImpalaDeezer.durationSec,
      trackCount: 2,
      fulfillment: {
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      },
      constraintsApplied: {
        targetTrackCount: 2,
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['nocturnal', 'synth-pop'],
      },
      attribution: {
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      },
      metrics: {
        llmCalls: 2,
        retryCount: 1,
        retryOutcome: 'succeeded',
        resolvedCount: 3,
        fallbackUsedCount: 1,
        latencyMs: 145,
      },
      tracks: [daftPunkItunes, tameImpalaDeezer],
    });
  });

  it('CA-1: CA-4: skips fill_gaps when satisfied on pass 1 (retryCount === 0 and llmCalls === 1)', async () => {
    const sodaStudio = createResolvedTrack({
      isrc: 'ARBB49000010',
      deezerTrackId: '1001',
      artist: 'Soda Stereo',
      title: 'De Música Ligera',
      album: 'Canción Animal',
      durationSec: 213,
      explicit: false,
    });
    const sodaLive = createResolvedTrack({
      isrc: 'ARBB40700099',
      deezerTrackId: '1003',
      artist: 'Soda Stereo',
      title: 'De Música Ligera (En Vivo)',
      album: 'Me Verás Volver',
      durationSec: 264,
      explicit: false,
    });
    const executedNodes: string[] = [];

    const graph = new StateGraph(PlaylistGraphState)
      .addNode('plan_and_propose', () => {
        executedNodes.push('plan_and_propose');
        const plan = parsePlanAndProposeOutput({
          title: 'Rock en Español Clásico',
          moodSummary: 'Energetic Soda Stereo classics.',
          constraints: {
            targetDurationSec: 480,
            targetTrackCount: 2,
            allowExplicit: false,
            popularityBalance: 'hits',
            moodTags: ['rock', 'classic'],
          },
          proposedTracks: [
            {
              artist: 'Soda Stereo',
              title: 'De Música Ligera',
              reason: 'Essential studio anthem.',
            },
            {
              artist: 'Soda Stereo',
              title: 'De Música Ligera (En Vivo)',
              reason: 'Stadium live rendition.',
            },
          ],
        });

        return {
          title: plan.title,
          moodSummary: plan.moodSummary,
          constraints: plan.constraints,
          pendingProposals: plan.proposedTracks,
          proposedTracks: plan.proposedTracks,
          metrics: { llmCallsDelta: 1, startedAtMs: STARTED_AT_MS },
        };
      })
      .addNode('resolve_catalog', () => {
        executedNodes.push('resolve_catalog');
        return {
          resolvedTracks: [sodaStudio, sodaLive],
          attribution: {
            providers: ['deezer'],
            deezer: DEEZER_ATTRIBUTION,
          },
          metrics: { fallbackUsedDelta: 0 },
        };
      })
      .addNode('validate_and_fit', (state) => {
        executedNodes.push('validate_and_fit');
        return {
          validatedTracks: state.resolvedTracks,
          rejectedTracks: [],
          gapReport: {
            satisfied: true,
            missingTracks: 0,
            missingDurationSec: 0,
          },
        };
      })
      .addNode('fill_gaps', () => {
        executedNodes.push('fill_gaps');
        throw new Error('fill_gaps must not run when pass 1 satisfies constraints');
      })
      .addNode('assemble_response', (state) => {
        executedNodes.push('assemble_response');
        return { finalPlaylist: buildFinalPlaylist(state) };
      })
      .addEdge(START, 'plan_and_propose')
      .addEdge('plan_and_propose', 'resolve_catalog')
      .addEdge('resolve_catalog', 'validate_and_fit')
      .addConditionalEdges('validate_and_fit', routeAfterValidation, {
        fill_gaps: 'fill_gaps',
        assemble_response: 'assemble_response',
      })
      .addEdge('fill_gaps', 'resolve_catalog')
      .addEdge('assemble_response', END)
      .compile();

    const result = await graph.invoke({ prompt: 'rock en espanol clasico' });

    expect(executedNodes).toEqual([
      'plan_and_propose',
      'resolve_catalog',
      'validate_and_fit',
      'assemble_response',
    ]);
    expect(result.retryCount).toBe(0);
    expect(result.metrics).toEqual({
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: STARTED_AT_MS,
    });
    expect(result.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect('itunes' in result.attribution).toBe(false);
    expect(result.resolvedTracks).toEqual([sodaStudio, sodaLive]);
    expect(result.finalPlaylist?.trackCount).toBe(2);
    expect(result.finalPlaylist?.totalDurationSec).toBe(477);
    expect(result.finalPlaylist?.metrics.retryCount).toBe(0);
    expect(result.finalPlaylist?.metrics.llmCalls).toBe(1);
  });

  it('CA-1: stops after MAX_LLM_RETRIES even when gapReport remains unsatisfied', async () => {
    const daftPunk = createResolvedTrack({
      isrc: 'GBDUW1300024',
      deezerTrackId: '67238735',
      artist: 'Daft Punk',
      title: 'Instant Crush',
      explicit: false,
    });
    let fillGapRuns = 0;

    const graph = new StateGraph(PlaylistGraphState)
      .addNode('plan_and_propose', () => ({
        title: 'Short Selection',
        moodSummary: 'Always short of requested track count.',
        constraints: {
          targetTrackCount: 5,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['synth'],
        },
        pendingProposals: [{ artist: 'Daft Punk', title: 'Instant Crush', reason: 'Seed track.' }],
        proposedTracks: [{ artist: 'Daft Punk', title: 'Instant Crush', reason: 'Seed track.' }],
        metrics: { llmCallsDelta: 1, startedAtMs: STARTED_AT_MS },
      }))
      .addNode('resolve_catalog', () => ({
        resolvedTracks: [daftPunk],
        attribution: { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
      }))
      .addNode('validate_and_fit', (state) => ({
        validatedTracks: state.resolvedTracks,
        rejectedTracks: [],
        gapReport: {
          satisfied: false,
          missingTracks: 4,
          missingDurationSec: 0,
          reason: 'insufficient_catalog_matches',
        },
      }))
      .addNode('fill_gaps', (state) => {
        fillGapRuns += 1;
        return {
          pendingProposals: [
            { artist: 'Tame Impala', title: 'Let It Happen', reason: 'Retry candidate.' },
          ],
          proposedTracks: [
            { artist: 'Tame Impala', title: 'Let It Happen', reason: 'Retry candidate.' },
          ],
          retryCount: state.retryCount + 1,
          metrics: { llmCallsDelta: 1 },
        };
      })
      .addNode('assemble_response', (state) => ({
        finalPlaylist: buildFinalPlaylist(state),
      }))
      .addEdge(START, 'plan_and_propose')
      .addEdge('plan_and_propose', 'resolve_catalog')
      .addEdge('resolve_catalog', 'validate_and_fit')
      .addConditionalEdges('validate_and_fit', routeAfterValidation, {
        fill_gaps: 'fill_gaps',
        assemble_response: 'assemble_response',
      })
      .addEdge('fill_gaps', 'resolve_catalog')
      .addEdge('assemble_response', END)
      .compile();

    const result = await graph.invoke({ prompt: '5 synth tracks' });

    expect(fillGapRuns).toBe(MAX_LLM_RETRIES);
    expect(result.retryCount).toBe(MAX_LLM_RETRIES);
    expect(result.metrics.llmCalls).toBe(2);
    expect(result.gapReport?.satisfied).toBe(false);
    expect(result.finalPlaylist?.trackCount).toBe(1);
    expect(result.finalPlaylist?.metrics.retryCount).toBe(1);
  });
});
