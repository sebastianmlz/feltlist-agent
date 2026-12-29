import { HttpStatus, Logger } from '@nestjs/common';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { RunnableConfig } from '@langchain/core/runnables';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  CatalogService,
  DEEZER_ATTRIBUTION,
  DeezerClient,
  ITUNES_ATTRIBUTION,
  type CatalogResolutionResult,
  type CatalogResolveOptions,
  type CatalogTrackProposal,
  type ItunesClient,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import { PipelineMetricsRegistry } from '@/common/pipeline-metrics';
import { AppConfigService, parseEnv } from '@/config';
import { GeminiBudgetService, type GeminiBudgetConsumer } from './gemini-budget.service';
import { LLM_PROVIDER_TOKEN, type LlmProvider, type LlmStructuredRequest } from './llm.types';
import {
  ASSEMBLE_RESPONSE_NODE_NAME,
  type AssembleResponseNodeOptions,
  type InsufficientTracksDetails,
} from './nodes/assemble-response.node';
import {
  FILL_GAPS_NODE_NAME,
  createFillGapsNode,
  type FillGapsNodeOptions,
} from './nodes/fill-gaps.node';
import { createPlanAndProposeNode } from './nodes/plan-and-propose.node';
import { FILL_GAPS_SCHEMA_NAME } from './prompts/fill-gaps.prompt';
import {
  AgentSchemaError,
  type FillGapsOutput,
  type PlanAndProposeOutput,
  type ProposedTrack,
} from './schemas';
import type { CatalogResolver } from './nodes/resolve-catalog.node';
import type { TrackSelectorFn } from './nodes/validate-and-fit.node';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from './state';
import {
  PLAYLIST_GRAPH_OPTIONS_TOKEN,
  PlaylistGraphRunner,
  compilePlaylistGraph,
  routeAfterValidateAndFit,
  type CompiledPlaylistGraph,
  type PlaylistGraphDeps,
  type PlaylistGraphOptions,
  type PlaylistGraphRunOptions,
  type PostValidationRoute,
} from './playlist.graph';

const FIXED_NOW_MS = 1_700_000_000_000;

function createProposal(overrides: Partial<ProposedTrack> = {}): ProposedTrack {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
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
    popularityRank: 850_000,
    coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
    previewUrl: 'https://cdns-preview-d.dzcdn.net/stream/c-instant-crush.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/67238735',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
    ...overrides,
  };
}

function createResolutionResult(
  overrides: Partial<CatalogResolutionResult> = {},
): CatalogResolutionResult {
  const tracks = overrides.tracks ?? [];
  const unresolved = overrides.unresolved ?? [];
  const fallbackUsedCount =
    overrides.stats?.fallbackUsedCount ??
    tracks.filter((track) => track.previewSource === 'itunes').length;
  const missingPreviewCount =
    overrides.stats?.missingPreviewCount ?? tracks.filter((track) => !track.previewUrl).length;

  return {
    tracks,
    unresolved,
    stats: overrides.stats ?? {
      proposedCount: tracks.length + unresolved.length,
      resolvedCount: tracks.length,
      fallbackUsedCount,
      missingPreviewCount,
    },
    attribution: overrides.attribution ?? {
      deezer: DEEZER_ATTRIBUTION,
      providers: fallbackUsedCount > 0 ? ['deezer', 'itunes'] : tracks.length > 0 ? ['deezer'] : [],
      ...(fallbackUsedCount > 0 ? { itunes: ITUNES_ATTRIBUTION } : {}),
    },
  };
}

interface FakeLlmHarness {
  provider: LlmProvider;
  generateStructured: ReturnType<
    typeof vi.fn<(request: LlmStructuredRequest<unknown>) => Promise<unknown>>
  >;
}

function createFakeLlm(
  implementation: (request: LlmStructuredRequest<unknown>) => Promise<unknown>,
): FakeLlmHarness {
  const generateStructured = vi.fn(implementation);
  return {
    provider: {
      generateStructured: async <T>(request: LlmStructuredRequest<T>): Promise<T> => {
        const result = await generateStructured(request);
        return (request.parse ? request.parse(result) : result) as T;
      },
    },
    generateStructured,
  };
}

interface FakeCatalogHarness {
  resolver: CatalogResolver;
  resolveBatch: ReturnType<
    typeof vi.fn<
      (
        proposals: readonly CatalogTrackProposal[],
        options?: CatalogResolveOptions,
      ) => Promise<CatalogResolutionResult>
    >
  >;
}

function createFakeCatalog(
  implementation: (
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ) => Promise<CatalogResolutionResult>,
): FakeCatalogHarness {
  const resolveBatch = vi.fn(implementation);
  return {
    resolver: { resolveBatch },
    resolveBatch,
  };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

describe('playlist.graph', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.reject(new Error('Real network calls are forbidden in playlist.graph.spec.ts')),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('CA-1 & CA-4: exports, type contracts, and lazy compilation', () => {
    it('CA-4: exports PLAYLIST_GRAPH_OPTIONS_TOKEN and matches public type contracts', () => {
      expect(typeof PLAYLIST_GRAPH_OPTIONS_TOKEN).toBe('symbol');
      expect(PLAYLIST_GRAPH_OPTIONS_TOKEN).not.toBe(LLM_PROVIDER_TOKEN);

      expectTypeOf<PlaylistGraphDeps>().toEqualTypeOf<{
        llmProvider: LlmProvider;
        catalogResolver: CatalogResolver;
      }>();
      expectTypeOf<PlaylistGraphRunOptions>().toEqualTypeOf<{
        signal?: AbortSignal;
        deadlineAtMs?: number;
        callbacks?: RunnableConfig['callbacks'];
        tags?: string[];
        metadata?: Record<string, unknown>;
        runName?: string;
      }>();
      expectTypeOf<CompiledPlaylistGraph>().toEqualTypeOf<{
        invoke(
          input: PlaylistGraphUpdateType,
          options?: PlaylistGraphRunOptions,
        ): Promise<PlaylistGraphStateType>;
      }>();
      expectTypeOf(compilePlaylistGraph).returns.toEqualTypeOf<CompiledPlaylistGraph>();
      expectTypeOf<PostValidationRoute>().toEqualTypeOf<
        typeof FILL_GAPS_NODE_NAME | typeof ASSEMBLE_RESPONSE_NODE_NAME
      >();
      expectTypeOf<PlaylistGraphOptions>().toExtend<{
        fillGaps?: FillGapsNodeOptions;
        assembleResponse?: AssembleResponseNodeOptions;
        now?: () => number;
      }>();
      expectTypeOf(routeAfterValidateAndFit).toBeFunction();

      const llm = createFakeLlm(() => Promise.reject(new Error('unused')));
      const catalog = createFakeCatalog(() => Promise.reject(new Error('unused')));
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);
      expectTypeOf(runner.run).toEqualTypeOf<
        (prompt: string, options?: PlaylistGraphRunOptions) => Promise<PlaylistGraphStateType>
      >();
    });

    it('CA-1: compiles and constructs runner lazily without calling LLM or catalog', () => {
      const llm = createFakeLlm(() => Promise.reject(new Error('must not be called')));
      const catalog = createFakeCatalog(() => Promise.reject(new Error('must not be called')));

      const compiled = compilePlaylistGraph({
        llmProvider: llm.provider,
        catalogResolver: catalog.resolver,
      });
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);

      expect(typeof compiled.invoke).toBe('function');
      expect(typeof runner.run).toBe('function');
      expect(llm.generateStructured).not.toHaveBeenCalled();
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  describe('CA-1 & CA-2: linear graph execution and full state preservation', () => {
    it('CA-1, CA-2, CA-3: executes plan_and_propose -> resolve_catalog -> validate_and_fit -> assemble_response and preserves state with partial failures, no-preview tracks, and iTunes fallback', async () => {
      const callOrder: string[] = [];

      const tameProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic pulse for late-night drives.',
      });
      const sodaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Iconic rock groove with clean lyrics.',
      });
      const sodaDuplicate = createProposal({
        artist: '  soda stereo  ',
        title: 'De Musica Ligera',
        reason: 'Duplicate proposal that should be deduplicated before catalog.',
      });
      const kendrickProposal = createProposal({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'High-energy hip-hop track to test explicit filtering.',
      });
      const drakeCollabProposal = createProposal({
        artist: 'Future & Drake',
        title: 'Wait For U',
        reason: 'Collaboration that must be rejected by excludedArtists.',
      });
      const notFoundProposal = createProposal({
        artist: 'Unknown Band',
        title: 'Midnight Ghost',
        reason: 'Nonexistent track producing not_found.',
      });
      const noMatchProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'Música Ligera Fake Cover',
        reason: 'Unmatched cover producing no_match.',
      });
      const deezerErrorProposal = createProposal({
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        reason: 'Transient Deezer failure producing deezer_error.',
      });

      const planOutput: PlanAndProposeOutput = {
        title: 'Nocturnal Clean Gems',
        moodSummary: 'Late-night grooves with zero explicit lyrics and no Drake.',
        constraints: {
          targetTrackCount: 2,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['nocturnal', 'clean'],
          excludedArtists: ['Drake'],
        },
        proposedTracks: [
          tameProposal,
          sodaProposal,
          sodaDuplicate,
          kendrickProposal,
          drakeCollabProposal,
          notFoundProposal,
          noMatchProposal,
          deezerErrorProposal,
        ],
      };

      const tameTrack = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        durationSec: 467,
        explicit: false,
        previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/let-it-happen.m4a',
        previewSource: 'itunes',
        reason: undefined,
      });
      const sodaTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        durationSec: 212,
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
        reason: sodaProposal.reason,
      });
      const kendrickTrack = createTrack({
        isrc: 'USUM71703085',
        deezerTrackId: '350171281',
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        durationSec: 177,
        explicit: true,
        reason: kendrickProposal.reason,
      });
      const drakeCollabTrack = createTrack({
        isrc: 'USSM12203901',
        deezerTrackId: '1732920147',
        artist: 'Future & Drake',
        title: 'Wait For U',
        durationSec: 189,
        explicit: false,
        reason: drakeCollabProposal.reason,
      });

      const unresolved: UnresolvedCatalogProposal[] = [
        { proposal: notFoundProposal, reason: 'not_found' },
        { proposal: noMatchProposal, reason: 'no_match' },
        { proposal: deezerErrorProposal, reason: 'deezer_error' },
      ];

      const llm = createFakeLlm(() => {
        callOrder.push('llm');
        return Promise.resolve(planOutput);
      });
      const catalog = createFakeCatalog(() => {
        callOrder.push('catalog');
        return Promise.resolve(
          createResolutionResult({
            tracks: [tameTrack, sodaTrack, kendrickTrack, drakeCollabTrack],
            unresolved,
            stats: {
              proposedCount: 7,
              resolvedCount: 4,
              fallbackUsedCount: 1,
              missingPreviewCount: 1,
            },
            attribution: {
              providers: ['deezer', 'itunes'],
              deezer: DEEZER_ATTRIBUTION,
              itunes: ITUNES_ATTRIBUTION,
            },
          }),
        );
      });

      const prompt = '3 canciones nocturnas sin letras explícitas ni Drake';
      let clockTick = 0;
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => (clockTick++ === 0 ? FIXED_NOW_MS : FIXED_NOW_MS + 245),
      });

      const finalState = await runner.run(prompt);

      expect(callOrder).toEqual(['llm', 'catalog']);
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);

      const expectedDedupedProposals = [
        tameProposal,
        sodaProposal,
        kendrickProposal,
        drakeCollabProposal,
        notFoundProposal,
        noMatchProposal,
        deezerErrorProposal,
      ];
      expect(catalog.resolveBatch).toHaveBeenCalledWith(
        expectedDedupedProposals,
        expect.objectContaining({
          allowExplicit: false,
        }),
      );

      const expectedTameWithReason: ResolvedCatalogTrack = {
        ...tameTrack,
        reason: tameProposal.reason,
      };

      expect(finalState.prompt).toBe(prompt);
      expect(finalState.title).toBe(planOutput.title);
      expect(finalState.moodSummary).toBe(planOutput.moodSummary);
      expect(finalState.constraints).toEqual(planOutput.constraints);
      expect(finalState.proposedTracks).toEqual(expectedDedupedProposals);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.resolvedTracks).toEqual([
        expectedTameWithReason,
        sodaTrack,
        kendrickTrack,
        drakeCollabTrack,
      ]);
      expect(finalState.unresolvedProposals).toEqual(unresolved);
      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.validatedTracks).toEqual([expectedTameWithReason, sodaTrack]);
      expect(finalState.rejectedTracks).toEqual([kendrickTrack, drakeCollabTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(0);
      expect(finalState.retryOutcome).toBe('not_needed');
      expect(finalState.finalPlaylist).toEqual({
        title: planOutput.title,
        moodSummary: planOutput.moodSummary,
        coverCollageUrls: [
          'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
        ],
        totalDurationSec: 679,
        trackCount: 2,
        fulfillment: {
          status: 'complete',
          reason: null,
          missingTracks: 0,
          missingDurationSec: 0,
          durationDeltaSec: null,
          durationWithinTolerance: null,
        },
        constraintsApplied: planOutput.constraints,
        attribution: {
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          retryCount: 0,
          retryOutcome: 'not_needed',
          resolvedCount: 4,
          fallbackUsedCount: 1,
          latencyMs: 245,
        },
        tracks: [expectedTameWithReason, sodaTrack],
      });
      expect(finalState.finalPlaylist?.tracks[1]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
      });
      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 1,
        startedAtMs: FIXED_NOW_MS,
      });
    });

    it('CA-1 & CA-2: fits targetDurationSec within ±5% favoring discovery tracks without rejecting surplus eligible tracks', async () => {
      const discoveryA = createTrack({
        isrc: 'DISC00000001',
        deezerTrackId: '101',
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        durationSec: 300,
        popularityRank: 100,
        reason: 'Discovery groove 1.',
      });
      const discoveryB = createTrack({
        isrc: 'DISC00000002',
        deezerTrackId: '102',
        artist: 'Parcels',
        title: 'Tieduprightnow',
        durationSec: 300,
        popularityRank: 200,
        reason: 'Discovery groove 2.',
      });
      const discoveryC = createTrack({
        isrc: 'DISC00000003',
        deezerTrackId: '103',
        artist: 'Men I Trust',
        title: 'Show Me How',
        durationSec: 300,
        popularityRank: 300,
        reason: 'Discovery groove 3.',
      });
      const hitD = createTrack({
        isrc: 'HITS00000004',
        deezerTrackId: '201',
        artist: 'Daft Punk',
        title: 'Instant Crush',
        durationSec: 300,
        popularityRank: 850_000,
        reason: 'Popular hit 1.',
      });
      const hitE = createTrack({
        isrc: 'HITS00000005',
        deezerTrackId: '202',
        artist: 'Tame Impala',
        title: 'The Less I Know The Better',
        durationSec: 240,
        popularityRank: 900_000,
        reason: 'Popular hit 2.',
      });
      const hitF = createTrack({
        isrc: 'HITS00000006',
        deezerTrackId: '203',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        durationSec: 210,
        popularityRank: 950_000,
        reason: 'Popular hit 3.',
      });

      const allTracks = [hitD, discoveryA, hitE, discoveryB, hitF, discoveryC];
      const proposals = allTracks.map((track) => ({
        artist: track.artist,
        title: track.title,
        reason: track.reason ?? 'Fits mood.',
      }));

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Deep Discovery Drive',
          moodSummary: 'Underrated indie gems totalling around 15 minutes.',
          constraints: {
            targetDurationSec: 900,
            allowExplicit: true,
            popularityBalance: 'discovery',
            moodTags: ['indie', 'discovery'],
          },
          proposedTracks: proposals,
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: allTracks,
            stats: {
              proposedCount: allTracks.length,
              resolvedCount: allTracks.length,
              fallbackUsedCount: 0,
              missingPreviewCount: 0,
            },
          }),
        ),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { now: () => FIXED_NOW_MS },
      );

      const finalState = await graph.invoke({ prompt: '15 min discovery indie playlist' });

      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(finalState.validatedTracks).toEqual([discoveryA, discoveryB, discoveryC]);
      const totalDuration = finalState.validatedTracks.reduce(
        (sum, track) => sum + track.durationSec,
        0,
      );
      expect(totalDuration).toBeGreaterThanOrEqual(855);
      expect(totalDuration).toBeLessThanOrEqual(945);
      expect(finalState.rejectedTracks).toEqual([]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.gapReport?.reason).toBeUndefined();
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.retryCount).toBe(0);
      expect(finalState.retryOutcome).toBe('not_needed');
      expect(finalState.finalPlaylist).toEqual({
        title: 'Deep Discovery Drive',
        moodSummary: 'Underrated indie gems totalling around 15 minutes.',
        coverCollageUrls: [
          'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
        ],
        totalDurationSec: 900,
        trackCount: 3,
        fulfillment: {
          status: 'complete',
          reason: null,
          missingTracks: 0,
          missingDurationSec: 0,
          durationDeltaSec: 0,
          durationWithinTolerance: true,
        },
        constraintsApplied: {
          targetDurationSec: 900,
          allowExplicit: true,
          popularityBalance: 'discovery',
          moodTags: ['indie', 'discovery'],
        },
        attribution: {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 1,
          retryCount: 0,
          retryOutcome: 'not_needed',
          resolvedCount: 6,
          fallbackUsedCount: 0,
          latencyMs: 0,
        },
        tracks: [discoveryA, discoveryB, discoveryC],
      });
      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 0,
        startedAtMs: FIXED_NOW_MS,
      });
    });

    it('CA-4: rejects with INSUFFICIENT_TRACKS 422 after 1 retry on 100% not_found catalog resolution', async () => {
      const missingOne = createProposal({
        artist: 'Ghost Ensemble',
        title: 'Invisible Signal',
        reason: 'Atmospheric instrumental.',
      });
      const missingTwo = createProposal({
        artist: 'Phantom Quartet',
        title: 'Lost Tape',
        reason: 'Lo-fi dreamscape.',
      });
      const missingThree = createProposal({
        artist: 'Mirage Collective',
        title: 'Zero Echo',
        reason: 'Retry ambient candidate.',
      });
      const missingFour = createProposal({
        artist: 'Hollow Choir',
        title: 'Static Bloom',
        reason: 'Second retry ambient candidate.',
      });
      const firstUnresolved: UnresolvedCatalogProposal[] = [
        { proposal: missingOne, reason: 'not_found' },
        { proposal: missingTwo, reason: 'not_found' },
      ];
      const secondUnresolved: UnresolvedCatalogProposal[] = [
        { proposal: missingThree, reason: 'not_found' },
        { proposal: missingFour, reason: 'not_found' },
      ];

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({
            proposedTracks: [missingThree, missingFour],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Obscure Ambient',
          moodSummary: 'Extremely rare ambient tracks.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'discovery',
            moodTags: ['ambient'],
          },
          proposedTracks: [missingOne, missingTwo],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const isRetry = proposals.some((proposal) => proposal.artist === 'Mirage Collective');
        const unresolved = isRetry ? secondUnresolved : firstUnresolved;
        return Promise.resolve(
          createResolutionResult({
            tracks: [],
            unresolved,
            stats: {
              proposedCount: proposals.length,
              resolvedCount: 0,
              fallbackUsedCount: 0,
              missingPreviewCount: 0,
            },
            attribution: {
              providers: [],
              deezer: DEEZER_ATTRIBUTION,
            },
          }),
        );
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });

      const caught = await captureRejection(runner.run('2 obscure ambient tracks'));

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('INSUFFICIENT_TRACKS');
      expect(exception.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(exception.message).toBe('Could not assemble a playlist with any valid tracks');
      expect(exception.details).toEqual<InsufficientTracksDetails>({
        reason: 'no_resolved_tracks',
        resolvedCount: 0,
        rejectedCount: 0,
        unresolvedCount: 4,
        retryCount: 1,
      });
    });

    it('CA-4: rejects with INSUFFICIENT_TRACKS 422 after 1 retry when all resolved tracks are filtered by allowExplicit: false', async () => {
      const explicitOneProposal = createProposal({
        artist: 'Artist One',
        title: 'Explicit One',
      });
      const explicitTwoProposal = createProposal({
        artist: 'Artist Two',
        title: 'Explicit Two',
      });
      const explicitOneTrack = createTrack({
        isrc: 'EXPLICIT0001',
        deezerTrackId: '901',
        artist: 'Artist One',
        title: 'Explicit One',
        explicit: true,
      });
      const explicitTwoTrack = createTrack({
        isrc: 'EXPLICIT0002',
        deezerTrackId: '902',
        artist: 'Artist Two',
        title: 'Explicit Two',
        explicit: true,
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [explicitTwoProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Clean Only Set',
          moodSummary: 'No explicit lyrics allowed.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['clean'],
          },
          proposedTracks: [explicitOneProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Artist Two' ? explicitTwoTrack : explicitOneTrack;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });

      const caught = await captureRejection(runner.run('2 clean tracks'));

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('INSUFFICIENT_TRACKS');
      expect(exception.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(exception.message).toBe('Could not assemble a playlist with any valid tracks');
      expect(exception.details).toEqual<InsufficientTracksDetails>({
        reason: 'all_tracks_explicit',
        resolvedCount: 2,
        rejectedCount: 2,
        unresolvedCount: 0,
        retryCount: 1,
      });
    });
  });

  describe('CA-1..CA-5: conditional fill_gaps retry loop', () => {
    it('CA-1, CA-3, CA-4: routeAfterValidateAndFit routes strictly based on gapReport and retryCount', () => {
      expect(
        routeAfterValidateAndFit({
          gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
          retryCount: 0,
        }),
      ).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: null,
          retryCount: 0,
        }),
      ).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: {
            satisfied: false,
            missingTracks: 1,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
          retryCount: 0,
        }),
      ).toBe(FILL_GAPS_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: {
            satisfied: false,
            missingTracks: 1,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
          retryCount: 1,
        }),
      ).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 0,
            reason: 'duration_exceeds_target',
          },
          retryCount: 0,
        }),
      ).toBe(FILL_GAPS_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: {
            satisfied: false,
            missingTracks: 0,
            missingDurationSec: 0,
            reason: 'duration_exceeds_target',
          },
          retryCount: 1,
        }),
      ).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      expect(
        routeAfterValidateAndFit({
          gapReport: {
            satisfied: false,
            missingTracks: 1,
            missingDurationSec: 0,
            reason: 'insufficient_tracks',
          },
          retryCount: 0,
          retryOutcome: 'not_needed',
        }),
      ).toBe(FILL_GAPS_NODE_NAME);
      for (const retryOutcome of ['skipped_budget', 'failed', 'succeeded'] as const) {
        expect(
          routeAfterValidateAndFit({
            gapReport: {
              satisfied: false,
              missingTracks: 1,
              missingDurationSec: 0,
              reason: 'insufficient_tracks',
            },
            retryCount: 0,
            retryOutcome,
          }),
        ).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      }
    });

    it('CA-2, CA-3: recovers in 1 retry in count mode, discards duplicates, and accumulates attribution and metrics', async () => {
      const tameProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic synth groove.',
      });
      const sodaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Classic clean rock track.',
      });
      const kendrickProposal = createProposal({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Explicit track filtered out.',
      });
      const drakeCollabProposal = createProposal({
        artist: 'Future & Drake',
        title: 'Wait For U',
        reason: 'Excluded artist track.',
      });
      const notFoundProposal = createProposal({
        artist: 'Unknown Band',
        title: 'Midnight Ghost',
        reason: 'Nonexistent track.',
      });
      const sodaDuplicate = createProposal({
        artist: '  soda stereo  ',
        title: 'De Musica Ligera',
        reason: 'Duplicate proposal that fill_gaps must discard.',
      });
      const khruangbinProposal = createProposal({
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        reason: 'Warm clean groove to complete the set.',
      });

      const tameTrack = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        durationSec: 467,
        explicit: false,
        previewSource: 'deezer',
        reason: tameProposal.reason,
      });
      const sodaTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        durationSec: 212,
        explicit: false,
        previewSource: 'deezer',
        reason: sodaProposal.reason,
      });
      const kendrickTrack = createTrack({
        isrc: 'USUM71703085',
        deezerTrackId: '350171281',
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        durationSec: 177,
        explicit: true,
        reason: kendrickProposal.reason,
      });
      const drakeCollabTrack = createTrack({
        isrc: 'USSM12203901',
        deezerTrackId: '1732920147',
        artist: 'Future & Drake',
        title: 'Wait For U',
        durationSec: 189,
        explicit: false,
        reason: drakeCollabProposal.reason,
      });
      const khruangbinTrack = createTrack({
        isrc: 'GBDUL2000101',
        deezerTrackId: '987654321',
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        durationSec: 342,
        explicit: false,
        previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/time.m4a',
        previewSource: 'itunes',
        reason: khruangbinProposal.reason,
      });

      let capturedFillGapsPrompt = '';
      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          capturedFillGapsPrompt = request.userPrompt;
          return Promise.resolve<FillGapsOutput>({
            proposedTracks: [sodaDuplicate, khruangbinProposal],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Nocturnal Clean Trio',
          moodSummary: 'Three clean late-night tracks.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['nocturnal', 'clean'],
            excludedArtists: ['Drake'],
          },
          proposedTracks: [
            tameProposal,
            sodaProposal,
            kendrickProposal,
            drakeCollabProposal,
            notFoundProposal,
          ],
        });
      });

      const catalog = createFakeCatalog((proposals) => {
        if (proposals.length === 1 && proposals[0]?.artist === 'Khruangbin') {
          return Promise.resolve(
            createResolutionResult({
              tracks: [khruangbinTrack],
              unresolved: [],
              stats: {
                proposedCount: 1,
                resolvedCount: 1,
                fallbackUsedCount: 1,
                missingPreviewCount: 0,
              },
              attribution: {
                providers: ['deezer', 'itunes'],
                deezer: DEEZER_ATTRIBUTION,
                itunes: ITUNES_ATTRIBUTION,
              },
            }),
          );
        }
        return Promise.resolve(
          createResolutionResult({
            tracks: [tameTrack, sodaTrack, kendrickTrack, drakeCollabTrack],
            unresolved: [{ proposal: notFoundProposal, reason: 'not_found' }],
            stats: {
              proposedCount: 5,
              resolvedCount: 4,
              fallbackUsedCount: 0,
              missingPreviewCount: 0,
            },
            attribution: {
              providers: ['deezer'],
              deezer: DEEZER_ATTRIBUTION,
            },
          }),
        );
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });

      const finalState = await runner.run('3 canciones nocturnas sin letras explícitas ni Drake');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenNthCalledWith(
        2,
        [khruangbinProposal],
        expect.objectContaining({
          allowExplicit: false,
        }),
      );
      expect(capturedFillGapsPrompt).toContain('missingTracks: 1');
      expect(capturedFillGapsPrompt).toContain('allowExplicit: false');
      expect(capturedFillGapsPrompt).toContain('excludedArtists: ["Drake"]');
      expect(capturedFillGapsPrompt).toContain('Tame Impala - Let It Happen');
      expect(capturedFillGapsPrompt).toContain('Soda Stereo - De Música Ligera');
      expect(capturedFillGapsPrompt).toContain('Kendrick Lamar - HUMBLE. (explicit)');
      expect(capturedFillGapsPrompt).toContain('Future & Drake - Wait For U (excluded_artist)');
      expect(capturedFillGapsPrompt).toContain('Unknown Band - Midnight Ghost (not_found)');

      expect(finalState.validatedTracks).toEqual([tameTrack, sodaTrack, khruangbinTrack]);
      expect(finalState.rejectedTracks).toEqual([kendrickTrack, drakeCollabTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('succeeded');
      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.finalPlaylist).toEqual({
        title: 'Nocturnal Clean Trio',
        moodSummary: 'Three clean late-night tracks.',
        coverCollageUrls: [
          'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
        ],
        totalDurationSec: 1021,
        trackCount: 3,
        fulfillment: {
          status: 'complete',
          reason: null,
          missingTracks: 0,
          missingDurationSec: 0,
          durationDeltaSec: null,
          durationWithinTolerance: null,
        },
        constraintsApplied: {
          targetTrackCount: 3,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['nocturnal', 'clean'],
          excludedArtists: ['Drake'],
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
          resolvedCount: 5,
          fallbackUsedCount: 1,
          latencyMs: 0,
        },
        tracks: [tameTrack, sodaTrack, khruangbinTrack],
      });
      expect(finalState.metrics).toEqual({
        llmCalls: 2,
        fallbackUsedCount: 1,
        startedAtMs: FIXED_NOW_MS,
      });
    });

    it('CA-2, CA-3: recovers in 1 retry when pass 1 has insufficient_duration', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const secondProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const firstTrack = createTrack({
        isrc: 'DUR000000001',
        deezerTrackId: '1',
        artist: 'Artist One',
        title: 'Track One',
        durationSec: 300,
      });
      const secondTrack = createTrack({
        isrc: 'DUR000000002',
        deezerTrackId: '2',
        artist: 'Artist Two',
        title: 'Track Two',
        durationSec: 305,
      });

      let capturedFillGapsPrompt = '';
      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          capturedFillGapsPrompt = request.userPrompt;
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [secondProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Ten Minute Focus',
          moodSummary: 'Ten minutes of steady focus music.',
          constraints: {
            targetDurationSec: 600,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['focus'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Artist Two' ? secondTrack : firstTrack;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('10 minutes of focus music');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(capturedFillGapsPrompt).toContain('reason: insufficient_duration');
      expect(capturedFillGapsPrompt).toContain('missingDurationSec: 300');
      expect(finalState.validatedTracks).toEqual([firstTrack, secondTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('succeeded');
      expect(finalState.finalPlaylist).toMatchObject({
        title: 'Ten Minute Focus',
        trackCount: 2,
        totalDurationSec: 605,
        fulfillment: {
          status: 'complete',
          reason: null,
          missingTracks: 0,
          missingDurationSec: 0,
          durationDeltaSec: 5,
          durationWithinTolerance: true,
        },
        metrics: {
          llmCalls: 2,
          retryCount: 1,
          retryOutcome: 'succeeded',
          resolvedCount: 2,
          fallbackUsedCount: 0,
          latencyMs: 0,
        },
        tracks: [firstTrack, secondTrack],
      });
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-2, CA-3: recovers in 1 retry when pass 1 has duration_exceeds_target by requesting shorter tracks', async () => {
      const longProposal = createProposal({ artist: 'Long Artist', title: 'Epic Song' });
      const shortProposal = createProposal({ artist: 'Short Artist', title: 'Tight Song' });
      const longTrack = createTrack({
        isrc: 'EXC000000001',
        deezerTrackId: '11',
        artist: 'Long Artist',
        title: 'Epic Song',
        durationSec: 400,
      });
      const shortTrack = createTrack({
        isrc: 'EXC000000002',
        deezerTrackId: '12',
        artist: 'Short Artist',
        title: 'Tight Song',
        durationSec: 295,
      });

      let capturedFillGapsPrompt = '';
      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          capturedFillGapsPrompt = request.userPrompt;
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [shortProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Five Minute Sprint',
          moodSummary: 'Single short track around five minutes.',
          constraints: {
            targetDurationSec: 300,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['sprint'],
          },
          proposedTracks: [longProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Short Artist' ? shortTrack : longTrack;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('5 minute sprint track');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(capturedFillGapsPrompt).toContain('reason: duration_exceeds_target');
      expect(capturedFillGapsPrompt).toContain('shorter tracks');
      expect(capturedFillGapsPrompt).toContain('315s');
      expect(finalState.validatedTracks).toEqual([shortTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('succeeded');
      expect(finalState.finalPlaylist).toMatchObject({
        title: 'Five Minute Sprint',
        trackCount: 1,
        totalDurationSec: 295,
        fulfillment: {
          status: 'complete',
          reason: null,
          missingTracks: 0,
          missingDurationSec: 0,
          durationDeltaSec: -5,
          durationWithinTolerance: true,
        },
        metrics: {
          llmCalls: 2,
          retryCount: 1,
          retryOutcome: 'succeeded',
          resolvedCount: 2,
          fallbackUsedCount: 0,
          latencyMs: 0,
        },
        tracks: [shortTrack],
      });
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-4: caps retries at retryCount 1 and llmCalls 2 when a partial gap persists after pass 2', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const secondProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const firstTrack = createTrack({
        isrc: 'CAP000000001',
        deezerTrackId: '21',
        artist: 'Artist One',
        title: 'Track One',
      });
      const secondTrack = createTrack({
        isrc: 'CAP000000002',
        deezerTrackId: '22',
        artist: 'Artist Two',
        title: 'Track Two',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [secondProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Incomplete Trio',
          moodSummary: 'Still missing one track after retry.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Artist Two' ? secondTrack : firstTrack;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('3 indie tracks');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(finalState.validatedTracks).toEqual([firstTrack, secondTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: false,
        missingTracks: 1,
        missingDurationSec: 0,
        reason: 'insufficient_tracks',
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('succeeded');
      expect(finalState.finalPlaylist).toMatchObject({
        title: 'Incomplete Trio',
        trackCount: 2,
        totalDurationSec: 674,
        fulfillment: {
          status: 'partial',
          reason: 'insufficient_tracks',
          missingTracks: 1,
          missingDurationSec: 0,
          durationDeltaSec: null,
          durationWithinTolerance: null,
        },
        metrics: {
          llmCalls: 2,
          retryCount: 1,
          retryOutcome: 'succeeded',
          resolvedCount: 2,
          fallbackUsedCount: 0,
          latencyMs: 0,
        },
        tracks: [firstTrack, secondTrack],
      });
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-5: degrades gracefully when fill_gaps throws LLM_QUOTA_EXCEEDED and pass 1 has valid tracks', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const secondProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const firstTrack = createTrack({
        isrc: 'DEG000000001',
        deezerTrackId: '31',
        artist: 'Artist One',
        title: 'Track One',
      });
      const secondTrack = createTrack({
        isrc: 'DEG000000002',
        deezerTrackId: '32',
        artist: 'Artist Two',
        title: 'Track Two',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(
            new DomainException(
              'LLM_QUOTA_EXCEEDED',
              'LLM quota exceeded',
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          );
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Graceful Partial Set',
          moodSummary: 'Preserves pass 1 tracks on retry quota error.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['chill'],
          },
          proposedTracks: [firstProposal, secondProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack, secondTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('3 chill tracks');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(finalState.validatedTracks).toEqual([firstTrack, secondTrack]);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('failed');
      expect(finalState.finalPlaylist?.trackCount).toBe(2);
      expect(finalState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 1,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(finalState.finalPlaylist?.metrics.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.metrics.retryOutcome).toBe('failed');
      expect(finalState.finalPlaylist?.metrics.llmCalls).toBe(2);
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-5: propagates exact LLM_UNAVAILABLE DomainException from fill_gaps when pass 1 has zero valid tracks', async () => {
      const missingProposal = createProposal({ artist: 'Ghost', title: 'Missing' });
      const retryError = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM service unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(retryError);
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Empty First Pass',
          moodSummary: 'Triggers strict propagation on retry failure.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['ambient'],
          },
          proposedTracks: [missingProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [],
            unresolved: [{ proposal: missingProposal, reason: 'not_found' }],
          }),
        ),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const caught = await captureRejection(runner.run('2 ambient tracks'));

      expect(caught).toBe(retryError);
      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
    });

    it('CA-5: skips second catalog call when fill_gaps returns only duplicate proposals', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'DUP000000001',
        deezerTrackId: '41',
        artist: 'Artist One',
        title: 'Track One',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({
            proposedTracks: [createProposal({ artist: '  artist one ', title: 'track one' })],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Duplicate Retry Set',
          moodSummary: 'LLM only repeats already-proposed tracks.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['rock'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('2 rock tracks');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(finalState.validatedTracks).toEqual([firstTrack]);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.trackCount).toBe(1);
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-5: degrades gracefully when resolve_catalog throws CATALOG_UNAVAILABLE during pass 2', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const secondProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const retryProposal = createProposal({ artist: 'Artist Three', title: 'Track Three' });
      const firstTrack = createTrack({
        isrc: 'CAT000000001',
        deezerTrackId: '51',
        artist: 'Artist One',
        title: 'Track One',
      });
      const secondTrack = createTrack({
        isrc: 'CAT000000002',
        deezerTrackId: '52',
        artist: 'Artist Two',
        title: 'Track Two',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [retryProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Catalog Outage On Retry',
          moodSummary: 'Preserves pass 1 tracks when pass 2 catalog fails.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['jazz'],
          },
          proposedTracks: [firstProposal, secondProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        if (proposals.some((proposal) => proposal.artist === 'Artist Three')) {
          return Promise.reject(
            new DomainException(
              'CATALOG_UNAVAILABLE',
              'Music catalog provider (Deezer) is currently unavailable',
              HttpStatus.SERVICE_UNAVAILABLE,
            ),
          );
        }
        return Promise.resolve(createResolutionResult({ tracks: [firstTrack, secondTrack] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('3 jazz tracks');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(finalState.validatedTracks).toEqual([firstTrack, secondTrack]);
      expect(finalState.unresolvedProposals).toEqual([
        { proposal: retryProposal, reason: 'deezer_error' },
      ]);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.trackCount).toBe(2);
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-5: forwards options.fillGaps (temperature, timeoutMs) and options.signal to fill_gaps', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const secondProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const firstTrack = createTrack({
        isrc: 'OPT000000001',
        deezerTrackId: '61',
        artist: 'Artist One',
        title: 'Track One',
      });
      const secondTrack = createTrack({
        isrc: 'OPT000000002',
        deezerTrackId: '62',
        artist: 'Artist Two',
        title: 'Track Two',
      });

      const controller = new AbortController();
      let capturedFillGapsRequest: LlmStructuredRequest<unknown> | undefined;

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          capturedFillGapsRequest = request;
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [secondProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'FillGaps Options Test',
          moodSummary: 'Checks fillGaps option and signal forwarding.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['pop'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Artist Two' ? secondTrack : firstTrack;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
        fillGaps: { temperature: 0.7, timeoutMs: 9_000 },
      });
      const finalState = await runner.run('2 pop tracks', { signal: controller.signal });

      expect(capturedFillGapsRequest).toEqual(
        expect.objectContaining({
          schemaName: FILL_GAPS_SCHEMA_NAME,
          temperature: 0.7,
          timeoutMs: 9_000,
        }),
      );
      expect(capturedFillGapsRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(capturedFillGapsRequest?.signal?.aborted).toBe(false);
      expect(finalState.gapReport?.satisfied).toBe(true);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.trackCount).toBe(2);
      expect(finalState.metrics.llmCalls).toBe(2);
    });

    it('CA-5: propagates AbortError without degrading when signal aborts during fill_gaps', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'ABT000000001',
        deezerTrackId: '71',
        artist: 'Artist One',
        title: 'Track One',
      });

      const controller = new AbortController();
      let markRetryStarted: (() => void) | undefined;
      const retryStarted = new Promise<void>((resolve) => {
        markRetryStarted = resolve;
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          markRetryStarted?.();
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(createAbortError());
            if (request.signal?.aborted) {
              onAbort();
              return;
            }
            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Abort During Retry',
          moodSummary: 'Abort must not degrade even with pass 1 tracks.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['synth'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const pending = runner.run('2 synth tracks', { signal: controller.signal });

      const started = await Promise.race([
        retryStarted.then(() => true),
        pending.then(() => false),
      ]);
      expect(started).toBe(true);
      controller.abort();

      const caught = await captureRejection(pending);
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('REQUEST_TIMEOUT');
      expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(domainError.message).toBe('Playlist generation timed out');
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
    });

    it('CA-2: does not reintroduce an excluded artist credited in title during fill_gaps retry', async () => {
      const validOneProposal = createProposal({
        artist: 'Clara',
        title: 'Brisa de Tarde',
        reason: 'Warm acoustic groove.',
      });
      const brunoPass1Proposal = createProposal({
        artist: 'Alba',
        title: 'Luz (feat. Bruno)',
        reason: 'Excluded guest in title on pass 1.',
      });
      const brunoPass2Proposal = createProposal({
        artist: 'Elena',
        title: 'Noche (ft. Bruno)',
        reason: 'Excluded guest in title on fill_gaps retry.',
      });
      const validTwoProposal = createProposal({
        artist: 'Nora',
        title: 'Costa Calma',
        reason: 'Clean replacement track.',
      });

      const validOneTrack = createTrack({
        isrc: 'USNBR2400001',
        deezerTrackId: '301',
        artist: 'Clara',
        title: 'Brisa de Tarde',
        reason: validOneProposal.reason,
      });
      const brunoPass1Track = createTrack({
        isrc: 'USNBR2400002',
        deezerTrackId: '302',
        artist: 'Alba',
        title: 'Luz (feat. Bruno)',
        reason: brunoPass1Proposal.reason,
      });
      const brunoPass2Track = createTrack({
        isrc: 'USNBR2400003',
        deezerTrackId: '303',
        artist: 'Elena',
        title: 'Noche (ft. Bruno)',
        reason: brunoPass2Proposal.reason,
      });
      const validTwoTrack = createTrack({
        isrc: 'USNBR2400004',
        deezerTrackId: '304',
        artist: 'Nora',
        title: 'Costa Calma',
        reason: validTwoProposal.reason,
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({
            proposedTracks: [brunoPass2Proposal, validTwoProposal],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Sin Bruno',
          moodSummary: 'Two calm tracks with Bruno excluded.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['calm'],
            excludedArtists: ['Bruno'],
          },
          proposedTracks: [validOneProposal, brunoPass1Proposal],
        });
      });

      const catalog = createFakeCatalog((proposals) => {
        if (proposals.some((proposal) => proposal.artist === 'Elena')) {
          return Promise.resolve(
            createResolutionResult({ tracks: [brunoPass2Track, validTwoTrack] }),
          );
        }
        return Promise.resolve(
          createResolutionResult({ tracks: [validOneTrack, brunoPass1Track] }),
        );
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const finalState = await runner.run('2 calm songs without Bruno');

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(finalState.validatedTracks).toEqual([validOneTrack, validTwoTrack]);
      expect(finalState.finalPlaylist?.tracks).toEqual([validOneTrack, validTwoTrack]);
      expect(finalState.rejectedTracks).toEqual([brunoPass1Track, brunoPass2Track]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.metrics.llmCalls).toBe(2);
      expect(finalState.finalPlaylist?.metrics.llmCalls).toBe(2);
    });
  });

  describe('CA-1 & CA-2: options forwarding, startedAtMs, AbortSignal, and run isolation', () => {
    it('CA-2: initializes metrics.startedAtMs from runner options.now without letting plan_and_propose overwrite it and forwards node options', async () => {
      const proposal = createProposal();
      const resolvedTrack = createTrack();
      const customSelectTracks = vi.fn<TrackSelectorFn>((eligibleTracks) => ({
        selectedTracks: [...eligibleTracks],
        gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
      }));

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Option Check',
          moodSummary: 'Verifies option forwarding.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'hits',
            moodTags: ['synth'],
          },
          proposedTracks: [proposal],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [resolvedTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => 1_700_000_000_123,
        planAndPropose: {
          temperature: 0.4,
          timeoutMs: 12_000,
          now: () => 1_700_000_999_999,
        },
        resolveCatalog: {
          resolveOptions: {
            concurrency: 2,
          },
        },
        validateAndFit: {
          selectTracks: customSelectTracks,
        },
      });

      const finalState = await runner.run('synth hits');

      expect(llm.generateStructured).toHaveBeenCalledWith(
        expect.objectContaining({
          temperature: 0.4,
          timeoutMs: 12_000,
        }),
      );
      expect(catalog.resolveBatch).toHaveBeenCalledWith(
        [proposal],
        expect.objectContaining({
          concurrency: 2,
          allowExplicit: true,
        }),
      );
      expect(customSelectTracks).toHaveBeenCalledTimes(1);
      expect(finalState.metrics.startedAtMs).toBe(1_700_000_000_123);
    });

    it('CA-1: gives options.planAndPropose.now precedence over options.now when invoking compilePlaylistGraph directly', async () => {
      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Precedence Test',
          moodSummary: 'Checks node now override.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['rock'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        {
          now: () => 1_700_000_000_100,
          planAndPropose: {
            now: () => 1_700_000_000_200,
          },
        },
      );

      const finalState = await graph.invoke({ prompt: 'rock anthem' });
      expect(finalState.metrics.startedAtMs).toBe(1_700_000_000_200);
    });

    it('CA-2, CA-3: gives options.assembleResponse.now precedence over options.now when computing finalPlaylist.metrics.latencyMs', async () => {
      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Assemble Clock Precedence',
          moodSummary: 'Checks assembleResponse now override.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['rock'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => 1_700_000_000_100,
        assembleResponse: {
          now: () => 1_700_000_000_350,
        },
      });

      const finalState = await runner.run('rock anthem');
      expect(finalState.metrics.startedAtMs).toBe(1_700_000_000_100);
      expect(finalState.finalPlaylist?.metrics.latencyMs).toBe(250);
    });

    it('CA-2: isolates consecutive and concurrent runs on the same PlaylistGraphRunner instance', async () => {
      let clockTick = 1_700_000_010_000;
      const now = () => {
        clockTick += 1_000;
        return clockTick;
      };

      const alphaProposal = createProposal({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Run alpha track.',
      });
      const betaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Run beta track.',
      });
      const alphaTrack = createTrack({
        isrc: 'GBDUW1300024',
        deezerTrackId: '67238735',
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewSource: 'deezer',
      });
      const betaTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/musica-ligera.m4a',
        previewSource: 'itunes',
      });
      const betaUnresolvedProposal = createProposal({
        artist: 'Unknown Beta',
        title: 'Missing Beta',
      });
      const betaUnresolved: UnresolvedCatalogProposal = {
        proposal: betaUnresolvedProposal,
        reason: 'not_found',
      };

      const llm = createFakeLlm((request) => {
        if (request.userPrompt.includes('alpha')) {
          return Promise.resolve<PlanAndProposeOutput>({
            title: 'Alpha Playlist',
            moodSummary: 'Alpha mood.',
            constraints: {
              targetTrackCount: 1,
              allowExplicit: true,
              popularityBalance: 'hits',
              moodTags: ['alpha'],
            },
            proposedTracks: [alphaProposal],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Beta Playlist',
          moodSummary: 'Beta mood.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'discovery',
            moodTags: ['beta'],
          },
          proposedTracks: [betaProposal, betaUnresolvedProposal],
        });
      });

      const catalog = createFakeCatalog(async (proposals) => {
        const isAlpha = proposals.some((proposal) => proposal.artist === 'Daft Punk');
        if (isAlpha) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return createResolutionResult({
            tracks: [alphaTrack],
            unresolved: [],
            stats: {
              proposedCount: 1,
              resolvedCount: 1,
              fallbackUsedCount: 0,
              missingPreviewCount: 0,
            },
            attribution: {
              providers: ['deezer'],
              deezer: DEEZER_ATTRIBUTION,
            },
          });
        }
        return createResolutionResult({
          tracks: [betaTrack],
          unresolved: [betaUnresolved],
          stats: {
            proposedCount: 2,
            resolvedCount: 1,
            fallbackUsedCount: 1,
            missingPreviewCount: 0,
          },
          attribution: {
            providers: ['deezer', 'itunes'],
            deezer: DEEZER_ATTRIBUTION,
            itunes: ITUNES_ATTRIBUTION,
          },
        });
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, { now });

      const first = await runner.run('alpha first');
      const second = await runner.run('beta second');
      const [concurrentAlpha, concurrentBeta] = await Promise.all([
        runner.run('alpha concurrent'),
        runner.run('beta concurrent'),
      ]);

      expect(first.proposedTracks).toEqual([alphaProposal]);
      expect(first.resolvedTracks).toEqual([alphaTrack]);
      expect(first.unresolvedProposals).toEqual([]);
      expect(first.attribution).toEqual({ providers: ['deezer'], deezer: DEEZER_ATTRIBUTION });
      expect(first.metrics).toMatchObject({
        llmCalls: 1,
        fallbackUsedCount: 0,
      });
      expect(first.finalPlaylist?.metrics.latencyMs).toBeGreaterThanOrEqual(0);

      expect(second.proposedTracks).toEqual([betaProposal, betaUnresolvedProposal]);
      expect(second.resolvedTracks).toEqual([betaTrack]);
      expect(second.unresolvedProposals).toEqual([betaUnresolved]);
      expect(second.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(second.metrics).toMatchObject({
        llmCalls: 1,
        fallbackUsedCount: 1,
      });
      expect(second.finalPlaylist?.metrics.latencyMs).toBeGreaterThanOrEqual(0);

      expect(concurrentAlpha.proposedTracks).toEqual([alphaProposal]);
      expect(concurrentAlpha.resolvedTracks).toEqual([alphaTrack]);
      expect(concurrentAlpha.unresolvedProposals).toEqual([]);
      expect(concurrentAlpha.attribution.providers).toEqual(['deezer']);
      expect(concurrentAlpha.metrics).toMatchObject({
        llmCalls: 1,
        fallbackUsedCount: 0,
      });
      expect(concurrentAlpha.finalPlaylist?.metrics.latencyMs).toBeGreaterThanOrEqual(0);

      expect(concurrentBeta.proposedTracks).toEqual([betaProposal, betaUnresolvedProposal]);
      expect(concurrentBeta.resolvedTracks).toEqual([betaTrack]);
      expect(concurrentBeta.unresolvedProposals).toEqual([betaUnresolved]);
      expect(concurrentBeta.attribution.providers).toEqual(['deezer', 'itunes']);
      expect(concurrentBeta.metrics).toMatchObject({
        llmCalls: 1,
        fallbackUsedCount: 1,
      });
      expect(concurrentBeta.finalPlaylist?.metrics.latencyMs).toBeGreaterThanOrEqual(0);

      const startedTimestamps = new Set([
        first.metrics.startedAtMs,
        second.metrics.startedAtMs,
        concurrentAlpha.metrics.startedAtMs,
        concurrentBeta.metrics.startedAtMs,
      ]);
      expect(startedTimestamps.size).toBe(4);
      expect(first.metrics.startedAtMs).toBeLessThan(second.metrics.startedAtMs);
    });

    it('CA-2: forwards options.signal to LangGraph and LlmProvider and aborts an in-flight call', async () => {
      let capturedSignal: AbortSignal | undefined;
      let markSignalCaptured: (() => void) | undefined;
      const signalCaptured = new Promise<void>((resolve) => {
        markSignalCaptured = resolve;
      });
      const controller = new AbortController();

      const llm = createFakeLlm((request) => {
        capturedSignal = request.signal;
        markSignalCaptured?.();
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(createAbortError());
          if (request.signal?.aborted) {
            onAbort();
            return;
          }
          request.signal?.addEventListener('abort', onAbort, { once: true });
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not run after abort')),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);
      const pending = runner.run('late night synthwave', { signal: controller.signal });

      await signalCaptured;
      controller.abort();

      const caught = await captureRejection(pending);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(true);
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('REQUEST_TIMEOUT');
      expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(domainError.message).toBe('Playlist generation timed out');
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
    });

    it('CA-1: maps already-aborted signal and native AbortError from graph.invoke to 504 REQUEST_TIMEOUT', async () => {
      const llm = createFakeLlm(() => Promise.reject(new Error('must not be called')));
      const catalog = createFakeCatalog(() => Promise.reject(new Error('must not be called')));
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });

      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      const caughtPreAborted = await captureRejection(
        runner.run('already aborted prompt', { signal: alreadyAborted.signal }),
      );
      expect(caughtPreAborted).toBeInstanceOf(DomainException);
      expect((caughtPreAborted as DomainException).code).toBe('REQUEST_TIMEOUT');
      expect((caughtPreAborted as DomainException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(llm.generateStructured).not.toHaveBeenCalled();

      const compiledGraph = (runner as unknown as { graph: CompiledPlaylistGraph }).graph;
      const invokeSpy = vi.spyOn(compiledGraph, 'invoke').mockRejectedValueOnce(createAbortError());
      const caughtInvokeAbort = await captureRejection(runner.run('abort inside pregel'));

      expect(invokeSpy).toHaveBeenCalledTimes(1);
      expect(caughtInvokeAbort).toBeInstanceOf(DomainException);
      const domainError = caughtInvokeAbort as DomainException;
      expect(domainError.code).toBe('REQUEST_TIMEOUT');
      expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(domainError.message).toBe('Playlist generation timed out');
    });

    it('CA-1, CA-2: forwards options.deadlineAtMs via configurable.deadlineAtMs to graph.invoke and catalog node', async () => {
      const deadlineAtMs = FIXED_NOW_MS + 25_000;
      const track = createTrack();
      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Deadline Forwarded',
          moodSummary: 'Verifies configurable deadlineAtMs propagation.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['focus'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [track] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const compiledGraph = (runner as unknown as { graph: CompiledPlaylistGraph }).graph;
      const invokeSpy = vi.spyOn(compiledGraph, 'invoke');

      const state = await runner.run('focus music with deadline', { deadlineAtMs });

      expect(state.finalPlaylist?.trackCount).toBe(1);
      expect(invokeSpy).toHaveBeenCalledWith(
        { prompt: 'focus music with deadline', metrics: { startedAtMs: FIXED_NOW_MS } },
        { configurable: { deadlineAtMs } },
      );
      expect(catalog.resolveBatch).toHaveBeenCalledWith(
        [createProposal()],
        expect.objectContaining({
          allowExplicit: true,
          deadlineAtMs,
        }),
      );
    });

    it('CA-3: passes undefined invoke options when runner.run is called without optional fields', async () => {
      const track = createTrack();
      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Default Options Set',
          moodSummary: 'Plain run without tracing.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['calm'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [track] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const compiledGraph = (runner as unknown as { graph: CompiledPlaylistGraph }).graph;
      const invokeSpy = vi.spyOn(compiledGraph, 'invoke');

      await runner.run('plain calm prompt');

      expect(invokeSpy).toHaveBeenCalledTimes(1);
      expect(invokeSpy).toHaveBeenCalledWith(
        { prompt: 'plain calm prompt', metrics: { startedAtMs: FIXED_NOW_MS } },
        undefined,
      );
    });

    it('CA-2 & CA-3: forwards callbacks, tags, metadata, runName, and signal when explicitly provided', async () => {
      const track = createTrack();
      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Traced Eval Set',
          moodSummary: 'Run with explicit tracing options.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['focus'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [track] })),
      );

      const controller = new AbortController();
      const handleChainStart = vi.fn();
      const handler = BaseCallbackHandler.fromMethods({ handleChainStart });
      const tags = ['feltlist-eval', 'case-1'];
      const metadata = { evalRunId: 'run-1', caseId: 'case-1', synthetic: true };
      const runName = 'eval:case-1';

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const compiledGraph = (runner as unknown as { graph: CompiledPlaylistGraph }).graph;
      const invokeSpy = vi.spyOn(compiledGraph, 'invoke');

      const state = await runner.run('focus music for eval', {
        signal: controller.signal,
        callbacks: [handler],
        tags,
        metadata,
        runName,
      });

      expect(state.finalPlaylist?.trackCount).toBe(1);
      expect(invokeSpy).toHaveBeenCalledTimes(1);
      expect(invokeSpy).toHaveBeenCalledWith(
        { prompt: 'focus music for eval', metrics: { startedAtMs: FIXED_NOW_MS } },
        {
          signal: controller.signal,
          callbacks: [handler],
          tags,
          metadata,
          runName,
        },
      );
      expect(handleChainStart).toHaveBeenCalled();
    });
  });

  describe('CA-3: transparent propagation of DomainException and unexpected errors', () => {
    it('CA-3: rejects blank and >1000-character prompts with VALIDATION_ERROR 400 and 0 LLM/catalog calls', async () => {
      const llm = createFakeLlm(() => Promise.reject(new Error('LLM must not be called')));
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not be called')),
      );
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);

      for (const badPrompt of ['   ', 'a'.repeat(1001)]) {
        const caught = await captureRejection(runner.run(badPrompt));
        expect(caught).toBeInstanceOf(DomainException);
        const domainError = caught as DomainException;
        expect(domainError.code).toBe('VALIDATION_ERROR');
        expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      }

      expect(llm.generateStructured).not.toHaveBeenCalled();
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
    });

    it('CA-3: propagates LLM_QUOTA_EXCEEDED 429 with exact same reference and details without calling catalog', async () => {
      const quotaError = new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'LLM quota exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
        { retryAfterSec: 45 },
      );
      const llm = createFakeLlm(() => Promise.reject(quotaError));
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not be called')),
      );
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);

      const caught = await captureRejection(runner.run('upbeat workout hits'));

      expect(caught).toBe(quotaError);
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
    });

    it('CA-3: propagates LLM_UNAVAILABLE 504 timeout and 503 service errors with exact same reference', async () => {
      const timeoutError = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM request timed out',
        HttpStatus.GATEWAY_TIMEOUT,
      );
      const invalidOutputError = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM returned invalid output',
        HttpStatus.SERVICE_UNAVAILABLE,
      );

      for (const expectedError of [timeoutError, invalidOutputError]) {
        const llm = createFakeLlm(() => Promise.reject(expectedError));
        const catalog = createFakeCatalog(() =>
          Promise.reject(new Error('Catalog must not be called')),
        );
        const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver);

        const caught = await captureRejection(runner.run('calm piano study'));

        expect(caught).toBe(expectedError);
        expect(llm.generateStructured).toHaveBeenCalledTimes(1);
        expect(catalog.resolveBatch).not.toHaveBeenCalled();
      }
    });

    it('CA-3: propagates CATALOG_UNAVAILABLE 503 on pass 1 with exact same reference and stops before validate_and_fit', async () => {
      const catalogError = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Music catalog provider (Deezer) is currently unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
        { attemptedCount: 3, failedCount: 3 },
      );
      const selectTracksSpy = vi.fn<TrackSelectorFn>(() => ({
        selectedTracks: [],
        gapReport: { satisfied: false, missingTracks: 0, missingDurationSec: 0 },
      }));

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Road Trip',
          moodSummary: 'Classic road trip tracks.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: true,
            popularityBalance: 'hits',
            moodTags: ['roadtrip'],
          },
          proposedTracks: [
            createProposal({ artist: 'Daft Punk', title: 'Instant Crush' }),
            createProposal({ artist: 'Tame Impala', title: 'Let It Happen' }),
            createProposal({ artist: 'Soda Stereo', title: 'De Música Ligera' }),
          ],
        }),
      );
      const catalog = createFakeCatalog(() => Promise.reject(catalogError));
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        validateAndFit: { selectTracks: selectTracksSpy },
      });

      const caught = await captureRejection(runner.run('classic road trip'));

      expect(caught).toBe(catalogError);
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(selectTracksSpy).not.toHaveBeenCalled();
    });

    it('CA-3: propagates unexpected non-DomainException Error with exact same reference', async () => {
      const unexpectedError = new Error('unexpected catalog crash');
      const selectTracksSpy = vi.fn<TrackSelectorFn>(() => ({
        selectedTracks: [],
        gapReport: { satisfied: false, missingTracks: 0, missingDurationSec: 0 },
      }));

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Indie Mix',
          moodSummary: 'Relaxed indie tracks.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [createProposal()],
        }),
      );
      const catalog = createFakeCatalog(() => Promise.reject(unexpectedError));
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        validateAndFit: { selectTracks: selectTracksSpy },
      });

      const caught = await captureRejection(runner.run('relaxed indie'));

      expect(caught).toBe(unexpectedError);
      expect(selectTracksSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-3 & CA-4: bounded retry budget in pass 2', () => {
    it('CA-3, CA-4: aborts slow Gemini in fill_gaps at retryDeadlineAtMs, preserves pass 1 selection, and keeps llmCalls === 2', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW_MS);

      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'USRLM2400001',
        deezerTrackId: '81',
        artist: 'Artist One',
        title: 'Track One',
      });

      const controller = new AbortController();
      let capturedFillGapsRequest: LlmStructuredRequest<unknown> | undefined;
      let markRetryStarted: (() => void) | undefined;
      const retryStarted = new Promise<void>((resolve) => {
        markRetryStarted = resolve;
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          capturedFillGapsRequest = request;
          markRetryStarted?.();
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(createAbortError());
            if (request.signal?.aborted) {
              onAbort();
              return;
            }
            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Slow FillGaps Retry',
          moodSummary: 'Preserves pass 1 tracks when fill_gaps exceeds retry budget.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
        fillGaps: { timeoutMs: 8_000 },
      });

      const pending = runner.run('2 indie tracks', {
        signal: controller.signal,
        deadlineAtMs: FIXED_NOW_MS + 2_100,
      });

      await retryStarted;
      expect(capturedFillGapsRequest?.timeoutMs).toBe(1_100);
      expect(capturedFillGapsRequest?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1_099);
      expect(capturedFillGapsRequest?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(capturedFillGapsRequest?.signal?.aborted).toBe(true);

      const finalState = await pending;
      expect(controller.signal.aborted).toBe(false);
      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(finalState.validatedTracks).toEqual([firstTrack]);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('failed');
      expect(finalState.metrics.llmCalls).toBe(2);
      expect(finalState.finalPlaylist?.tracks).toEqual([firstTrack]);
      expect(finalState.finalPlaylist?.trackCount).toBe(1);
      expect(finalState.finalPlaylist?.metrics.llmCalls).toBe(2);
      expect(finalState.finalPlaylist?.metrics.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.metrics.retryOutcome).toBe('failed');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-4: skips fill_gaps when remaining budget is below minimum, stops loop cleanly, and keeps retryCount 0 and llmCalls 1', async () => {
      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'SKIPBUDGET01',
        deezerTrackId: '88',
        artist: 'Artist One',
        title: 'Track One',
      });

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Budget Skipped Set',
          moodSummary: 'Preserves pass 1 tracks when budget prevents retry.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => FIXED_NOW_MS,
      });

      const finalState = await runner.run('2 indie tracks', {
        deadlineAtMs: FIXED_NOW_MS + 1_999,
      });

      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(finalState.validatedTracks).toEqual([firstTrack]);
      expect(finalState.retryCount).toBe(0);
      expect(finalState.retryOutcome).toBe('skipped_budget');
      expect(finalState.metrics.llmCalls).toBe(1);
      expect(finalState.finalPlaylist?.trackCount).toBe(1);
      expect(finalState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 1,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(finalState.finalPlaylist?.metrics.llmCalls).toBe(1);
      expect(finalState.finalPlaylist?.metrics.retryCount).toBe(0);
      expect(finalState.finalPlaylist?.metrics.retryOutcome).toBe('skipped_budget');
    });

    it('CA-2: reports complete and duration_outside_tolerance in combined mode without unnecessary retries', async () => {
      const makeRunner = (
        targetTrackCount: number,
        targetDurationSec: number,
        durations: number[],
      ) => {
        const tracks = durations.map((durationSec, idx) =>
          createTrack({
            isrc: `COMB0000000${idx + 1}`,
            deezerTrackId: String(700 + idx),
            artist: `Artist ${idx + 1}`,
            title: `Track ${idx + 1}`,
            durationSec,
          }),
        );
        const llm = createFakeLlm(() =>
          Promise.resolve<PlanAndProposeOutput>({
            title: 'Combined Mode Set',
            moodSummary: 'Tests combined targetTrackCount and targetDurationSec.',
            constraints: {
              targetTrackCount,
              targetDurationSec,
              allowExplicit: true,
              popularityBalance: 'balanced',
              moodTags: ['indie'],
            },
            proposedTracks: tracks.map((track) => ({
              artist: track.artist,
              title: track.title,
              reason: 'Fits combined mode.',
            })),
          }),
        );
        const catalog = createFakeCatalog(() =>
          Promise.resolve(createResolutionResult({ tracks })),
        );
        return {
          llm,
          catalog,
          runner: new PlaylistGraphRunner(llm.provider, catalog.resolver, {
            now: () => FIXED_NOW_MS,
          }),
        };
      };

      // In tolerance (600s target, 610s actual)
      const okCase = makeRunner(2, 600, [300, 310]);
      const okState = await okCase.runner.run('2 indie tracks around 10 min');
      expect(okCase.llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(okState.gapReport?.satisfied).toBe(true);
      expect(okState.retryCount).toBe(0);
      expect(okState.finalPlaylist?.fulfillment).toEqual({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 10,
        durationWithinTolerance: true,
      });

      // Exact count met, below -5% tolerance (600s target, 400s actual) -> NO retry
      const shortCase = makeRunner(2, 600, [200, 200]);
      const shortState = await shortCase.runner.run('2 indie tracks around 10 min');
      expect(shortCase.llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(shortState.gapReport?.satisfied).toBe(true);
      expect(shortState.retryCount).toBe(0);
      expect(shortState.retryOutcome).toBe('not_needed');
      expect(shortState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 200,
        durationDeltaSec: -200,
        durationWithinTolerance: false,
      });

      // Exact count met, above +5% tolerance (600s target, 720s actual) -> NO retry
      const longCase = makeRunner(2, 600, [360, 360]);
      const longState = await longCase.runner.run('2 indie tracks around 10 min');
      expect(longCase.llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(longState.gapReport?.satisfied).toBe(true);
      expect(longState.retryCount).toBe(0);
      expect(longState.retryOutcome).toBe('not_needed');
      expect(longState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 120,
        durationWithinTolerance: false,
      });

      // Missing tracks in combined mode (3 requested, 2 resolved after retry) -> retries once, stays partial
      const missingTracks = [
        createTrack({
          isrc: 'COMBMISS0001',
          deezerTrackId: '710',
          artist: 'Artist 1',
          title: 'Track 1',
          durationSec: 200,
        }),
        createTrack({
          isrc: 'COMBMISS0002',
          deezerTrackId: '711',
          artist: 'Artist 2',
          title: 'Track 2',
          durationSec: 200,
        }),
      ];
      const missingRetryProposal = createProposal({
        artist: 'Missing Artist',
        title: 'Unresolved Track',
      });
      const missingLlm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [missingRetryProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Combined Missing Tracks',
          moodSummary: 'Short on track count and duration in combined mode.',
          constraints: {
            targetTrackCount: 3,
            targetDurationSec: 600,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: missingTracks.map((track) => ({
            artist: track.artist,
            title: track.title,
            reason: 'Fits combined mode.',
          })),
        });
      });
      const missingCatalog = createFakeCatalog((proposals) => {
        if (proposals.some((proposal) => proposal.artist === 'Missing Artist')) {
          return Promise.resolve(
            createResolutionResult({
              tracks: [],
              unresolved: [{ proposal: missingRetryProposal, reason: 'not_found' }],
            }),
          );
        }
        return Promise.resolve(createResolutionResult({ tracks: missingTracks }));
      });
      const missingRunner = new PlaylistGraphRunner(missingLlm.provider, missingCatalog.resolver, {
        now: () => FIXED_NOW_MS,
      });
      const missingState = await missingRunner.run('3 indie tracks around 10 min');
      expect(missingLlm.generateStructured).toHaveBeenCalledTimes(2);
      expect(missingState.retryCount).toBe(1);
      expect(missingState.retryOutcome).toBe('succeeded');
      expect(missingState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 1,
        missingDurationSec: 200,
        durationDeltaSec: -200,
        durationWithinTolerance: false,
      });
    });

    it('CA-1: exposes partial fulfillment for insufficient_duration and duration_exceeds_target after retry', async () => {
      // insufficient_duration after retry
      const shortTrack = createTrack({
        isrc: 'PARTDUR0001',
        deezerTrackId: '720',
        artist: 'Short Artist',
        title: 'Short Track',
        durationSec: 240,
      });
      const shortMissingProposal = createProposal({
        artist: 'Unfound Artist',
        title: 'Unfound Song',
      });
      const shortLlm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [shortMissingProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Too Short Set',
          moodSummary: 'Remains shorter than requested duration after retry.',
          constraints: {
            targetDurationSec: 600,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [
            { artist: shortTrack.artist, title: shortTrack.title, reason: 'Matches mood.' },
          ],
        });
      });
      const shortCatalog = createFakeCatalog((proposals) => {
        if (proposals.some((p) => p.artist === 'Unfound Artist')) {
          return Promise.resolve(
            createResolutionResult({
              tracks: [],
              unresolved: [{ proposal: shortMissingProposal, reason: 'not_found' }],
            }),
          );
        }
        return Promise.resolve(createResolutionResult({ tracks: [shortTrack] }));
      });
      const shortState = await new PlaylistGraphRunner(shortLlm.provider, shortCatalog.resolver, {
        now: () => FIXED_NOW_MS,
      }).run('10 min indie playlist');
      expect(shortState.retryCount).toBe(1);
      expect(shortState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_duration',
        missingTracks: 0,
        missingDurationSec: 360,
        durationDeltaSec: -360,
        durationWithinTolerance: false,
      });

      // duration_exceeds_target after retry
      const longTrack = createTrack({
        isrc: 'PARTEXC0001',
        deezerTrackId: '721',
        artist: 'Long Artist',
        title: 'Long Track',
        durationSec: 400,
      });
      const longMissingProposal = createProposal({
        artist: 'Short Ghost',
        title: 'Missing Short Track',
      });
      const longLlm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [longMissingProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Too Long Set',
          moodSummary: 'Remains longer than requested duration after retry.',
          constraints: {
            targetDurationSec: 300,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [
            { artist: longTrack.artist, title: longTrack.title, reason: 'Matches mood.' },
          ],
        });
      });
      const longCatalog = createFakeCatalog((proposals) => {
        if (proposals.some((p) => p.artist === 'Short Ghost')) {
          return Promise.resolve(
            createResolutionResult({
              tracks: [],
              unresolved: [{ proposal: longMissingProposal, reason: 'not_found' }],
            }),
          );
        }
        return Promise.resolve(createResolutionResult({ tracks: [longTrack] }));
      });
      const longState = await new PlaylistGraphRunner(longLlm.provider, longCatalog.resolver, {
        now: () => FIXED_NOW_MS,
      }).run('5 min indie playlist');
      expect(longState.retryCount).toBe(1);
      expect(longState.finalPlaylist?.fulfillment).toEqual({
        status: 'partial',
        reason: 'duration_exceeds_target',
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: 100,
        durationWithinTolerance: false,
      });
    });

    it('CA-3, CA-4: aborts slow catalog in resolve_catalog pass 2 at retryDeadlineAtMs, preserves pass 1 selection, and forwards options.now', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW_MS);

      const firstProposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const retryProposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const firstTrack = createTrack({
        isrc: 'USRCT2400001',
        deezerTrackId: '91',
        artist: 'Artist One',
        title: 'Track One',
      });

      const controller = new AbortController();
      let pass1Options: CatalogResolveOptions | undefined;
      let pass2Options: CatalogResolveOptions | undefined;
      let markPass2Started: (() => void) | undefined;
      const pass2Started = new Promise<void>((resolve) => {
        markPass2Started = resolve;
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [retryProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Slow Pass 2 Catalog',
          moodSummary: 'Preserves pass 1 tracks when pass 2 catalog exceeds retry budget.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals, options) => {
        if (proposals.some((proposal) => proposal.artist === 'Artist Two')) {
          pass2Options = options;
          markPass2Started?.();
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(createAbortError());
            if (options?.signal?.aborted) {
              onAbort();
              return;
            }
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        pass1Options = options;
        return Promise.resolve(createResolutionResult({ tracks: [firstTrack] }));
      });

      // options.now va 100 ms por delante de Date.now() para verificar que compilePlaylistGraph reenvía now a resolve_catalog.
      const graphNowMs = FIXED_NOW_MS + 100;
      const deadlineAtMs = graphNowMs + 2_100;
      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        now: () => graphNowMs,
      });

      const pending = runner.run('2 indie tracks', {
        signal: controller.signal,
        deadlineAtMs,
      });

      await pass2Started;
      expect(pass1Options?.deadlineAtMs).toBe(deadlineAtMs);
      expect(pass2Options?.deadlineAtMs).toBe(deadlineAtMs - 1_000);
      expect(pass2Options?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1_099);
      expect(pass2Options?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(pass2Options?.signal?.aborted).toBe(true);

      const finalState = await pending;
      expect(controller.signal.aborted).toBe(false);
      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(finalState.validatedTracks).toEqual([firstTrack]);
      expect(finalState.retryCount).toBe(1);
      expect(finalState.retryOutcome).toBe('succeeded');
      expect(finalState.metrics.llmCalls).toBe(2);
      expect(finalState.finalPlaylist?.tracks).toEqual([firstTrack]);
      expect(finalState.finalPlaylist?.trackCount).toBe(1);
      expect(finalState.finalPlaylist?.metrics.llmCalls).toBe(2);
      expect(finalState.finalPlaylist?.metrics.retryCount).toBe(1);
      expect(finalState.finalPlaylist?.metrics.retryOutcome).toBe('succeeded');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('CA-3 & CA-4: pipeline stage and Gemini operational metrics', () => {
    it('CA-3, CA-4: records stage durations and Gemini success metric on linear success without spurious degradations or sensitive labels', async () => {
      const metrics = new PipelineMetricsRegistry();
      let tick = FIXED_NOW_MS;
      const now = () => {
        tick += 10;
        return tick;
      };

      const proposal = createProposal({
        artist: 'MetricArtistUnique',
        title: 'MetricSongUnique',
      });
      const track = createTrack({
        isrc: 'USMETRIC0001',
        deezerTrackId: '777888999',
        artist: 'MetricArtistUnique',
        title: 'MetricSongUnique',
      });

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Metrics Success Set',
          moodSummary: 'Steady tempo for focus.',
          constraints: {
            targetTrackCount: 1,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['focus'],
          },
          proposedTracks: [proposal],
        }),
      );
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [track] })),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { metrics, now },
      );

      await graph.invoke({ prompt: 'PROMPT_SENSITIVE_MARKER_SUCCESS' });

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'validate_and_fit', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'success', count: 1 }),
        ]),
      );
      expect(snapshot.stages.some((s) => s.stage === 'fill_gaps')).toBe(false);
      for (const stage of snapshot.stages) {
        expect(stage.totalDurationMs).toBeGreaterThanOrEqual(0);
        expect(stage.minDurationMs).toBeGreaterThanOrEqual(0);
        expect(stage.maxDurationMs).toBeGreaterThanOrEqual(stage.minDurationMs);
      }

      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'plan_and_propose',
            provider: 'gemini',
            outcome: 'success',
            reason: null,
            count: 1,
          }),
        ]),
      );
      expect(snapshot.degradations).toEqual([]);

      const serialized = JSON.stringify(snapshot);
      for (const forbidden of [
        'PROMPT_SENSITIVE_MARKER_SUCCESS',
        'MetricArtistUnique',
        'MetricSongUnique',
        'USMETRIC0001',
        '777888999',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it('CA-3, CA-4: records plan_and_propose error and Gemini degradation for quota, timeout, invalid_output, and unavailable', async () => {
      const cases: Array<{
        label: string;
        error: Error;
        expectedReason: 'quota' | 'timeout' | 'invalid_output' | 'unavailable';
      }> = [
        {
          label: 'LLM_QUOTA_EXCEEDED',
          error: new DomainException(
            'LLM_QUOTA_EXCEEDED',
            'Gemini quota exceeded',
            HttpStatus.TOO_MANY_REQUESTS,
          ),
          expectedReason: 'quota',
        },
        {
          label: 'REQUEST_TIMEOUT',
          error: new DomainException(
            'REQUEST_TIMEOUT',
            'Gemini timed out',
            HttpStatus.GATEWAY_TIMEOUT,
          ),
          expectedReason: 'timeout',
        },
        {
          label: 'AgentSchemaError',
          error: new AgentSchemaError('PlanAndProposeOutput', [
            { path: 'proposedTracks', message: 'Invalid structured output', code: 'custom' },
          ]),
          expectedReason: 'invalid_output',
        },
        {
          label: 'LLM_UNAVAILABLE',
          error: new DomainException(
            'LLM_UNAVAILABLE',
            'Gemini unavailable',
            HttpStatus.SERVICE_UNAVAILABLE,
          ),
          expectedReason: 'unavailable',
        },
      ];

      for (const { error, expectedReason } of cases) {
        const metrics = new PipelineMetricsRegistry();
        const llm = createFakeLlm(() => Promise.reject(error));
        const catalog = createFakeCatalog(() =>
          Promise.reject(new Error('catalog must not be called')),
        );

        const graph = compilePlaylistGraph(
          { llmProvider: llm.provider, catalogResolver: catalog.resolver },
          { metrics, now: () => FIXED_NOW_MS },
        );

        await captureRejection(graph.invoke({ prompt: 'late night focus beats' }));

        const snapshot = metrics.snapshot();
        expect(snapshot.stages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'plan_and_propose',
              outcome: 'error',
              count: 1,
            }),
          ]),
        );
        expect(snapshot.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'plan_and_propose',
              provider: 'gemini',
              outcome: 'error',
              reason: expectedReason,
              count: 1,
            }),
          ]),
        );
        expect(snapshot.degradations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'plan_and_propose',
              provider: 'gemini',
              reason: expectedReason,
              count: 1,
            }),
          ]),
        );
      }
    });

    it('CA-3, CA-4: records fill_gaps quota degradation and partial assemble_response when pass 1 has valid tracks', async () => {
      const metrics = new PipelineMetricsRegistry();
      const firstProposal = createProposal({ artist: 'Pass One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'PASS1000001',
        deezerTrackId: '501',
        artist: 'Pass One',
        title: 'Track One',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(
            new DomainException(
              'LLM_QUOTA_EXCEEDED',
              'Gemini quota exceeded on retry',
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          );
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Partial Quota Set',
          moodSummary: 'Partial playlist after quota on fill_gaps.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { metrics, now: () => FIXED_NOW_MS },
      );

      const state = await graph.invoke({ prompt: '2 indie songs' });
      expect(state.finalPlaylist?.fulfillment.status).toBe('partial');

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'validate_and_fit', outcome: 'degraded' }),
          expect.objectContaining({ stage: 'fill_gaps', outcome: 'degraded', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            outcome: 'error',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-3, CA-4: records validate_and_fit degraded, fill_gaps success, and assemble_response error on 422 INSUFFICIENT_TRACKS', async () => {
      const metrics = new PipelineMetricsRegistry();
      const miss1 = createProposal({ artist: 'Ghost One', title: 'Missing One' });
      const miss2 = createProposal({ artist: 'Ghost Two', title: 'Missing Two' });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [miss2] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Unmatched Set',
          moodSummary: 'No tracks match.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['ambient'],
          },
          proposedTracks: [miss1],
        });
      });
      const catalog = createFakeCatalog((proposals) =>
        Promise.resolve(
          createResolutionResult({
            tracks: [],
            unresolved: proposals.map((proposal) => ({ proposal, reason: 'no_match' })),
          }),
        ),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { metrics, now: () => FIXED_NOW_MS },
      );

      const caught = await captureRejection(graph.invoke({ prompt: '2 unmatched ambient tracks' }));
      expect(caught).toBeInstanceOf(DomainException);
      expect((caught as DomainException).code).toBe('INSUFFICIENT_TRACKS');

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 2 }),
          expect.objectContaining({ stage: 'validate_and_fit', outcome: 'degraded', count: 2 }),
          expect.objectContaining({ stage: 'fill_gaps', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'error', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            outcome: 'success',
            reason: null,
            count: 1,
          }),
        ]),
      );
    });

    it('CA-3, CA-4: records fill_gaps skipped and budget_exhausted when remaining budget is below threshold', async () => {
      const metrics = new PipelineMetricsRegistry();
      const firstProposal = createProposal({ artist: 'Budget Artist', title: 'Budget Song' });
      const firstTrack = createTrack({
        isrc: 'BUDGET00001',
        deezerTrackId: '601',
        artist: 'Budget Artist',
        title: 'Budget Song',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(new Error('fill_gaps must be skipped'));
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Budget Skipped Set',
          moodSummary: 'Skips retry when budget is low.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['chill'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        metrics,
        now: () => FIXED_NOW_MS,
      });

      const state = await runner.run('3 chill tracks', { deadlineAtMs: FIXED_NOW_MS + 1_500 });
      expect(state.retryOutcome).toBe('skipped_budget');

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'fill_gaps', outcome: 'skipped', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            reason: 'budget_exhausted',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-3, CA-4: records fill_gaps timeout degradation when retry LLM exceeds retry budget', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW_MS);

      const metrics = new PipelineMetricsRegistry();
      const firstProposal = createProposal({ artist: 'Timeout One', title: 'Track One' });
      const firstTrack = createTrack({
        isrc: 'TIMEO000001',
        deezerTrackId: '701',
        artist: 'Timeout One',
        title: 'Track One',
      });

      let markFillGapsStarted: (() => void) | undefined;
      const fillGapsStarted = new Promise<void>((resolve) => {
        markFillGapsStarted = resolve;
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          markFillGapsStarted?.();
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(createAbortError());
            if (request.signal?.aborted) {
              onAbort();
              return;
            }
            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Timeout Fill Gaps Set',
          moodSummary: 'Handles fill_gaps timeout cleanly.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [firstTrack] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        metrics,
        now: () => Date.now(),
      });

      const pending = runner.run('2 indie tracks', { deadlineAtMs: FIXED_NOW_MS + 2_500 });

      await fillGapsStarted;
      await vi.advanceTimersByTimeAsync(1_500);
      const state = await pending;
      expect(state.retryOutcome).toBe('failed');

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'fill_gaps', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            outcome: 'error',
            reason: 'timeout',
            count: 1,
          }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            reason: 'timeout',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-3, CA-4: records resolve_catalog degraded and budget_exhausted when pass 2 catalog exceeds retry budget', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(FIXED_NOW_MS);

      const metrics = new PipelineMetricsRegistry();
      const firstProposal = createProposal({ artist: 'Pass One', title: 'Song One' });
      const retryProposal = createProposal({ artist: 'Pass Two', title: 'Song Two' });
      const firstTrack = createTrack({
        isrc: 'RCBUDGET001',
        deezerTrackId: '801',
        artist: 'Pass One',
        title: 'Song One',
      });

      let markPass2Started: (() => void) | undefined;
      const pass2Started = new Promise<void>((resolve) => {
        markPass2Started = resolve;
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [retryProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Resolve Budget Set',
          moodSummary: 'Cuts pass 2 catalog resolution when budget runs out.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals, options) => {
        if (proposals.some((proposal) => proposal.artist === 'Pass Two')) {
          markPass2Started?.();
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(createAbortError());
            if (options?.signal?.aborted) {
              onAbort();
              return;
            }
            options?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }
        return Promise.resolve(createResolutionResult({ tracks: [firstTrack] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        metrics,
        now: () => Date.now(),
      });

      const pending = runner.run('2 indie songs', { deadlineAtMs: FIXED_NOW_MS + 2_100 });

      await pass2Started;
      await vi.advanceTimersByTimeAsync(1_100);
      await pending;

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'budget_exhausted',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-3, CA-4: records resolve_catalog degraded and unavailable when pass 2 catalog throws CATALOG_UNAVAILABLE', async () => {
      const metrics = new PipelineMetricsRegistry();
      const firstProposal = createProposal({ artist: 'Pass One', title: 'Song One' });
      const retryProposal = createProposal({ artist: 'Pass Two', title: 'Song Two' });
      const firstTrack = createTrack({
        isrc: 'RCUNAVAIL01',
        deezerTrackId: '802',
        artist: 'Pass One',
        title: 'Song One',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [retryProposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Resolve Unavailable Set',
          moodSummary: 'Preserves pass 1 tracks when pass 2 catalog is unavailable.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [firstProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        if (proposals.some((proposal) => proposal.artist === 'Pass Two')) {
          return Promise.reject(
            new DomainException(
              'CATALOG_UNAVAILABLE',
              'Deezer service unavailable',
              HttpStatus.SERVICE_UNAVAILABLE,
            ),
          );
        }
        return Promise.resolve(createResolutionResult({ tracks: [firstTrack] }));
      });

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { metrics, now: () => FIXED_NOW_MS },
      );

      const state = await graph.invoke({ prompt: '2 indie songs' });
      expect(state.finalPlaylist?.trackCount).toBe(1);

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'unavailable',
            count: 1,
          }),
        ]),
      );
    });
  });

  describe('CA-2: shared Gemini budget across plan_and_propose and fill_gaps', () => {
    function createBudget(maxCalls: number, windowMs: number, getNow: () => number) {
      return new GeminiBudgetService(
        new AppConfigService(
          parseEnv({
            GEMINI_BUDGET_MAX_CALLS: String(maxCalls),
            GEMINI_BUDGET_WINDOW_MS: String(windowMs),
          }),
        ),
        getNow,
      );
    }

    it('CA-2: consumes shared budget across both plan_and_propose and fill_gaps when quota allows 2 calls', async () => {
      const budget = createBudget(2, 60_000, () => FIXED_NOW_MS);
      const tryConsumeSpy = vi.spyOn(budget, 'tryConsume');
      const pass1Proposal = createProposal({ artist: 'Artist One', title: 'Track One' });
      const pass2Proposal = createProposal({ artist: 'Artist Two', title: 'Track Two' });
      const trackOne = createTrack({
        isrc: 'BUDG0000001',
        deezerTrackId: '901',
        artist: 'Artist One',
        title: 'Track One',
      });
      const trackTwo = createTrack({
        isrc: 'BUDG0000002',
        deezerTrackId: '902',
        artist: 'Artist Two',
        title: 'Track Two',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [pass2Proposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Two Pass Budget',
          moodSummary: 'Both passes consume from shared Gemini budget.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [pass1Proposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.artist === 'Artist Two' ? trackTwo : trackOne;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        geminiBudget: budget,
        now: () => FIXED_NOW_MS,
      });

      const state = await runner.run('2 indie songs');

      expect(tryConsumeSpy).toHaveBeenCalledTimes(2);
      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(state.retryOutcome).toBe('succeeded');
      expect(state.finalPlaylist?.metrics.llmCalls).toBe(2);
      expect(budget.checkAvailability()).toEqual({ available: false, retryAfterSec: 60 });
    });

    it('CA-2: rejects early in plan_and_propose with 429 LLM_QUOTA_EXCEEDED and retryAfterSec without calling LLM when budget is exhausted', async () => {
      const metrics = new PipelineMetricsRegistry();
      let nowMs = FIXED_NOW_MS;
      const budget = createBudget(1, 30_000, () => nowMs);
      expect(budget.tryConsume()).toEqual({ allowed: true });
      nowMs += 5_000;

      const llm = createFakeLlm(() => Promise.reject(new Error('LLM must not be called')));
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not be called')),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { geminiBudget: budget, metrics, now: () => nowMs },
      );

      const caught = await captureRejection(graph.invoke({ prompt: 'chill acoustic evening' }));

      expect(llm.generateStructured).not.toHaveBeenCalled();
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('LLM_QUOTA_EXCEEDED');
      expect(exception.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(exception.retryAfterSec).toBe(25);

      const snapshot = metrics.snapshot();
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'plan_and_propose',
            provider: 'gemini',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-2: skips fill_gaps cleanly with retryOutcome skipped_budget and preserves pass 1 tracks when budget is exhausted before retry', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const budget = createBudget(1, 60_000, () => FIXED_NOW_MS);
      const pass1Proposal = createProposal({ artist: 'Pass One', title: 'Track One' });
      const pass1Track = createTrack({
        isrc: 'USSKB2400001',
        deezerTrackId: '910',
        artist: 'Pass One',
        title: 'Track One',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(
            new Error('fill_gaps LLM must not be called when budget exhausted'),
          );
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Budget Exhausted Before Retry',
          moodSummary: 'Preserves pass 1 track cleanly.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['chill'],
          },
          proposedTracks: [pass1Proposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [pass1Track] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        geminiBudget: budget,
        metrics,
        now: () => FIXED_NOW_MS,
      });

      const state = await runner.run('2 chill tracks');

      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(state.retryCount).toBe(0);
      expect(state.retryOutcome).toBe('skipped_budget');
      expect(state.finalPlaylist?.fulfillment.status).toBe('partial');
      expect(state.finalPlaylist?.trackCount).toBe(1);
      expect(state.finalPlaylist?.tracks).toEqual([pass1Track]);
      expect(state.finalPlaylist?.metrics.llmCalls).toBe(1);
      expect(state.finalPlaylist?.metrics.retryOutcome).toBe('skipped_budget');

      const logEntries = warnSpy.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );
      expect(logEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'stage_degradation',
            stage: FILL_GAPS_NODE_NAME,
            provider: 'gemini',
            code: 'SKIPPED_QUOTA_BUDGET',
          }),
        ]),
      );

      const snapshot = metrics.snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'fill_gaps', outcome: 'skipped', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'degraded', count: 1 }),
        ]),
      );
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-2: rejects with 429 LLM_QUOTA_EXCEEDED and retryAfterSec in fill_gaps when budget is exhausted and pass 1 has zero valid tracks', async () => {
      const metrics = new PipelineMetricsRegistry();
      let nowMs = FIXED_NOW_MS;
      const budget = createBudget(1, 45_000, () => nowMs);
      const missingProposal = createProposal({ artist: 'Ghost Band', title: 'Nowhere' });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(
            new Error('fill_gaps LLM must not be called when budget exhausted'),
          );
        }
        nowMs += 5_000;
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Empty Pass One',
          moodSummary: 'No valid tracks resolved on pass 1.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['ambient'],
          },
          proposedTracks: [missingProposal],
        });
      });
      const catalog = createFakeCatalog((proposals) =>
        Promise.resolve(
          createResolutionResult({
            tracks: [],
            unresolved: proposals.map((proposal) => ({ proposal, reason: 'not_found' })),
          }),
        ),
      );

      const graph = compilePlaylistGraph(
        { llmProvider: llm.provider, catalogResolver: catalog.resolver },
        { geminiBudget: budget, metrics, now: () => nowMs },
      );

      const caught = await captureRejection(graph.invoke({ prompt: '2 ambient tracks' }));

      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('LLM_QUOTA_EXCEEDED');
      expect(exception.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(exception.retryAfterSec).toBe(40);

      const snapshot = metrics.snapshot();
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'fill_gaps',
            provider: 'gemini',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
    });

    it('CA-2: shares budget across multiple runs and recovers after window expires', async () => {
      let nowMs = FIXED_NOW_MS;
      const budget = createBudget(3, 60_000, () => nowMs);
      const pass1Proposal = createProposal({ artist: 'Client Track', title: 'One' });
      const pass2Proposal = createProposal({ artist: 'Client Track', title: 'Two' });
      const trackOne = createTrack({
        isrc: 'SHARED00001',
        deezerTrackId: '920',
        artist: 'Client Track',
        title: 'One',
      });
      const trackTwo = createTrack({
        isrc: 'SHARED00002',
        deezerTrackId: '921',
        artist: 'Client Track',
        title: 'Two',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [pass2Proposal] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Shared Budget Run',
          moodSummary: 'Consumes shared slots across clients.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [pass1Proposal],
        });
      });
      const catalog = createFakeCatalog((proposals) => {
        const track = proposals[0]?.title === 'Two' ? trackTwo : trackOne;
        return Promise.resolve(createResolutionResult({ tracks: [track] }));
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        geminiBudget: budget,
        now: () => nowMs,
      });

      // Run 1 consumes 2 slots (plan_and_propose + fill_gaps).
      const run1 = await runner.run('2 indie songs');
      expect(run1.retryOutcome).toBe('succeeded');
      expect(run1.finalPlaylist?.metrics.llmCalls).toBe(2);

      // Run 2 consumes the 3rd slot in pass 1 and degrades pass 2 to skipped_budget.
      const run2 = await runner.run('2 indie songs');
      expect(run2.retryOutcome).toBe('skipped_budget');
      expect(run2.finalPlaylist?.metrics.llmCalls).toBe(1);
      expect(run2.finalPlaylist?.trackCount).toBe(1);

      // Run 3 is rejected early before hitting the LLM.
      const caught = await captureRejection(runner.run('2 indie songs'));
      expect(caught).toBeInstanceOf(DomainException);
      expect((caught as DomainException).code).toBe('LLM_QUOTA_EXCEEDED');
      expect((caught as DomainException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((caught as DomainException).retryAfterSec).toBe(60);
      expect(llm.generateStructured).toHaveBeenCalledTimes(3);

      // After the window expires, run 4 succeeds again.
      nowMs += 60_000;
      const run4 = await runner.run('2 indie songs');
      expect(run4.retryOutcome).toBe('succeeded');
      expect(llm.generateStructured).toHaveBeenCalledTimes(5);
    });

    it('CA-2: does not consume Gemini budget when prompt validation fails in plan_and_propose', async () => {
      const geminiBudget: GeminiBudgetConsumer = {
        checkAvailability: vi.fn(() => ({ available: true as const })),
        tryConsume: vi.fn(() => ({ allowed: true as const })),
      };
      const llm = createFakeLlm(() => Promise.reject(new Error('LLM must not be called')));
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not be called')),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        geminiBudget,
        now: () => FIXED_NOW_MS,
      });

      const caught = await captureRejection(runner.run('   '));

      expect(caught).toBeInstanceOf(DomainException);
      expect((caught as DomainException).code).toBe('VALIDATION_ERROR');
      expect(geminiBudget.tryConsume).not.toHaveBeenCalled();
      expect(llm.generateStructured).not.toHaveBeenCalled();
    });

    it('CA-2: does not consume Gemini budget when fill_gaps is skipped due to remaining deadline budget', async () => {
      const geminiBudget: GeminiBudgetConsumer = {
        checkAvailability: vi.fn(() => ({ available: true as const })),
        tryConsume: vi.fn(() => ({ allowed: true as const })),
      };
      const pass1Proposal = createProposal({ artist: 'Deadline One', title: 'Track One' });
      const pass1Track = createTrack({
        isrc: 'DEADL000001',
        deezerTrackId: '930',
        artist: 'Deadline One',
        title: 'Track One',
      });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(new Error('fill_gaps must be skipped'));
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Deadline Before Quota',
          moodSummary: 'Skips retry before consuming quota slot.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['chill'],
          },
          proposedTracks: [pass1Proposal],
        });
      });
      const catalog = createFakeCatalog(() =>
        Promise.resolve(createResolutionResult({ tracks: [pass1Track] })),
      );

      const runner = new PlaylistGraphRunner(llm.provider, catalog.resolver, {
        geminiBudget,
        now: () => FIXED_NOW_MS,
      });

      const state = await runner.run('2 chill tracks', { deadlineAtMs: FIXED_NOW_MS + 1_500 });

      expect(state.retryOutcome).toBe('skipped_budget');
      // Only plan_and_propose consumed a slot; fill_gaps exited on deadline guard first.
      expect(geminiBudget.tryConsume).toHaveBeenCalledTimes(1);
    });

    it('CA-2: does not consume Gemini budget when signal is already aborted in plan_and_propose or fill_gaps', async () => {
      const planBudget = createBudget(1, 60_000, () => FIXED_NOW_MS);
      const planTryConsumeSpy = vi.spyOn(planBudget, 'tryConsume');
      const planLlm = createFakeLlm(() => Promise.reject(new Error('LLM must not be called')));
      const planNode = createPlanAndProposeNode(planLlm.provider, {
        geminiBudget: planBudget,
        now: () => FIXED_NOW_MS,
      });

      const baseState: PlaylistGraphStateType = {
        prompt: 'calm evening playlist',
        title: 'Seed Title',
        moodSummary: 'Seed Mood',
        constraints: {
          targetTrackCount: 2,
          allowExplicit: true,
          popularityBalance: 'balanced',
          moodTags: ['chill'],
        },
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
        gapReport: {
          satisfied: false,
          missingTracks: 2,
          missingDurationSec: 0,
        },
        retryCount: 0,
        retryOutcome: 'not_needed',
        metrics: {
          llmCalls: 0,
          fallbackUsedCount: 0,
          startedAtMs: FIXED_NOW_MS,
        },
        finalPlaylist: null,
      };

      const planAbortController = new AbortController();
      planAbortController.abort();
      const planError = await captureRejection(
        planNode(baseState, { signal: planAbortController.signal }),
      );

      expect(planError).toBeInstanceOf(Error);
      expect((planError as Error).name).toBe('AbortError');
      expect(planTryConsumeSpy).not.toHaveBeenCalled();
      expect(planBudget.checkAvailability()).toEqual({ available: true });
      expect(planLlm.generateStructured).not.toHaveBeenCalled();

      const fillBudget = createBudget(1, 60_000, () => FIXED_NOW_MS);
      const fillTryConsumeSpy = vi.spyOn(fillBudget, 'tryConsume');
      const fillLlm = createFakeLlm(() => Promise.reject(new Error('LLM must not be called')));
      const fillNode = createFillGapsNode(fillLlm.provider, {
        geminiBudget: fillBudget,
        now: () => FIXED_NOW_MS,
      });

      const fillAbortController = new AbortController();
      fillAbortController.abort();
      const fillErrorWithTracks = await captureRejection(
        fillNode(
          {
            ...baseState,
            validatedTracks: [createTrack({ isrc: 'ABORT000001', deezerTrackId: '940' })],
            gapReport: { satisfied: false, missingTracks: 1, missingDurationSec: 0 },
          },
          { signal: fillAbortController.signal },
        ),
      );

      expect(fillErrorWithTracks).toBeInstanceOf(Error);
      expect((fillErrorWithTracks as Error).name).toBe('AbortError');
      expect(fillTryConsumeSpy).not.toHaveBeenCalled();
      expect(fillBudget.checkAvailability()).toEqual({ available: true });
      expect(fillLlm.generateStructured).not.toHaveBeenCalled();

      const fillErrorEmpty = await captureRejection(
        fillNode(baseState, { signal: fillAbortController.signal }),
      );

      expect(fillErrorEmpty).toBeInstanceOf(Error);
      expect((fillErrorEmpty as Error).name).toBe('AbortError');
      expect(fillTryConsumeSpy).not.toHaveBeenCalled();
      expect(fillBudget.checkAvailability()).toEqual({ available: true });
      expect(fillLlm.generateStructured).not.toHaveBeenCalled();
    });
  });

  describe('CA-1: invalid Deezer payloads end-to-end with CatalogService and DeezerClient', () => {
    it('CA-1: throws CATALOG_UNAVAILABLE (503) and calls Gemini exactly once when every Deezer response has non-empty all-invalid data', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const config = new AppConfigService(parseEnv({ CATALOG_CONCURRENCY: '2' }));
      const deezerFetch = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ data: [{ broken: true }, null] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
      const deezerClient = new DeezerClient(config, deezerFetch);
      const itunesClient = {
        findFallback: vi.fn(() => Promise.resolve(null)),
      } as unknown as ItunesClient;
      const catalogService = new CatalogService(deezerClient, itunesClient, config, metrics);

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.reject(new Error('fill_gaps must not be called when Deezer fails format'));
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Corrupt Catalog Test',
          moodSummary: 'Testing invalid Deezer item batches.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['test'],
          },
          proposedTracks: [
            createProposal({ artist: 'Artist One', title: 'Track One' }),
            createProposal({ artist: 'Artist Two', title: 'Track Two' }),
          ],
        });
      });

      const runner = new PlaylistGraphRunner(llm.provider, catalogService, {
        now: () => FIXED_NOW_MS,
      });

      const caught = await captureRejection(runner.run('2 songs for invalid payload test'));

      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('CATALOG_UNAVAILABLE');
      expect(exception.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(exception.details).toEqual({
        attemptedCount: 2,
        failedCount: 2,
      });
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(deezerFetch).toHaveBeenCalledTimes(2);
      expect(metrics.snapshot().degradations).toEqual([
        {
          stage: 'resolve_catalog',
          provider: 'deezer',
          reason: 'invalid_output',
          count: 2,
        },
      ]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });
});
