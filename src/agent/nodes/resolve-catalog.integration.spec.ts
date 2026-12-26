import { END, START, StateGraph, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { Global, HttpStatus, Logger, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { PipelineMetricsRecorder } from '@/common';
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
  CatalogModule,
  CatalogService,
  DEEZER_ATTRIBUTION,
  DEEZER_FETCH_TOKEN,
  ITUNES_ATTRIBUTION,
  ITUNES_FETCH_TOKEN,
  type CatalogResolveOptions,
  type FetchLike,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import { APP_ENV_TOKEN, AppConfigModule, parseEnv } from '@/config';
import * as agentBarrel from '../index';
import type { CatalogResolver, ResolveCatalogNodeFn, ResolveCatalogNodeOptions } from '../index';
import type { ProposedTrack } from '../schemas';
import {
  PlaylistGraphState,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from '../state';
import * as nodeModule from './resolve-catalog.node';

interface RawDeezerTrack {
  id: number;
  isrc?: string | null;
  title: string;
  artist: { name: string };
  album: {
    title: string;
    cover_xl?: string | null;
    cover_big?: string | null;
    cover_medium?: string | null;
  };
  duration: number;
  rank: number;
  explicit_lyrics: boolean;
  preview: string | null;
  link: string;
}

interface RawItunesTrack {
  wrapperType: 'track';
  kind: 'song';
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName: string;
  trackTimeMillis: number;
  trackExplicitness: 'explicit' | 'notExplicit' | 'cleaned';
  previewUrl: string | null;
  artworkUrl100: string | null;
  trackViewUrl: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function toRequestUrl(input: string | URL): URL {
  return input instanceof URL ? input : new URL(input);
}

function createRawDeezerTrack(overrides: Partial<RawDeezerTrack> = {}): RawDeezerTrack {
  return {
    id: 67238735,
    isrc: 'GBDUW1300024',
    title: 'Instant Crush',
    artist: { name: 'Daft Punk' },
    album: {
      title: 'Random Access Memories',
      cover_xl: 'https://e-cdns-images.dzcdn.net/images/cover/67238735/1000x1000-000000-80-0-0.jpg',
      cover_big: 'https://e-cdns-images.dzcdn.net/images/cover/67238735/500x500-000000-80-0-0.jpg',
      cover_medium:
        'https://e-cdns-images.dzcdn.net/images/cover/67238735/250x250-000000-80-0-0.jpg',
    },
    duration: 337,
    rank: 920000,
    explicit_lyrics: false,
    preview:
      'https://cdnt-preview.dzcdn.net/api/1/1/i/n/s/t/instant-crush.mp3?hdnea=exp=1760000000~hmac=daft',
    link: 'https://www.deezer.com/track/67238735',
    ...overrides,
  };
}

function createRawItunesTrack(overrides: Partial<RawItunesTrack> = {}): RawItunesTrack {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: 1440881047,
    trackName: 'HUMBLE.',
    artistName: 'Kendrick Lamar',
    collectionName: 'DAMN.',
    trackTimeMillis: 177000,
    trackExplicitness: 'cleaned',
    previewUrl:
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/hu/mb/le/mzaf_humble_clean.plus.aac.p.m4a',
    artworkUrl100:
      'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/hu/mb/le/source/100x100bb.jpg',
    trackViewUrl: 'https://music.apple.com/us/album/damn/1440881047?i=1440881048',
    ...overrides,
  };
}

function createOfflineFetchModule(options: { deezerFetch: FetchLike; itunesFetch: FetchLike }) {
  @Global()
  @Module({
    providers: [
      { provide: DEEZER_FETCH_TOKEN, useValue: options.deezerFetch },
      { provide: ITUNES_FETCH_TOKEN, useValue: options.itunesFetch },
    ],
    exports: [DEEZER_FETCH_TOKEN, ITUNES_FETCH_TOKEN],
  })
  class OfflineFetchModule {}

  return OfflineFetchModule;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('resolve_catalog barrel exports and StateGraph offline integration', () => {
  let moduleRef: TestingModule | undefined;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline resolve_catalog integration');
    });
  });

  afterEach(async () => {
    try {
      await moduleRef?.close();
    } finally {
      moduleRef = undefined;
      vi.restoreAllMocks();
    }
  });

  async function compileTestGraph(options: {
    deezerFetch: FetchLike;
    itunesFetch: FetchLike;
    fillGapsProposals?: ProposedTrack[];
    resolveOptions?: ResolveCatalogNodeOptions['resolveOptions'];
  }) {
    const OfflineFetchModule = createOfflineFetchModule({
      deezerFetch: options.deezerFetch,
      itunesFetch: options.itunesFetch,
    });

    moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '2' }))
      .compile();

    const catalogService = moduleRef.get(CatalogService);
    expect(catalogService).toBeInstanceOf(CatalogService);

    const nodeName = agentBarrel.RESOLVE_CATALOG_NODE_NAME;
    const resolveNode = agentBarrel.createResolveCatalogNode(
      catalogService,
      options.resolveOptions ? { resolveOptions: options.resolveOptions } : undefined,
    );

    const graph = new StateGraph(PlaylistGraphState).addNode(nodeName, resolveNode);

    if (options.fillGapsProposals) {
      const retryProposals = options.fillGapsProposals;
      graph
        .addNode('fill_gaps', () => ({
          retryCount: 1,
          pendingProposals: retryProposals,
        }))
        .addEdge(START, nodeName)
        .addConditionalEdges(
          nodeName,
          (state: PlaylistGraphStateType) => (state.retryCount < 1 ? 'fill_gaps' : END),
          {
            fill_gaps: 'fill_gaps',
            [END]: END,
          },
        )
        .addEdge('fill_gaps', nodeName);
    } else {
      graph.addEdge(START, nodeName).addEdge(nodeName, END);
    }

    return graph.compile();
  }

  describe('CA-4: public barrel exports (src/agent/index.ts)', () => {
    it('CA-4: re-exports resolve_catalog constants, helper, factory, and types from src/agent/index.ts', () => {
      expect(agentBarrel.RESOLVE_CATALOG_NODE_NAME).toBe(nodeModule.RESOLVE_CATALOG_NODE_NAME);
      expect(agentBarrel.PERMANENT_UNRESOLVED_REASONS).toBe(
        nodeModule.PERMANENT_UNRESOLVED_REASONS,
      );
      expect(agentBarrel.selectProposalsToResolve).toBe(nodeModule.selectProposalsToResolve);
      expect(agentBarrel.createResolveCatalogNode).toBe(nodeModule.createResolveCatalogNode);

      expectTypeOf<CatalogService>().toExtend<CatalogResolver>();
      expectTypeOf<ResolveCatalogNodeOptions>().toEqualTypeOf<{
        resolveOptions?: Omit<CatalogResolveOptions, 'allowExplicit'>;
        now?: () => number;
        retryReserveMs?: number;
        metrics?: PipelineMetricsRecorder;
      }>();
      expectTypeOf<ResolveCatalogNodeFn>().toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          config?: LangGraphRunnableConfig,
        ) => Promise<PlaylistGraphUpdateType>
      >();
    });
  });

  describe('CA-1, CA-2, CA-3: offline StateGraph execution with real CatalogService', () => {
    it('CA-1, CA-2, CA-3: runs 2-pass StateGraph with clean preference, pre-filtering, retry, ISRC deduplication, and preserved attribution/metrics', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const humbleCleanItunesPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/hu/mb/le/mzaf_humble_clean.plus.aac.p.m4a';
      const humbleCover =
        'https://e-cdns-images.dzcdn.net/images/cover/350171282/1000x1000-000000-80-0-0.jpg';
      const tameImpalaPreview =
        'https://cdnt-preview.dzcdn.net/api/1/1/l/e/t/i/let-it-happen.mp3?hdnea=exp=1760000000~hmac=tame';
      const sodaLivePreview =
        'https://cdnt-preview.dzcdn.net/api/1/1/s/o/d/a/de-musica-ligera-live.mp3?hdnea=exp=1760000000~hmac=sodalive';

      const deezerQueries: string[] = [];
      let tameImpalaAttempts = 0;

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const url = toRequestUrl(input);
        expect(url.origin).toBe('https://api.deezer.com');
        expect(url.pathname).toBe('/search');
        const q = url.searchParams.get('q') ?? '';
        deezerQueries.push(q);

        if (q === 'Kendrick Lamar HUMBLE.') {
          return Promise.resolve(
            jsonResponse({
              total: 2,
              data: [
                createRawDeezerTrack({
                  id: 350171281,
                  isrc: 'USUM71703085',
                  title: 'HUMBLE.',
                  artist: { name: 'Kendrick Lamar' },
                  album: { title: 'DAMN.', cover_xl: humbleCover },
                  duration: 177,
                  rank: 950000,
                  explicit_lyrics: true,
                  preview:
                    'https://cdnt-preview.dzcdn.net/api/1/1/h/u/m/b/humble-explicit.mp3?hdnea=exp=1760000000~hmac=exp',
                  link: 'https://www.deezer.com/track/350171281',
                }),
                createRawDeezerTrack({
                  id: 350171282,
                  isrc: 'USUM71703086',
                  title: 'HUMBLE.',
                  artist: { name: 'Kendrick Lamar' },
                  album: { title: 'DAMN.', cover_xl: humbleCover },
                  duration: 177,
                  rank: 780000,
                  explicit_lyrics: false,
                  preview: null,
                  link: 'https://www.deezer.com/track/350171282',
                }),
              ],
            }),
          );
        }

        if (q === 'Daft Punk Instant Crush') {
          return Promise.resolve(
            jsonResponse({
              total: 1,
              data: [createRawDeezerTrack()],
            }),
          );
        }

        if (q === 'Unknown Band Phantom Song') {
          return Promise.resolve(jsonResponse({ total: 0, data: [] }));
        }

        if (q === 'Tame Impala Let It Happen') {
          tameImpalaAttempts += 1;
          if (tameImpalaAttempts === 1) {
            return Promise.resolve(jsonResponse({ message: 'Internal Server Error' }, 500));
          }
          return Promise.resolve(
            jsonResponse({
              total: 1,
              data: [
                createRawDeezerTrack({
                  id: 104215938,
                  isrc: 'AUUM71500342',
                  title: 'Let It Happen',
                  artist: { name: 'Tame Impala' },
                  album: {
                    title: 'Currents',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/104215938/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 467,
                  rank: 860000,
                  explicit_lyrics: false,
                  preview: tameImpalaPreview,
                  link: 'https://www.deezer.com/track/104215938',
                }),
              ],
            }),
          );
        }

        if (q === 'Julian Casablancas Instant Crush') {
          // Clave fallback distinta al pase 1, pero mismo ISRC GBDUW1300024 y menor calidad/rank.
          return Promise.resolve(
            jsonResponse({
              total: 1,
              data: [
                createRawDeezerTrack({
                  id: 99967238735,
                  isrc: 'gbduw-13000-24',
                  title: 'Instant Crush',
                  artist: { name: 'Daft Punk & Julian Casablancas' },
                  album: {
                    title: 'Random Access Memories',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/99967238735/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 337,
                  rank: 410000,
                  explicit_lyrics: false,
                  preview:
                    'https://cdnt-preview.dzcdn.net/api/1/1/i/n/s/t/instant-crush-alt.mp3?hdnea=exp=1760000000~hmac=alt',
                  link: 'https://www.deezer.com/track/99967238735',
                }),
              ],
            }),
          );
        }

        if (q === 'Soda Stereo De Música Ligera (En Vivo)') {
          return Promise.resolve(
            jsonResponse({
              total: 1,
              data: [
                createRawDeezerTrack({
                  id: 440002,
                  isrc: 'ARL119700002',
                  title: 'De Música Ligera (En Vivo)',
                  artist: { name: 'Soda Stereo' },
                  album: {
                    title: 'El Último Concierto',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/440002/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 265,
                  rank: 810000,
                  explicit_lyrics: false,
                  preview: sodaLivePreview,
                  link: 'https://www.deezer.com/track/440002',
                }),
              ],
            }),
          );
        }

        throw new Error(`Unexpected Deezer query: ${q}`);
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const url = toRequestUrl(input);
        expect(url.origin).toBe('https://itunes.apple.com');
        expect(url.pathname).toBe('/search');
        const term = url.searchParams.get('term') ?? '';

        if (term === 'Kendrick Lamar HUMBLE.') {
          return Promise.resolve(
            jsonResponse({
              resultCount: 2,
              results: [
                createRawItunesTrack({
                  trackId: 1440881040,
                  trackExplicitness: 'explicit',
                  previewUrl:
                    'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/hu/mb/le/mzaf_humble_explicit.plus.aac.p.m4a',
                }),
                createRawItunesTrack({
                  trackId: 1440881047,
                  trackExplicitness: 'cleaned',
                  previewUrl: humbleCleanItunesPreview,
                }),
              ],
            }),
          );
        }

        throw new Error(`Unexpected iTunes term: ${term}`);
      });

      const humbleProposal: ProposedTrack = {
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Sharp rhythmic anchor in a clean edition.',
      };
      const instantCrushProposal: ProposedTrack = {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Melancholic synth hook for pass 1.',
      };
      const phantomProposal: ProposedTrack = {
        artist: 'Unknown Band',
        title: 'Phantom Song',
        reason: 'Obscure track expected to be not_found.',
      };
      const letItHappenProposal: ProposedTrack = {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Psychedelic arc recovered on retry.',
      };
      const sodaLiveProposal: ProposedTrack = {
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        reason: 'Live rock climax requested in fill_gaps.',
      };

      const graph = await compileTestGraph({
        deezerFetch,
        itunesFetch,
        fillGapsProposals: [
          instantCrushProposal,
          phantomProposal,
          {
            artist: 'Julian Casablancas',
            title: 'Instant Crush',
            reason: 'Collaborator alias matching pass 1 ISRC.',
          },
          letItHappenProposal,
          sodaLiveProposal,
        ],
      });

      const finalState = await graph.invoke({
        prompt: 'clean energetic night playlist',
        constraints: {
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['hip-hop', 'indie', 'rock'],
        },
        pendingProposals: [
          humbleProposal,
          instantCrushProposal,
          phantomProposal,
          letItHappenProposal,
        ],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();

      // Pase 1: 4 queries; pase 2: 3 queries (Daft Punk y Phantom pre-filtrados, Let It Happen reintentado).
      expect(deezerFetch).toHaveBeenCalledTimes(7);
      expect(deezerQueries.filter((q) => q === 'Daft Punk Instant Crush')).toHaveLength(1);
      expect(deezerQueries.filter((q) => q === 'Unknown Band Phantom Song')).toHaveLength(1);
      expect(deezerQueries.filter((q) => q === 'Tame Impala Let It Happen')).toHaveLength(2);
      expect(deezerQueries.filter((q) => q === 'Julian Casablancas Instant Crush')).toHaveLength(1);
      expect(
        deezerQueries.filter((q) => q === 'Soda Stereo De Música Ligera (En Vivo)'),
      ).toHaveLength(1);
      expect(itunesFetch).toHaveBeenCalledTimes(1);

      expect(finalState.retryCount).toBe(1);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.resolvedTracks).toHaveLength(4);

      expect(finalState.resolvedTracks[0]).toMatchObject({
        deezerTrackId: '350171282',
        isrc: 'USUM71703086',
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        explicit: false,
        previewSource: 'itunes',
        previewUrl: humbleCleanItunesPreview,
        coverUrl: humbleCover,
        reason: humbleProposal.reason,
      });
      expect(finalState.resolvedTracks[1]).toMatchObject({
        deezerTrackId: '67238735',
        isrc: 'GBDUW1300024',
        artist: 'Daft Punk',
        title: 'Instant Crush',
        explicit: false,
        previewSource: 'deezer',
        reason: instantCrushProposal.reason,
      });
      expect(finalState.resolvedTracks[2]).toMatchObject({
        deezerTrackId: '104215938',
        isrc: 'AUUM71500342',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        previewSource: 'deezer',
        previewUrl: tameImpalaPreview,
        reason: letItHappenProposal.reason,
      });
      expect(finalState.resolvedTracks[3]).toMatchObject({
        deezerTrackId: '440002',
        isrc: 'ARL119700002',
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        previewSource: 'deezer',
        previewUrl: sodaLivePreview,
        reason: sodaLiveProposal.reason,
      });

      const isrcs = finalState.resolvedTracks.map((track) => track.isrc);
      expect(new Set(isrcs).size).toBe(isrcs.length);

      expect(finalState.unresolvedProposals).toEqual(
        expect.arrayContaining([
          { proposal: phantomProposal, reason: 'not_found' },
          { proposal: letItHappenProposal, reason: 'deezer_error' },
        ]),
      );

      expect(finalState.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(finalState.attribution.itunes?.notice).toBe('provided courtesy of iTunes');
      expect(finalState.metrics.fallbackUsedCount).toBe(1);
    });

    it('CA-3: degrades CATALOG_UNAVAILABLE on pass 2 with Logger.warn while preserving pass 1 tracks and attribution', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const pass1DaftPunk: ProposedTrack = {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Pass 1 opener resolved cleanly.',
      };
      const pass1Soda: ProposedTrack = {
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Pass 1 classic rock anchor.',
      };
      const pass2RetryA: ProposedTrack = {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Pass 2 fill_gaps track during Deezer outage.',
      };
      const pass2RetryB: ProposedTrack = {
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        reason: 'Pass 2 fill_gaps track during Deezer outage.',
      };

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        if (q === 'Daft Punk Instant Crush') {
          return Promise.resolve(jsonResponse({ total: 1, data: [createRawDeezerTrack()] }));
        }
        if (q === 'Soda Stereo De Música Ligera') {
          return Promise.resolve(
            jsonResponse({
              total: 1,
              data: [
                createRawDeezerTrack({
                  id: 440001,
                  isrc: 'ARL119000001',
                  title: 'De Música Ligera',
                  artist: { name: 'Soda Stereo' },
                  album: {
                    title: 'Canción Animal',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/440001/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 212,
                  rank: 890000,
                  preview:
                    'https://cdnt-preview.dzcdn.net/api/1/1/s/o/d/a/studio.mp3?hdnea=exp=1760000000~hmac=soda',
                  link: 'https://www.deezer.com/track/440001',
                }),
              ],
            }),
          );
        }
        return Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503));
      });

      const itunesFetch = vi.fn<FetchLike>(() => {
        throw new Error('iTunes should not be called in this scenario');
      });

      const graph = await compileTestGraph({
        deezerFetch,
        itunesFetch,
        fillGapsProposals: [pass2RetryA, pass2RetryB],
      });

      const finalState = await graph.invoke({
        prompt: 'late night indie rock',
        constraints: {
          allowExplicit: true,
          popularityBalance: 'balanced',
          moodTags: ['indie', 'rock'],
        },
        pendingProposals: [pass1DaftPunk, pass1Soda],
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(4);
      expect(itunesFetch).not.toHaveBeenCalled();
      const warnPayloads = (warnSpy.mock.calls as unknown[][])
        .map((call) => call[0])
        .filter((arg): arg is string => typeof arg === 'string')
        .map((raw) => JSON.parse(raw) as Record<string, unknown>);
      expect(warnPayloads).toContainEqual(
        expect.objectContaining({
          event: 'stage_degradation',
          stage: 'resolve_catalog',
          provider: 'deezer',
          code: 'CATALOG_UNAVAILABLE',
        }),
      );

      expect(finalState.retryCount).toBe(1);
      expect(finalState.pendingProposals).toEqual([]);
      expect(finalState.resolvedTracks.map((track) => track.deezerTrackId)).toEqual([
        '67238735',
        '440001',
      ]);
      expect(finalState.unresolvedProposals).toEqual([
        { proposal: pass2RetryA, reason: 'deezer_error' },
        { proposal: pass2RetryB, reason: 'deezer_error' },
      ]);
      expect(finalState.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect(finalState.metrics.fallbackUsedCount).toBe(0);
    });

    it('CA-3: propagates DomainException CATALOG_UNAVAILABLE (503) unchanged when 100% of pass 1 Deezer requests fail', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const deezerFetch = vi.fn<FetchLike>(() =>
        Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503)),
      );
      const itunesFetch = vi.fn<FetchLike>(() => {
        throw new Error('iTunes should not be called when Deezer is unavailable');
      });

      const graph = await compileTestGraph({ deezerFetch, itunesFetch });

      const error = await captureRejection(
        graph.invoke({
          prompt: 'late night indie rock',
          constraints: {
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie', 'rock'],
          },
          pendingProposals: [
            {
              artist: 'Daft Punk',
              title: 'Instant Crush',
              reason: 'Initial pass track.',
            },
            {
              artist: 'Tame Impala',
              title: 'Let It Happen',
              reason: 'Initial pass track.',
            },
          ],
        }),
      );

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(2);
      expect(itunesFetch).not.toHaveBeenCalled();
      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('CATALOG_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    });
  });
});
