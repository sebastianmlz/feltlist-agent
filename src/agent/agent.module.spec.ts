import { Global, HttpStatus, Inject, Injectable, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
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
import {
  CatalogService,
  DEEZER_ATTRIBUTION,
  DEEZER_FETCH_TOKEN,
  ITUNES_ATTRIBUTION,
  ITUNES_FETCH_TOKEN,
  type CatalogResolutionResult,
  type CatalogResolveOptions,
  type CatalogTrackProposal,
  type FetchLike,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import { AppModule } from '@/app.module';
import { DomainException } from '@/common/errors';
import { APP_ENV_TOKEN, AppConfigModule, AppConfigService, parseEnv } from '@/config';
import { AgentModule } from './agent.module';
import * as agentBarrel from './index';
import type {
  AssembleResponseNodeFn as BarrelAssembleResponseNodeFn,
  AssembleResponseNodeOptions as BarrelAssembleResponseNodeOptions,
  AssembleResponseResult as BarrelAssembleResponseResult,
  CompiledPlaylistGraph as BarrelCompiledPlaylistGraph,
  FillGapsNodeFn as BarrelFillGapsNodeFn,
  FillGapsNodeOptions as BarrelFillGapsNodeOptions,
  FillGapsPrompt as BarrelFillGapsPrompt,
  FillGapsPromptInput as BarrelFillGapsPromptInput,
  InsufficientTracksDetails as BarrelInsufficientTracksDetails,
  PlaylistGraphDeps as BarrelPlaylistGraphDeps,
  PlaylistGraphOptions as BarrelPlaylistGraphOptions,
  PlaylistGraphRunOptions as BarrelPlaylistGraphRunOptions,
  PostValidationRoute as BarrelPostValidationRoute,
} from './index';
import { GeminiLlmProvider } from './llm.provider';
import {
  GEMINI_CHAT_MODEL_FACTORY_TOKEN,
  LLM_PROVIDER_TOKEN,
  type ChatModelLike,
  type GeminiChatModelFactory,
  type LlmProvider,
  type LlmStructuredRequest,
  type StructuredRunnableLike,
} from './llm.types';
import {
  ASSEMBLE_RESPONSE_NODE_NAME,
  MAX_COVER_COLLAGE_URLS,
  assembleResponse,
  computeLatencyMs,
  createAssembleResponseNode,
  extractCoverCollageUrls,
  resolveFinalAttribution,
  type AssembleResponseNodeFn,
  type AssembleResponseNodeOptions,
  type AssembleResponseResult,
  type InsufficientTracksDetails,
} from './nodes/assemble-response.node';
import {
  FILL_GAPS_NODE_NAME,
  createFillGapsNode,
  filterNewFillGapsProposals,
  type FillGapsNodeFn,
  type FillGapsNodeOptions,
} from './nodes/fill-gaps.node';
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
import {
  FILL_GAPS_DEFAULT_TEMPERATURE,
  FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS,
  FILL_GAPS_SCHEMA_NAME,
  buildFillGapsPrompt,
  buildFillGapsSystemPrompt,
  buildFillGapsUserPrompt,
  calculateFillGapsCandidateCount,
  type FillGapsPrompt,
  type FillGapsPromptInput,
} from './prompts/fill-gaps.prompt';
import type { FillGapsOutput, PlanAndProposeOutput, ProposedTrack } from './schemas';

const FIXED_NOW_MS = 1_700_000_000_000;
const TEST_GEMINI_API_KEY = 'test-gemini-key-offline';
const TEST_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEEZER_COVER_URL =
  'https://e-cdns-images.dzcdn.net/images/cover/feltlist-cover/500x500-000000-80-0-0.jpg';
const DEEZER_PREVIEW_URL = 'https://cdns-preview-d.dzcdn.net/stream/c-feltlist-preview.mp3';
const ITUNES_PREVIEW_URL =
  'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/12/34/56/mzaf_let_it_happen.plus.aac.p.m4a';
const ITUNES_ARTWORK_100_URL =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/ab/cd/ef/abcdef/source/100x100bb.jpg';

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
    coverUrl: DEEZER_COVER_URL,
    previewUrl: DEEZER_PREVIEW_URL,
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/67238735',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
    ...overrides,
  };
}

function withoutInternalCoverSource(
  track: ResolvedCatalogTrack,
): Omit<ResolvedCatalogTrack, 'coverSource'> {
  const publicTrack: ResolvedCatalogTrack = { ...track };
  delete publicTrack.coverSource;
  return publicTrack;
}

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseSearchQuery(input: string | URL): string {
  const url = input instanceof URL ? input : new URL(input);
  return url.searchParams.get('q') ?? url.searchParams.get('term') ?? '';
}

function createMockModelFactory(impl: StructuredRunnableLike['invoke']) {
  const invoke = vi.fn<StructuredRunnableLike['invoke']>(impl);
  const withStructuredOutput = vi.fn<ChatModelLike['withStructuredOutput']>(() => ({ invoke }));
  const modelFactory = vi.fn<GeminiChatModelFactory>(() => ({ withStructuredOutput }));
  return { modelFactory, withStructuredOutput, invoke };
}

function createFakeLlm(
  implementation: (request: LlmStructuredRequest<unknown>) => Promise<unknown>,
): {
  provider: LlmProvider;
  generateStructured: ReturnType<
    typeof vi.fn<(request: LlmStructuredRequest<unknown>) => Promise<unknown>>
  >;
} {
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

function createFakeCatalog(
  implementation: (
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ) => Promise<CatalogResolutionResult>,
) {
  const resolveBatch = vi.fn(implementation);
  return {
    service: { resolveBatch },
    resolveBatch,
  };
}

function createOfflineBoundaryModule(providers: {
  geminiModelFactory?: GeminiChatModelFactory;
  deezerFetch?: FetchLike;
  itunesFetch?: FetchLike;
  graphOptions?: PlaylistGraphOptions;
}) {
  const entries = [
    ...(providers.geminiModelFactory
      ? [{ provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN, useValue: providers.geminiModelFactory }]
      : []),
    ...(providers.deezerFetch
      ? [{ provide: DEEZER_FETCH_TOKEN, useValue: providers.deezerFetch }]
      : []),
    ...(providers.itunesFetch
      ? [{ provide: ITUNES_FETCH_TOKEN, useValue: providers.itunesFetch }]
      : []),
    ...(providers.graphOptions
      ? [{ provide: PLAYLIST_GRAPH_OPTIONS_TOKEN, useValue: providers.graphOptions }]
      : []),
  ];

  @Global()
  @Module({
    providers: entries,
    exports: entries.map((entry) => entry.provide),
  })
  class OfflineBoundaryModule {}

  return OfflineBoundaryModule;
}

@Injectable()
class AgentConsumer {
  constructor(
    @Inject(PlaylistGraphRunner) readonly runner: PlaylistGraphRunner,
    @Inject(LLM_PROVIDER_TOKEN) readonly llmProvider: LlmProvider,
    @Inject(AppConfigService) readonly config: AppConfigService,
  ) {}
}

@Module({
  imports: [AgentModule],
  providers: [AgentConsumer],
  exports: [AgentConsumer],
})
class AgentConsumerModule {}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('AgentModule & agent barrel', () => {
  let moduleRef: TestingModule | undefined;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.reject(new Error('Real network calls are forbidden in agent.module.spec.ts')),
      );
  });

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
    vi.restoreAllMocks();
  });

  describe('CA-4 & CA-5: public barrel exports (src/agent/index.ts)', () => {
    it('CA-4, CA-5: re-exports AgentModule, graph, fill-gaps prompt/node, and route contracts', () => {
      expect(agentBarrel.AgentModule).toBe(AgentModule);
      expect(agentBarrel.PLAYLIST_GRAPH_OPTIONS_TOKEN).toBe(PLAYLIST_GRAPH_OPTIONS_TOKEN);
      expect(agentBarrel.compilePlaylistGraph).toBe(compilePlaylistGraph);
      expect(agentBarrel.PlaylistGraphRunner).toBe(PlaylistGraphRunner);
      expect(typeof routeAfterValidateAndFit).toBe('function');
      expect(agentBarrel.routeAfterValidateAndFit).toBe(routeAfterValidateAndFit);

      expect(agentBarrel.FILL_GAPS_SCHEMA_NAME).toBe(FILL_GAPS_SCHEMA_NAME);
      expect(agentBarrel.FILL_GAPS_DEFAULT_TEMPERATURE).toBe(FILL_GAPS_DEFAULT_TEMPERATURE);
      expect(agentBarrel.FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS).toBe(FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS);
      expect(agentBarrel.calculateFillGapsCandidateCount).toBe(calculateFillGapsCandidateCount);
      expect(agentBarrel.buildFillGapsSystemPrompt).toBe(buildFillGapsSystemPrompt);
      expect(agentBarrel.buildFillGapsUserPrompt).toBe(buildFillGapsUserPrompt);
      expect(agentBarrel.buildFillGapsPrompt).toBe(buildFillGapsPrompt);

      expect(agentBarrel.FILL_GAPS_NODE_NAME).toBe(FILL_GAPS_NODE_NAME);
      expect(agentBarrel.filterNewFillGapsProposals).toBe(filterNewFillGapsProposals);
      expect(agentBarrel.createFillGapsNode).toBe(createFillGapsNode);

      expect(agentBarrel.ASSEMBLE_RESPONSE_NODE_NAME).toBe(ASSEMBLE_RESPONSE_NODE_NAME);
      expect(agentBarrel.MAX_COVER_COLLAGE_URLS).toBe(MAX_COVER_COLLAGE_URLS);
      expect(agentBarrel.extractCoverCollageUrls).toBe(extractCoverCollageUrls);
      expect(agentBarrel.resolveFinalAttribution).toBe(resolveFinalAttribution);
      expect(agentBarrel.computeLatencyMs).toBe(computeLatencyMs);
      expect(agentBarrel.assembleResponse).toBe(assembleResponse);
      expect(agentBarrel.createAssembleResponseNode).toBe(createAssembleResponseNode);

      expectTypeOf<BarrelPlaylistGraphDeps>().toEqualTypeOf<PlaylistGraphDeps>();
      expectTypeOf<BarrelPlaylistGraphOptions>().toEqualTypeOf<PlaylistGraphOptions>();
      expectTypeOf<BarrelPlaylistGraphRunOptions>().toEqualTypeOf<PlaylistGraphRunOptions>();
      expectTypeOf<BarrelCompiledPlaylistGraph>().toEqualTypeOf<CompiledPlaylistGraph>();
      expectTypeOf<BarrelPostValidationRoute>().toEqualTypeOf<PostValidationRoute>();
      expectTypeOf<BarrelFillGapsPromptInput>().toEqualTypeOf<FillGapsPromptInput>();
      expectTypeOf<BarrelFillGapsPrompt>().toEqualTypeOf<FillGapsPrompt>();
      expectTypeOf<BarrelFillGapsNodeOptions>().toEqualTypeOf<FillGapsNodeOptions>();
      expectTypeOf<BarrelFillGapsNodeFn>().toEqualTypeOf<FillGapsNodeFn>();
      expectTypeOf<BarrelAssembleResponseNodeOptions>().toEqualTypeOf<AssembleResponseNodeOptions>();
      expectTypeOf<BarrelInsufficientTracksDetails>().toEqualTypeOf<InsufficientTracksDetails>();
      expectTypeOf<BarrelAssembleResponseResult>().toEqualTypeOf<AssembleResponseResult>();
      expectTypeOf<BarrelAssembleResponseNodeFn>().toEqualTypeOf<AssembleResponseNodeFn>();
    });
  });

  describe('CA-4: NestJS DI wiring in AgentModule and AppModule', () => {
    it('CA-4: boots AgentModule safely with empty GEMINI_API_KEY and exports LLM_PROVIDER_TOKEN and PlaylistGraphRunner', async () => {
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, AgentConsumerModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const llmProvider = moduleRef.get<LlmProvider>(LLM_PROVIDER_TOKEN);
      const consumer = moduleRef.get(AgentConsumer);

      expect(runner).toBeInstanceOf(PlaylistGraphRunner);
      expect(llmProvider).toBeInstanceOf(GeminiLlmProvider);
      expect(consumer.runner).toBe(runner);
      expect(consumer.llmProvider).toBe(llmProvider);
      expect(consumer.config.geminiApiKey).toBe('');
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-4: registers AgentModule inside AppModule and resolves PlaylistGraphRunner with empty GEMINI_API_KEY', async () => {
      moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const llmProvider = moduleRef.get<LlmProvider>(LLM_PROVIDER_TOKEN);

      expect(runner).toBeInstanceOf(PlaylistGraphRunner);
      expect(llmProvider).toBeInstanceOf(GeminiLlmProvider);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-1 & CA-2: end-to-end execution via DI overrides', () => {
    it('CA-1, CA-2, CA-4: runs plan_and_propose -> resolve_catalog -> validate_and_fit via overridden LLM_PROVIDER_TOKEN and CatalogService', async () => {
      const callOrder: string[] = [];

      const tameProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build for late-night listening.',
      });
      const sodaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Classic clean rock groove.',
      });
      const sodaDuplicate = createProposal({
        artist: '  soda stereo ',
        title: 'De Musica Ligera',
        reason: 'Duplicate that must be dropped before catalog resolution.',
      });
      const kendrickProposal = createProposal({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Explicit track filtered out by allowExplicit: false.',
      });
      const notFoundProposal = createProposal({
        artist: 'Unknown Ensemble',
        title: 'Phantom Signal',
        reason: 'Unresolvable candidate producing not_found.',
      });

      const planOutput: PlanAndProposeOutput = {
        title: 'DI Nocturnal Set',
        moodSummary: 'Clean nocturnal tracks orchestrated through NestJS DI.',
        constraints: {
          targetTrackCount: 2,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['nocturnal', 'clean'],
        },
        proposedTracks: [
          tameProposal,
          sodaProposal,
          sodaDuplicate,
          kendrickProposal,
          notFoundProposal,
        ],
      };

      const tameTrack = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        durationSec: 467,
        explicit: false,
        previewUrl: ITUNES_PREVIEW_URL,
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
      const unresolved: UnresolvedCatalogProposal[] = [
        { proposal: notFoundProposal, reason: 'not_found' },
      ];

      const llm = createFakeLlm(() => {
        callOrder.push('llm');
        return Promise.resolve(planOutput);
      });
      const catalog = createFakeCatalog(() => {
        callOrder.push('catalog');
        return Promise.resolve({
          tracks: [tameTrack, sodaTrack, kendrickTrack],
          unresolved,
          stats: {
            proposedCount: 4,
            resolvedCount: 3,
            fallbackUsedCount: 1,
            missingPreviewCount: 1,
          },
          attribution: {
            providers: ['deezer', 'itunes'],
            deezer: DEEZER_ATTRIBUTION,
            itunes: ITUNES_ATTRIBUTION,
          },
        });
      });

      const OfflineGraphOptionsModule = createOfflineBoundaryModule({
        graphOptions: { now: () => FIXED_NOW_MS },
      });

      moduleRef = await Test.createTestingModule({
        imports: [OfflineGraphOptionsModule, AppModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .overrideProvider(LLM_PROVIDER_TOKEN)
        .useValue(llm.provider)
        .overrideProvider(CatalogService)
        .useValue(catalog.service)
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const prompt = '3 canciones nocturnas limpias';
      const finalState = await runner.run(prompt);

      const expectedProposals = [tameProposal, sodaProposal, kendrickProposal, notFoundProposal];
      const expectedTameWithReason: ResolvedCatalogTrack = {
        ...tameTrack,
        reason: tameProposal.reason,
      };

      expect(callOrder).toEqual(['llm', 'catalog']);
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledWith(
        expectedProposals,
        expect.objectContaining({
          allowExplicit: false,
        }),
      );

      expect(finalState.prompt).toBe(prompt);
      expect(finalState.title).toBe(planOutput.title);
      expect(finalState.moodSummary).toBe(planOutput.moodSummary);
      expect(finalState.constraints).toEqual(planOutput.constraints);
      expect(finalState.proposedTracks).toEqual(expectedProposals);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.resolvedTracks).toEqual([expectedTameWithReason, sodaTrack, kendrickTrack]);
      expect(finalState.unresolvedProposals).toEqual(unresolved);
      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.validatedTracks).toEqual([expectedTameWithReason, sodaTrack]);
      expect(finalState.rejectedTracks).toEqual([kendrickTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(0);
      expect(finalState.finalPlaylist).toEqual({
        title: planOutput.title,
        moodSummary: planOutput.moodSummary,
        coverCollageUrls: [DEEZER_COVER_URL],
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
          resolvedCount: 3,
          fallbackUsedCount: 1,
          latencyMs: 0,
        },
        tracks: [expectedTameWithReason, sodaTrack],
      });
      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 1,
        startedAtMs: FIXED_NOW_MS,
      });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-1, CA-2, CA-4: runs the real GeminiLlmProvider + CatalogService stack offline via boundary tokens', async () => {
      const overlongReason = `${'Atmospheric groove built for calm midnight focus and steady energy. '.repeat(4)}end`;
      const expectedTruncatedReason = overlongReason.slice(0, 200).trim();

      const rawLlmPayload = {
        title: '  Midnight Focus Clean  ',
        moodSummary: 'Relaxed indie and rock tracks without explicit lyrics.',
        extraRootKey: 'ignored-by-tolerant-parser',
        constraints: {
          targetTrackCount: 2,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['midnight', 'focus'],
          extraConstraintKey: true,
        },
        proposedTracks: [
          {
            artist: 'Soda Stereo',
            title: 'De Música Ligera',
            reason: overlongReason,
            extraTrackKey: 'stripped',
          },
          {
            artist: 'Tame Impala',
            title: 'Let It Happen',
            reason: 'Hypnotic synth progression enriched with iTunes preview fallback.',
          },
          {
            artist: 'Kendrick Lamar',
            title: 'HUMBLE.',
            reason: 'Explicit-only candidate rejected by validate_and_fit.',
          },
          {
            artist: 'Khruangbin',
            title: 'Time (You and I)',
            reason: 'Warm groove kept even when neither provider has a preview.',
          },
        ],
      };

      const modelHarness = createMockModelFactory(() => Promise.resolve(rawLlmPayload));

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const query = parseSearchQuery(input).toLowerCase();

        if (query.includes('soda stereo')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 7194651,
                  isrc: 'ARBB09000011',
                  title: 'De Música Ligera',
                  artist: { name: 'Soda Stereo' },
                  album: { title: 'Canción Animal', cover_xl: DEEZER_COVER_URL },
                  duration: 212,
                  rank: 900_000,
                  explicit_lyrics: true,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/7194651',
                },
                {
                  id: 7194652,
                  isrc: 'ARBB09000012',
                  title: 'De Música Ligera',
                  artist: { name: 'Soda Stereo' },
                  album: { title: 'Canción Animal', cover_xl: DEEZER_COVER_URL },
                  duration: 212,
                  rank: 820_000,
                  explicit_lyrics: false,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/7194652',
                },
              ],
            }),
          );
        }

        if (query.includes('tame impala')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 104215938,
                  isrc: 'AUUM71500342',
                  title: 'Let It Happen',
                  artist: { name: 'Tame Impala' },
                  album: { title: 'Currents', cover_xl: DEEZER_COVER_URL },
                  duration: 467,
                  rank: 870_000,
                  explicit_lyrics: false,
                  preview: '',
                  link: 'https://www.deezer.com/track/104215938',
                },
              ],
            }),
          );
        }

        if (query.includes('kendrick lamar')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 350171281,
                  isrc: 'USUM71703085',
                  title: 'HUMBLE.',
                  artist: { name: 'Kendrick Lamar' },
                  album: { title: 'DAMN.', cover_xl: DEEZER_COVER_URL },
                  duration: 177,
                  rank: 950_000,
                  explicit_lyrics: true,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/350171281',
                },
              ],
            }),
          );
        }

        if (query.includes('khruangbin')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 987654321,
                  isrc: 'GBDUL2000101',
                  title: 'Time (You and I)',
                  artist: { name: 'Khruangbin' },
                  album: { title: 'Mordechai', cover_xl: DEEZER_COVER_URL },
                  duration: 342,
                  rank: 650_000,
                  explicit_lyrics: false,
                  preview: null,
                  link: 'https://www.deezer.com/track/987654321',
                },
              ],
            }),
          );
        }

        return Promise.resolve(createJsonResponse({ data: [] }));
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const term = parseSearchQuery(input).toLowerCase();

        if (term.includes('tame impala')) {
          return Promise.resolve(
            createJsonResponse({
              resultCount: 1,
              results: [
                {
                  wrapperType: 'track',
                  kind: 'song',
                  trackId: 1440833098,
                  trackName: 'Let It Happen',
                  artistName: 'Tame Impala',
                  collectionName: 'Currents',
                  trackTimeMillis: 467_000,
                  trackExplicitness: 'notExplicit',
                  previewUrl: ITUNES_PREVIEW_URL,
                  artworkUrl100: ITUNES_ARTWORK_100_URL,
                  trackViewUrl: 'https://music.apple.com/us/album/currents/1440833098',
                },
              ],
            }),
          );
        }

        return Promise.resolve(createJsonResponse({ resultCount: 0, results: [] }));
      });

      const OfflineBoundaryModule = createOfflineBoundaryModule({
        geminiModelFactory: modelHarness.modelFactory,
        deezerFetch,
        itunesFetch,
        graphOptions: { now: () => FIXED_NOW_MS },
      });

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineBoundaryModule, AgentModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(
          parseEnv({
            NODE_ENV: 'test',
            GEMINI_API_KEY: TEST_GEMINI_API_KEY,
            GEMINI_MODEL: TEST_GEMINI_MODEL,
            CATALOG_CONCURRENCY: '2',
          }),
        )
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const finalState = await runner.run('2 canciones limpias para concentrarme de noche');

      expect(modelHarness.modelFactory).toHaveBeenCalledTimes(1);
      expect(modelHarness.modelFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: TEST_GEMINI_API_KEY,
          model: TEST_GEMINI_MODEL,
          maxRetries: 0,
        }),
      );
      expect(modelHarness.invoke).toHaveBeenCalledTimes(1);
      expect(deezerFetch).toHaveBeenCalledTimes(4);
      expect(itunesFetch).toHaveBeenCalledTimes(2);
      expect(globalFetchSpy).not.toHaveBeenCalled();

      expect(finalState.title).toBe('Midnight Focus Clean');
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.unresolvedProposals).toEqual([]);
      expect(finalState.retryCount).toBe(0);

      expect(finalState.resolvedTracks).toHaveLength(4);
      const sodaResolved = finalState.resolvedTracks.find((t) => t.artist === 'Soda Stereo');
      const tameResolved = finalState.resolvedTracks.find((t) => t.artist === 'Tame Impala');
      const kendrickResolved = finalState.resolvedTracks.find((t) => t.artist === 'Kendrick Lamar');
      const khruangbinResolved = finalState.resolvedTracks.find((t) => t.artist === 'Khruangbin');

      expect(sodaResolved).toMatchObject({
        deezerTrackId: '7194652',
        explicit: false,
        previewSource: 'deezer',
        previewUrl: DEEZER_PREVIEW_URL,
        reason: expectedTruncatedReason,
      });
      expect(tameResolved).toMatchObject({
        deezerTrackId: '104215938',
        explicit: false,
        previewSource: 'itunes',
        previewUrl: ITUNES_PREVIEW_URL,
      });
      expect(kendrickResolved).toMatchObject({
        deezerTrackId: '350171281',
        explicit: true,
      });
      expect(khruangbinResolved).toMatchObject({
        deezerTrackId: '987654321',
        explicit: false,
        previewSource: 'none',
        previewUrl: null,
      });

      expect(finalState.rejectedTracks.map((t) => t.deezerTrackId)).toEqual(['350171281']);
      expect(finalState.validatedTracks).toHaveLength(2);
      expect(finalState.validatedTracks.every((t) => !t.explicit)).toBe(true);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.finalPlaylist).toEqual({
        title: 'Midnight Focus Clean',
        moodSummary: 'Relaxed indie and rock tracks without explicit lyrics.',
        coverCollageUrls: [DEEZER_COVER_URL],
        totalDurationSec: finalState.validatedTracks.reduce(
          (sum, track) => sum + track.durationSec,
          0,
        ),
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
          moodTags: ['midnight', 'focus'],
        },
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
          latencyMs: 0,
        },
        tracks: finalState.validatedTracks.map(withoutInternalCoverSource),
      });
      expect(finalState.validatedTracks.every((track) => track.coverSource !== undefined)).toBe(
        true,
      );
      expect(finalState.finalPlaylist?.tracks.every((track) => !('coverSource' in track))).toBe(
        true,
      );
      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 1,
        startedAtMs: FIXED_NOW_MS,
      });
    });

    it('CA-1, CA-3, CA-4, CA-5: recovers in 1 fill_gaps retry via overridden LLM_PROVIDER_TOKEN and CatalogService', async () => {
      const callOrder: string[] = [];

      const tameProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic groove.',
      });
      const sodaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Clean classic rock energy.',
      });
      const kendrickProposal = createProposal({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Explicit track filtered out.',
      });
      const khruangbinProposal = createProposal({
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        reason: 'Warm groove added during fill_gaps retry.',
      });

      const tameTrack = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        explicit: false,
        previewSource: 'deezer',
        reason: tameProposal.reason,
      });
      const sodaTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        explicit: false,
        previewSource: 'deezer',
        reason: sodaProposal.reason,
      });
      const kendrickTrack = createTrack({
        isrc: 'USUM71703085',
        deezerTrackId: '350171281',
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        explicit: true,
        reason: kendrickProposal.reason,
      });
      const khruangbinTrack = createTrack({
        isrc: 'GBDUL2000101',
        deezerTrackId: '987654321',
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        explicit: false,
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
        reason: khruangbinProposal.reason,
      });

      const llm = createFakeLlm((request) => {
        callOrder.push('llm');
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({
            proposedTracks: [khruangbinProposal],
          });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'DI Retry Set',
          moodSummary: 'Recovers on retry through NestJS DI.',
          constraints: {
            targetTrackCount: 3,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['nocturnal', 'clean'],
          },
          proposedTracks: [tameProposal, sodaProposal, kendrickProposal],
        });
      });

      const catalog = createFakeCatalog((proposals) => {
        callOrder.push('catalog');
        if (proposals.length === 1 && proposals[0]?.artist === 'Khruangbin') {
          return Promise.resolve({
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
          });
        }
        return Promise.resolve({
          tracks: [tameTrack, sodaTrack, kendrickTrack],
          unresolved: [],
          stats: {
            proposedCount: 3,
            resolvedCount: 3,
            fallbackUsedCount: 0,
            missingPreviewCount: 0,
          },
          attribution: {
            providers: ['deezer'],
            deezer: DEEZER_ATTRIBUTION,
          },
        });
      });

      const OfflineGraphOptionsModule = createOfflineBoundaryModule({
        graphOptions: { now: () => FIXED_NOW_MS },
      });

      moduleRef = await Test.createTestingModule({
        imports: [OfflineGraphOptionsModule, AppModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .overrideProvider(LLM_PROVIDER_TOKEN)
        .useValue(llm.provider)
        .overrideProvider(CatalogService)
        .useValue(catalog.service)
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const finalState = await runner.run('3 canciones nocturnas limpias');

      expect(callOrder).toEqual(['llm', 'catalog', 'llm', 'catalog']);
      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenNthCalledWith(
        2,
        [khruangbinProposal],
        expect.objectContaining({
          allowExplicit: false,
        }),
      );
      expect(finalState.validatedTracks).toEqual([tameTrack, sodaTrack, khruangbinTrack]);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.finalPlaylist).toEqual({
        title: 'DI Retry Set',
        moodSummary: 'Recovers on retry through NestJS DI.',
        coverCollageUrls: [DEEZER_COVER_URL],
        totalDurationSec: 1011,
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
          resolvedCount: 4,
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
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-3, CA-4, CA-5: recovers in 1 fill_gaps retry with the real GeminiLlmProvider + CatalogService stack offline via boundary tokens', async () => {
      let invokeCount = 0;
      const modelHarness = createMockModelFactory(() => {
        invokeCount += 1;
        if (invokeCount === 1) {
          return Promise.resolve({
            title: 'Offline Retry Clean Set',
            moodSummary: 'Clean tracks completed with one fill_gaps call.',
            constraints: {
              targetTrackCount: 2,
              allowExplicit: false,
              popularityBalance: 'balanced',
              moodTags: ['focus', 'clean'],
            },
            proposedTracks: [
              {
                artist: 'Soda Stereo',
                title: 'De Música Ligera',
                reason: 'Classic clean rock groove.',
              },
              {
                artist: 'Kendrick Lamar',
                title: 'HUMBLE.',
                reason: 'Explicit track filtered out.',
              },
            ],
          });
        }
        return Promise.resolve({
          proposedTracks: [
            {
              artist: 'Khruangbin',
              title: 'Time (You and I)',
              reason: 'Clean groove added on retry.',
            },
          ],
        });
      });

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const query = parseSearchQuery(input).toLowerCase();
        if (query.includes('soda stereo')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 7194652,
                  isrc: 'ARBB09000012',
                  title: 'De Música Ligera',
                  artist: { name: 'Soda Stereo' },
                  album: { title: 'Canción Animal', cover_xl: DEEZER_COVER_URL },
                  duration: 212,
                  rank: 820_000,
                  explicit_lyrics: false,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/7194652',
                },
              ],
            }),
          );
        }
        if (query.includes('kendrick lamar')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 350171281,
                  isrc: 'USUM71703085',
                  title: 'HUMBLE.',
                  artist: { name: 'Kendrick Lamar' },
                  album: { title: 'DAMN.', cover_xl: DEEZER_COVER_URL },
                  duration: 177,
                  rank: 950_000,
                  explicit_lyrics: true,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/350171281',
                },
              ],
            }),
          );
        }
        if (query.includes('khruangbin')) {
          return Promise.resolve(
            createJsonResponse({
              data: [
                {
                  id: 987654321,
                  isrc: 'GBDUL2000101',
                  title: 'Time (You and I)',
                  artist: { name: 'Khruangbin' },
                  album: { title: 'Mordechai', cover_xl: DEEZER_COVER_URL },
                  duration: 342,
                  rank: 650_000,
                  explicit_lyrics: false,
                  preview: DEEZER_PREVIEW_URL,
                  link: 'https://www.deezer.com/track/987654321',
                },
              ],
            }),
          );
        }
        return Promise.resolve(createJsonResponse({ data: [] }));
      });

      const itunesFetch = vi.fn<FetchLike>(() =>
        Promise.resolve(createJsonResponse({ resultCount: 0, results: [] })),
      );

      const OfflineBoundaryModule = createOfflineBoundaryModule({
        geminiModelFactory: modelHarness.modelFactory,
        deezerFetch,
        itunesFetch,
        graphOptions: { now: () => FIXED_NOW_MS },
      });

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineBoundaryModule, AgentModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(
          parseEnv({
            NODE_ENV: 'test',
            GEMINI_API_KEY: TEST_GEMINI_API_KEY,
            GEMINI_MODEL: TEST_GEMINI_MODEL,
            CATALOG_CONCURRENCY: '2',
          }),
        )
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const finalState = await runner.run('2 canciones limpias para concentrarme');

      expect(modelHarness.modelFactory).toHaveBeenCalledTimes(1);
      expect(modelHarness.invoke).toHaveBeenCalledTimes(2);
      expect(deezerFetch).toHaveBeenCalledTimes(3);
      expect(itunesFetch).not.toHaveBeenCalled();
      expect(globalFetchSpy).not.toHaveBeenCalled();

      expect(finalState.validatedTracks).toHaveLength(2);
      expect(finalState.validatedTracks.map((t) => t.artist)).toEqual([
        'Soda Stereo',
        'Khruangbin',
      ]);
      expect(finalState.rejectedTracks.map((t) => t.artist)).toEqual(['Kendrick Lamar']);
      expect(finalState.gapReport).toEqual({
        satisfied: true,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(finalState.retryCount).toBe(1);
      expect(finalState.finalPlaylist).toEqual({
        title: 'Offline Retry Clean Set',
        moodSummary: 'Clean tracks completed with one fill_gaps call.',
        coverCollageUrls: [DEEZER_COVER_URL],
        totalDurationSec: 554,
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
          moodTags: ['focus', 'clean'],
        },
        attribution: {
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        },
        metrics: {
          llmCalls: 2,
          retryCount: 1,
          retryOutcome: 'succeeded',
          resolvedCount: 3,
          fallbackUsedCount: 0,
          latencyMs: 0,
        },
        tracks: finalState.validatedTracks.map(withoutInternalCoverSource),
      });
      expect(finalState.validatedTracks.every((track) => track.coverSource !== undefined)).toBe(
        true,
      );
      expect(finalState.finalPlaylist?.tracks.every((track) => !('coverSource' in track))).toBe(
        true,
      );
      expect(finalState.metrics).toEqual({
        llmCalls: 2,
        fallbackUsedCount: 0,
        startedAtMs: FIXED_NOW_MS,
      });
    });
  });

  describe('CA-3 & CA-4: DomainException propagation via DI', () => {
    it('CA-3, CA-4: propagates LLM_UNAVAILABLE (503) when GEMINI_API_KEY is empty without hitting network or catalog', async () => {
      const catalog = createFakeCatalog(() =>
        Promise.reject(new Error('Catalog must not be called when Gemini API key is missing')),
      );

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, AgentModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .overrideProvider(CatalogService)
        .useValue(catalog.service)
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const caught = await captureRejection(runner.run('indie playlist'));

      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('LLM_UNAVAILABLE');
      expect(exception.message).toBe('Gemini API key is not configured');
      expect(exception.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(catalog.resolveBatch).not.toHaveBeenCalled();
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-3, CA-4: propagates the exact CATALOG_UNAVAILABLE DomainException instance thrown by overridden CatalogService', async () => {
      const catalogError = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Music catalog provider (Deezer) is currently unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
        { attemptedCount: 2, failedCount: 2 },
      );

      const llm = createFakeLlm(() =>
        Promise.resolve<PlanAndProposeOutput>({
          title: 'Indie Outage Test',
          moodSummary: 'Checks exact error reference propagation.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
          },
          proposedTracks: [
            createProposal({ artist: 'Daft Punk', title: 'Instant Crush' }),
            createProposal({ artist: 'Tame Impala', title: 'Let It Happen' }),
          ],
        }),
      );
      const catalog = createFakeCatalog(() => Promise.reject(catalogError));

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, AgentModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .overrideProvider(LLM_PROVIDER_TOKEN)
        .useValue(llm.provider)
        .overrideProvider(CatalogService)
        .useValue(catalog.service)
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const caught = await captureRejection(runner.run('indie playlist'));

      expect(caught).toBe(catalogError);
      expect(llm.generateStructured).toHaveBeenCalledTimes(1);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-4: propagates INSUFFICIENT_TRACKS (422) from assemble_response via DI when no valid tracks can be assembled', async () => {
      const missingOne = createProposal({ artist: 'Ghost One', title: 'Track One' });
      const missingTwo = createProposal({ artist: 'Ghost Two', title: 'Track Two' });

      const llm = createFakeLlm((request) => {
        if (request.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve<FillGapsOutput>({ proposedTracks: [missingTwo] });
        }
        return Promise.resolve<PlanAndProposeOutput>({
          title: 'Impossible Set',
          moodSummary: 'No tracks exist in catalog.',
          constraints: {
            targetTrackCount: 2,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['ambient'],
          },
          proposedTracks: [missingOne],
        });
      });
      const catalog = createFakeCatalog((proposals) =>
        Promise.resolve({
          tracks: [],
          unresolved: proposals.map((proposal) => ({ proposal, reason: 'not_found' as const })),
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

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, AgentModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '' }))
        .overrideProvider(LLM_PROVIDER_TOKEN)
        .useValue(llm.provider)
        .overrideProvider(CatalogService)
        .useValue(catalog.service)
        .compile();

      const runner = moduleRef.get(PlaylistGraphRunner);
      const caught = await captureRejection(runner.run('2 ghost tracks'));

      expect(llm.generateStructured).toHaveBeenCalledTimes(2);
      expect(catalog.resolveBatch).toHaveBeenCalledTimes(2);
      expect(caught).toBeInstanceOf(DomainException);
      const exception = caught as DomainException;
      expect(exception.code).toBe('INSUFFICIENT_TRACKS');
      expect(exception.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
      expect(exception.details).toEqual<InsufficientTracksDetails>({
        reason: 'no_resolved_tracks',
        resolvedCount: 0,
        rejectedCount: 0,
        unresolvedCount: 2,
        retryCount: 1,
      });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });
});
