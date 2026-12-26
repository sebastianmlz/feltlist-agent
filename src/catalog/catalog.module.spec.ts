import { Global, Inject, Injectable, Logger, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { AppModule } from '@/app.module';
import { DomainException } from '@/common/errors';
import { APP_ENV_TOKEN, AppConfigModule, AppConfigService, parseEnv } from '@/config';
import { CatalogModule } from './catalog.module';
import { CatalogService } from './catalog.service';
import {
  CATALOG_DEFAULT_CONCURRENCY,
  CATALOG_MAX_CONCURRENCY,
  CATALOG_MIN_CONCURRENCY,
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  PREVIEW_SOURCES,
  UNRESOLVED_CATALOG_REASONS,
} from './catalog.types';
import { mapWithConcurrency } from './concurrency';
import { DeezerClient } from './deezer.client';
import { DEEZER_FETCH_TOKEN, type FetchLike } from './deezer.types';
import * as catalogBarrel from './index';
import type {
  CatalogAttribution,
  CatalogDeezerAttribution,
  CatalogItunesAttribution,
  CatalogProvider,
  CatalogResolutionResult,
  CatalogResolutionStats,
  CatalogResolveOptions,
  CatalogTrackProposal,
  PreviewSource,
  ResolvedCatalogTrack,
  UnresolvedCatalogProposal,
  UnresolvedCatalogReason,
} from './index';
import { ItunesClient } from './itunes.client';
import { ITUNES_FETCH_TOKEN, ITUNES_NOW_TOKEN } from './itunes.types';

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
  trackExplicitness: 'explicit' | 'notExplicit' | 'cleaned' | 'unknown' | null;
  previewUrl: string | null;
  artworkUrl100: string | null;
  trackViewUrl: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });
}

function createRawDeezerTrack(overrides: Partial<RawDeezerTrack> = {}): RawDeezerTrack {
  return {
    id: 3135556,
    isrc: 'GBDUW0000059',
    title: 'Harder, Better, Faster, Stronger',
    artist: { name: 'Daft Punk' },
    album: {
      title: 'Discovery',
      cover_xl: 'https://e-cdns-images.dzcdn.net/images/cover/3135556/1000x1000-000000-80-0-0.jpg',
      cover_big: 'https://e-cdns-images.dzcdn.net/images/cover/3135556/500x500-000000-80-0-0.jpg',
      cover_medium:
        'https://e-cdns-images.dzcdn.net/images/cover/3135556/250x250-000000-80-0-0.jpg',
    },
    duration: 224,
    rank: 912345,
    explicit_lyrics: false,
    preview:
      'https://cdnt-preview.dzcdn.net/api/1/1/a/b/c/0/abc123.mp3?hdnea=exp=1760000000~hmac=deadbeef',
    link: 'https://www.deezer.com/track/3135556',
    ...overrides,
  };
}

function createRawItunesTrack(overrides: Partial<RawItunesTrack> = {}): RawItunesTrack {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: 1440811605,
    trackName: 'Harder, Better, Faster, Stronger',
    artistName: 'Daft Punk',
    collectionName: 'Discovery',
    trackTimeMillis: 224000,
    trackExplicitness: 'notExplicit',
    previewUrl:
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/4b/2e/3c/mzaf_1234567890.plus.aac.p.m4a',
    artworkUrl100:
      'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa/source/100x100bb.jpg',
    trackViewUrl: 'https://music.apple.com/us/album/discovery/697194953?i=697195443',
    ...overrides,
  };
}

function toRequestUrl(input: string | URL): URL {
  return input instanceof URL ? input : new URL(input);
}

@Injectable()
class CatalogConsumer {
  constructor(
    @Inject(CatalogService) readonly catalogService: CatalogService,
    @Inject(DeezerClient) readonly deezerClient: DeezerClient,
    @Inject(ItunesClient) readonly itunesClient: ItunesClient,
    @Inject(AppConfigService) readonly config: AppConfigService,
  ) {}
}

@Module({
  imports: [CatalogModule],
  providers: [CatalogConsumer],
  exports: [CatalogConsumer],
})
class CatalogConsumerModule {}

function createOfflineFetchModule(options: {
  deezerFetch: FetchLike;
  itunesFetch: FetchLike;
  nowFn?: () => number;
}) {
  @Global()
  @Module({
    providers: [
      { provide: DEEZER_FETCH_TOKEN, useValue: options.deezerFetch },
      { provide: ITUNES_FETCH_TOKEN, useValue: options.itunesFetch },
      ...(options.nowFn ? [{ provide: ITUNES_NOW_TOKEN, useValue: options.nowFn }] : []),
    ],
    exports: [DEEZER_FETCH_TOKEN, ITUNES_FETCH_TOKEN, ...(options.nowFn ? [ITUNES_NOW_TOKEN] : [])],
  })
  class OfflineFetchModule {}

  return OfflineFetchModule;
}

describe('CatalogModule & catalog barrel', () => {
  let moduleRef: TestingModule | undefined;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline catalog test');
    });
  });

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
    vi.restoreAllMocks();
  });

  describe('CA-5: public barrel exports (src/catalog/index.ts)', () => {
    it('CA-5: re-exports CatalogModule, CatalogService, mapWithConcurrency, and catalog constants alongside existing clients', () => {
      expect(catalogBarrel.CatalogModule).toBe(CatalogModule);
      expect(catalogBarrel.CatalogService).toBe(CatalogService);
      expect(catalogBarrel.mapWithConcurrency).toBe(mapWithConcurrency);

      expect(catalogBarrel.CATALOG_DEFAULT_CONCURRENCY).toBe(CATALOG_DEFAULT_CONCURRENCY);
      expect(catalogBarrel.CATALOG_MIN_CONCURRENCY).toBe(CATALOG_MIN_CONCURRENCY);
      expect(catalogBarrel.CATALOG_MAX_CONCURRENCY).toBe(CATALOG_MAX_CONCURRENCY);
      expect(catalogBarrel.PREVIEW_SOURCES).toBe(PREVIEW_SOURCES);
      expect(catalogBarrel.CATALOG_PROVIDERS).toBe(CATALOG_PROVIDERS);
      expect(catalogBarrel.UNRESOLVED_CATALOG_REASONS).toBe(UNRESOLVED_CATALOG_REASONS);
      expect(catalogBarrel.DEEZER_ATTRIBUTION).toBe(DEEZER_ATTRIBUTION);
      expect(catalogBarrel.ITUNES_ATTRIBUTION).toBe(ITUNES_ATTRIBUTION);

      expect(catalogBarrel.DeezerClient).toBe(DeezerClient);
      expect(catalogBarrel.ItunesClient).toBe(ItunesClient);
      expect(catalogBarrel.parseDeezerSearchResponse).toBeTypeOf('function');
      expect(catalogBarrel.parseItunesSearchResponse).toBeTypeOf('function');
      expect(catalogBarrel.upgradeItunesArtworkUrl).toBeTypeOf('function');
      expect(catalogBarrel.selectBestTrackMatch).toBeTypeOf('function');
      expect(catalogBarrel.deduplicateTracks).toBeTypeOf('function');
      expect(catalogBarrel.needsItunesFallback).toBeTypeOf('function');
      expect(catalogBarrel.DeezerClientError).toBeTypeOf('function');

      // Verifica en compilación la re-exportación de los tipos públicos de catalog.types.ts.
      const typeCheck = (
        source: PreviewSource,
        provider: CatalogProvider,
        reason: UnresolvedCatalogReason,
        deezer: CatalogDeezerAttribution,
        itunes: CatalogItunesAttribution,
        attribution: CatalogAttribution,
        proposal: CatalogTrackProposal,
        track: ResolvedCatalogTrack,
        unresolved: UnresolvedCatalogProposal,
        stats: CatalogResolutionStats,
        options: CatalogResolveOptions,
        result: CatalogResolutionResult,
      ) => ({
        source,
        provider,
        reason,
        deezer,
        itunes,
        attribution,
        proposal,
        track,
        unresolved,
        stats,
        options,
        result,
      });
      expect(typeCheck).toBeTypeOf('function');
    });
  });

  describe('CA-5: NestJS DI wiring in CatalogModule and AppModule', () => {
    it('CA-5: provides and exports DeezerClient, ItunesClient, and CatalogService from CatalogModule', async () => {
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, CatalogConsumerModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '5' }))
        .compile();

      const consumer = moduleRef.get(CatalogConsumer);
      expect(consumer.catalogService).toBeInstanceOf(CatalogService);
      expect(consumer.deezerClient).toBeInstanceOf(DeezerClient);
      expect(consumer.itunesClient).toBeInstanceOf(ItunesClient);
      expect(consumer.config).toBeInstanceOf(AppConfigService);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-5: resolves CatalogService, DeezerClient, and ItunesClient from AppModule', async () => {
      moduleRef = await Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '5' }))
        .compile();

      expect(moduleRef.get(CatalogService)).toBeInstanceOf(CatalogService);
      expect(moduleRef.get(DeezerClient)).toBeInstanceOf(DeezerClient);
      expect(moduleRef.get(ItunesClient)).toBeInstanceOf(ItunesClient);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-1..CA-5: integrated offline flow with real clients and mocked HTTP tokens', () => {
    it('CA-2, CA-3, CA-4, CA-5: resolves a mixed realistic batch end-to-end offline via DEEZER_FETCH_TOKEN and ITUNES_FETCH_TOKEN', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      let daftPunkCalls = 0;

      const airDeezerCover =
        'https://e-cdns-images.dzcdn.net/images/cover/air101/1000x1000-000000-80-0-0.jpg';
      const airItunesPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/11/22/33/mzaf_air.plus.aac.p.m4a';
      const tychoDeezerPreview =
        'https://cdnt-preview.dzcdn.net/api/1/1/t/y/c/0/tycho.mp3?hdnea=exp=1760000000~hmac=tycho';
      const tychoItunesCoverUpgraded =
        'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/ty/ch/o1/source/600x600bb.jpg';
      const khruangbinItunesCoverUpgraded =
        'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/kh/ru/an/source/600x600bb.jpg';

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const url = toRequestUrl(input);
        expect(url.origin).toBe('https://api.deezer.com');
        expect(url.pathname).toBe('/search');
        expect(url.searchParams.get('limit')).toBe('3');
        const q = url.searchParams.get('q') ?? '';

        if (q === 'Daft Punk Harder, Better, Faster, Stronger') {
          daftPunkCalls += 1;
          if (daftPunkCalls === 1) {
            return Promise.resolve(jsonResponse({ data: [createRawDeezerTrack()], total: 1 }));
          }
          // Duplicado con mismo ISRC en distinto casing/guiones y peor calidad (sin preview ni portada).
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 9993135556,
                  isrc: 'gbduw-0000-059',
                  rank: 120000,
                  preview: '',
                  album: {
                    title: 'Discovery',
                    cover_xl: null,
                    cover_big: null,
                    cover_medium: null,
                  },
                  link: 'https://www.deezer.com/track/9993135556',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === "Air La Femme d'Argent") {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 627285,
                  isrc: 'FRZ119700720',
                  title: "La Femme d'Argent",
                  artist: { name: 'Air' },
                  album: {
                    title: 'Moon Safari',
                    cover_xl: airDeezerCover,
                    cover_big: null,
                    cover_medium: null,
                  },
                  duration: 426,
                  rank: 780000,
                  preview: '',
                  link: 'https://www.deezer.com/track/627285',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === 'Tycho Awake') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 75382192,
                  isrc: 'USGI11400201',
                  title: 'Awake',
                  artist: { name: 'Tycho' },
                  album: {
                    title: 'Awake',
                    cover_xl: null,
                    cover_big: null,
                    cover_medium: null,
                  },
                  duration: 283,
                  rank: 650000,
                  preview: tychoDeezerPreview,
                  link: 'https://www.deezer.com/track/75382192',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === 'Khruangbin White Gloves') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 11223344,
                  isrc: 'GBAYE1500112',
                  title: 'White Gloves',
                  artist: { name: 'Khruangbin' },
                  album: {
                    title: 'The Universe Smiles Upon You',
                    cover_xl: null,
                    cover_big: null,
                    cover_medium: null,
                  },
                  duration: 218,
                  rank: 590000,
                  preview: null,
                  link: 'https://www.deezer.com/track/11223344',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === 'Soda Stereo De Música Ligera') {
          return Promise.resolve(
            jsonResponse({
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
              total: 1,
            }),
          );
        }

        if (q === 'Soda Stereo De Música Ligera (En Vivo)') {
          return Promise.resolve(
            jsonResponse({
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
                  preview:
                    'https://cdnt-preview.dzcdn.net/api/1/1/s/o/d/a/live.mp3?hdnea=exp=1760000000~hmac=sodalive',
                  link: 'https://www.deezer.com/track/440002',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === 'Obscure Band Ghost Track') {
          return Promise.resolve(jsonResponse({ data: [], total: 0 }));
        }

        if (q === 'Queen Bohemian Rhapsody') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 777001,
                  isrc: 'ZZKAR0000001',
                  title: 'Bohemian Rhapsody (Karaoke)',
                  artist: { name: 'Queen Tribute Band' },
                  album: { title: 'Karaoke Classics' },
                  link: 'https://www.deezer.com/track/777001',
                }),
              ],
              total: 1,
            }),
          );
        }

        if (q === 'Boards of Canada Roygbiv') {
          return Promise.resolve(jsonResponse({ message: 'Internal Server Error' }, 500));
        }

        throw new Error(`Unexpected Deezer query: ${q}`);
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const url = toRequestUrl(input);
        expect(url.origin).toBe('https://itunes.apple.com');
        expect(url.pathname).toBe('/search');
        expect(url.searchParams.get('media')).toBe('music');
        expect(url.searchParams.get('entity')).toBe('song');
        expect(url.searchParams.get('limit')).toBe('3');
        const term = url.searchParams.get('term') ?? '';

        if (term === "Air La Femme d'Argent") {
          return Promise.resolve(
            jsonResponse({
              resultCount: 1,
              results: [
                createRawItunesTrack({
                  trackId: 880001,
                  trackName: "La Femme d'Argent",
                  artistName: 'Air',
                  collectionName: 'Moon Safari',
                  previewUrl: airItunesPreview,
                  artworkUrl100:
                    'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/ai/r1/01/source/100x100bb.jpg',
                }),
              ],
            }),
          );
        }

        if (term === 'Tycho Awake') {
          return Promise.resolve(
            jsonResponse({
              resultCount: 1,
              results: [
                createRawItunesTrack({
                  trackId: 880002,
                  trackName: 'Awake',
                  artistName: 'Tycho',
                  collectionName: 'Awake',
                  previewUrl:
                    'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/ty/ch/o1/mzaf_tycho.plus.aac.p.m4a',
                  artworkUrl100:
                    'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/ty/ch/o1/source/100x100bb.jpg',
                }),
              ],
            }),
          );
        }

        if (term === 'Khruangbin White Gloves') {
          return Promise.resolve(
            jsonResponse({
              resultCount: 1,
              results: [
                createRawItunesTrack({
                  trackId: 880003,
                  trackName: 'White Gloves',
                  artistName: 'Khruangbin',
                  collectionName: 'The Universe Smiles Upon You',
                  previewUrl: null,
                  artworkUrl100:
                    'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/kh/ru/an/source/100x100bb.jpg',
                }),
              ],
            }),
          );
        }

        throw new Error(`Unexpected iTunes term: ${term}`);
      });

      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '5' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const proposals: CatalogTrackProposal[] = [
        {
          artist: 'Daft Punk',
          title: 'Harder, Better, Faster, Stronger',
          reason: 'Upbeat opener',
        },
        {
          artist: 'Daft Punk',
          title: 'Harder, Better, Faster, Stronger',
          reason: 'Duplicate entry',
        },
        {
          artist: 'Air',
          title: "La Femme d'Argent",
          reason: 'Downtempo drift',
        },
        { artist: 'Tycho', title: 'Awake' },
        { artist: 'Khruangbin', title: 'White Gloves' },
        { artist: 'Soda Stereo', title: 'De Música Ligera' },
        { artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' },
        { artist: '   ', title: 'Blank Artist' },
        { artist: 'Obscure Band', title: 'Ghost Track' },
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
        { artist: 'Boards of Canada', title: 'Roygbiv' },
      ];

      // Concurrencia 1 garantiza el orden determinista del par duplicado de Daft Punk en el mock.
      const result = await service.resolveBatch(proposals, { concurrency: 1 });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(10);
      expect(itunesFetch).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      expect(result.tracks).toHaveLength(6);
      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual([
        '3135556',
        '627285',
        '75382192',
        '11223344',
        '440001',
        '440002',
      ]);

      expect(result.tracks[0]).toMatchObject({
        previewSource: 'deezer',
        reason: 'Upbeat opener',
        externalUrl: 'https://www.deezer.com/track/3135556',
      });
      expect(result.tracks[1]).toMatchObject({
        previewUrl: airItunesPreview,
        previewSource: 'itunes',
        coverUrl: airDeezerCover,
        externalUrl: 'https://www.deezer.com/track/627285',
        reason: 'Downtempo drift',
      });
      expect(result.tracks[2]).toMatchObject({
        previewUrl: tychoDeezerPreview,
        previewSource: 'deezer',
        coverUrl: tychoItunesCoverUpgraded,
        externalUrl: 'https://www.deezer.com/track/75382192',
      });
      expect(result.tracks[3]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: khruangbinItunesCoverUpgraded,
        externalUrl: 'https://www.deezer.com/track/11223344',
      });
      expect(result.tracks[4]?.title).toBe('De Música Ligera');
      expect(result.tracks[5]?.title).toBe('De Música Ligera (En Vivo)');

      expect(result.unresolved).toEqual([
        { proposal: { artist: '   ', title: 'Blank Artist' }, reason: 'invalid_proposal' },
        { proposal: { artist: 'Obscure Band', title: 'Ghost Track' }, reason: 'not_found' },
        { proposal: { artist: 'Queen', title: 'Bohemian Rhapsody' }, reason: 'no_match' },
        { proposal: { artist: 'Boards of Canada', title: 'Roygbiv' }, reason: 'deezer_error' },
      ]);
      expect(result.stats).toEqual({
        proposedCount: 11,
        resolvedCount: 6,
        fallbackUsedCount: 3,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(result.attribution.itunes?.notice).toBe('provided courtesy of iTunes');
    });

    it('CA-1, CA-5: honors AppConfigService.catalogConcurrency via DI for a 22-track batch with real DeezerClient', async () => {
      const batch = Array.from({ length: 22 }, (_, index) => {
        const number = index + 1;
        const artist = `Artist ${String(number).padStart(2, '0')}`;
        const title = `Song ${String(number).padStart(2, '0')}`;
        return {
          proposal: { artist, title, reason: `Pick #${number}` },
          raw: createRawDeezerTrack({
            id: 500000 + number,
            isrc: `USDI2600${String(number).padStart(4, '0')}`,
            artist: { name: artist },
            title,
            rank: 400000 - number,
            link: `https://www.deezer.com/track/${500000 + number}`,
          }),
        };
      });
      const rawByQuery = new Map(
        batch.map((entry) => [`${entry.proposal.artist} ${entry.proposal.title}`, entry.raw]),
      );
      const pendingResponses: Array<{ deferred: Deferred<Response>; raw: RawDeezerTrack }> = [];
      let inFlight = 0;
      let maxInFlight = 0;

      const deezerFetch = vi.fn<FetchLike>(async (input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        const raw = rawByQuery.get(q)!;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const deferred = createDeferred<Response>();
        pendingResponses.push({ deferred, raw });
        try {
          return await deferred.promise;
        } finally {
          inFlight -= 1;
        }
      });
      const itunesFetch = vi.fn<FetchLike>(() => {
        throw new Error('iTunes should not be called for complete Deezer tracks');
      });

      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '4' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      let batchSettled = false;
      const pending = service.resolveBatch(batch.map((entry) => entry.proposal)).finally(() => {
        batchSettled = true;
      });

      while (!batchSettled && pendingResponses.length < 4) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(inFlight).toBe(4);
      expect(maxInFlight).toBe(4);

      while (!batchSettled || pendingResponses.length > 0) {
        if (pendingResponses.length === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          continue;
        }
        const current = pendingResponses.splice(0, pendingResponses.length).reverse();
        for (const entry of current) {
          entry.deferred.resolve(jsonResponse({ data: [entry.raw], total: 1 }));
        }
        await flushMicrotasks();
        expect(inFlight).toBeLessThanOrEqual(4);
      }

      const result = await pending;
      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(maxInFlight).toBe(4);
      expect(deezerFetch).toHaveBeenCalledTimes(22);
      expect(itunesFetch).not.toHaveBeenCalled();
      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(
        batch.map((entry) => String(entry.raw.id)),
      );
      expect(result.stats).toEqual({
        proposedCount: 22,
        resolvedCount: 22,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-4: throws DomainException CATALOG_UNAVAILABLE (503) when 100% of valid Deezer HTTP requests fail', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const deezerFetch = vi.fn<FetchLike>(() =>
        Promise.resolve(jsonResponse({ message: 'Service Unavailable' }, 503)),
      );
      const itunesFetch = vi.fn<FetchLike>(() => {
        throw new Error('iTunes should not be called when Deezer is unavailable');
      });

      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '3' }))
        .compile();

      const service = moduleRef.get(CatalogService);

      await expect(
        service.resolveBatch([
          { artist: 'Daft Punk', title: 'One More Time' },
          { artist: 'Justice', title: 'D.A.N.C.E.' },
        ]),
      ).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof DomainException &&
          error.code === 'CATALOG_UNAVAILABLE' &&
          error.getStatus() === 503
        );
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(2);
      expect(itunesFetch).not.toHaveBeenCalled();
    });

    it('CA-2, CA-4: degrades silently and activates cooldown on iTunes 429 without adding iTunes attribution', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const now = 1_760_000_000_000;

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        if (q === 'Artist One Song One') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 901,
                  isrc: 'USCD26000001',
                  artist: { name: 'Artist One' },
                  title: 'Song One',
                  preview: null,
                  link: 'https://www.deezer.com/track/901',
                }),
              ],
              total: 1,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            data: [
              createRawDeezerTrack({
                id: 902,
                isrc: 'USCD26000002',
                artist: { name: 'Artist Two' },
                title: 'Song Two',
                preview: null,
                link: 'https://www.deezer.com/track/902',
              }),
            ],
            total: 1,
          }),
        );
      });

      const itunesFetch = vi.fn<FetchLike>(() =>
        Promise.resolve(
          jsonResponse({ message: 'Too Many Requests' }, 429, { 'Retry-After': '60' }),
        ),
      );

      const OfflineFetchModule = createOfflineFetchModule({
        deezerFetch,
        itunesFetch,
        nowFn: () => now,
      });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const result = await service.resolveBatch(
        [
          { artist: 'Artist One', title: 'Song One' },
          { artist: 'Artist Two', title: 'Song Two' },
        ],
        { concurrency: 1 },
      );

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(itunesFetch).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();
      expect(result.tracks).toHaveLength(2);
      expect(result.tracks.every((track) => track.previewUrl === null)).toBe(true);
      expect(result.tracks.every((track) => track.previewSource === 'none')).toBe(true);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 0,
        missingPreviewCount: 2,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });
  });

  describe('clean version preference (allowExplicit) end-to-end offline', () => {
    const HUMBLE_EXPLICIT_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/h/u/m/0/humble-explicit.mp3?hdnea=exp=1760000000~hmac=exp1';
    const STILL_DRE_EXPLICIT_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/d/r/e/0/still-dre-explicit.mp3?hdnea=exp=1760000000~hmac=exp2';
    const SICKO_EXPLICIT_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/s/i/c/0/sicko-explicit.mp3?hdnea=exp=1760000000~hmac=exp3';
    const HUMBLE_CLEAN_ITUNES_PREVIEW =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/11/22/33/mzaf_humble_clean.plus.aac.p.m4a';
    const HUMBLE_EXPLICIT_ITUNES_PREVIEW =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/99/88/77/mzaf_humble_explicit.plus.aac.p.m4a';
    const STILL_DRE_EXPLICIT_ITUNES_PREVIEW =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/88/77/66/mzaf_dre_explicit.plus.aac.p.m4a';

    function createCleanPrefFetchMocks() {
      const deezerFetch = vi.fn<FetchLike>((input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        if (q === 'Kendrick Lamar HUMBLE.') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 6001,
                  isrc: 'USUM71703085',
                  title: 'HUMBLE.',
                  artist: { name: 'Kendrick Lamar' },
                  album: {
                    title: 'DAMN.',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/6001/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 177,
                  rank: 980000,
                  explicit_lyrics: true,
                  preview: HUMBLE_EXPLICIT_PREVIEW,
                  link: 'https://www.deezer.com/track/6001',
                }),
                createRawDeezerTrack({
                  id: 6002,
                  isrc: 'USUM71703086',
                  title: 'HUMBLE. (Clean)',
                  artist: { name: 'Kendrick Lamar' },
                  album: {
                    title: 'DAMN.',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/6002/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 177,
                  rank: 620000,
                  explicit_lyrics: false,
                  preview: null,
                  link: 'https://www.deezer.com/track/6002',
                }),
              ],
              total: 2,
            }),
          );
        }

        if (q === 'Dr. Dre Still D.R.E.') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 6003,
                  isrc: 'USIR19905121',
                  title: 'Still D.R.E.',
                  artist: { name: 'Dr. Dre' },
                  album: {
                    title: '2001',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/6003/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 270,
                  rank: 950000,
                  explicit_lyrics: true,
                  preview: STILL_DRE_EXPLICIT_PREVIEW,
                  link: 'https://www.deezer.com/track/6003',
                }),
                createRawDeezerTrack({
                  id: 6004,
                  isrc: 'USIR19905122',
                  title: 'Still D.R.E. (Clean)',
                  artist: { name: 'Dr. Dre & Snoop Dogg' },
                  album: {
                    title: '2001',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/6004/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 270,
                  rank: 420000,
                  explicit_lyrics: false,
                  preview: null,
                  link: 'https://www.deezer.com/track/6004',
                }),
              ],
              total: 2,
            }),
          );
        }

        if (q === 'Travis Scott SICKO MODE') {
          return Promise.resolve(
            jsonResponse({
              data: [
                createRawDeezerTrack({
                  id: 6005,
                  isrc: 'USSM11806660',
                  title: 'SICKO MODE',
                  artist: { name: 'Travis Scott' },
                  album: {
                    title: 'ASTROWORLD',
                    cover_xl:
                      'https://e-cdns-images.dzcdn.net/images/cover/6005/1000x1000-000000-80-0-0.jpg',
                  },
                  duration: 312,
                  rank: 920000,
                  explicit_lyrics: true,
                  preview: SICKO_EXPLICIT_PREVIEW,
                  link: 'https://www.deezer.com/track/6005',
                }),
              ],
              total: 1,
            }),
          );
        }

        throw new Error(`Unexpected Deezer query: ${q}`);
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const term = toRequestUrl(input).searchParams.get('term') ?? '';
        if (term === 'Kendrick Lamar HUMBLE.') {
          return Promise.resolve(
            jsonResponse({
              resultCount: 2,
              results: [
                createRawItunesTrack({
                  trackId: 7001,
                  trackName: 'HUMBLE.',
                  artistName: 'Kendrick Lamar',
                  collectionName: 'DAMN.',
                  trackExplicitness: 'explicit',
                  previewUrl: HUMBLE_EXPLICIT_ITUNES_PREVIEW,
                }),
                createRawItunesTrack({
                  trackId: 7002,
                  trackName: 'HUMBLE. (Clean)',
                  artistName: 'Kendrick Lamar',
                  collectionName: 'DAMN.',
                  trackExplicitness: 'cleaned',
                  previewUrl: HUMBLE_CLEAN_ITUNES_PREVIEW,
                }),
              ],
            }),
          );
        }

        if (term === 'Dr. Dre & Snoop Dogg Still D.R.E.') {
          return Promise.resolve(
            jsonResponse({
              resultCount: 1,
              results: [
                createRawItunesTrack({
                  trackId: 7003,
                  trackName: 'Still D.R.E.',
                  artistName: 'Dr. Dre',
                  collectionName: '2001',
                  trackExplicitness: 'explicit',
                  previewUrl: STILL_DRE_EXPLICIT_ITUNES_PREVIEW,
                }),
              ],
            }),
          );
        }

        throw new Error(`Unexpected iTunes term: ${term}`);
      });

      return { deezerFetch, itunesFetch };
    }

    const batchProposals: CatalogTrackProposal[] = [
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      { artist: 'Dr. Dre', title: 'Still D.R.E.' },
      { artist: 'Travis Scott', title: 'SICKO MODE' },
    ];

    it('CA-1, CA-2, CA-4: prefers clean Deezer versions, picks clean iTunes previews, blocks explicit-only iTunes previews, and retains explicit-only Deezer tracks with allowExplicit false', async () => {
      const { deezerFetch, itunesFetch } = createCleanPrefFetchMocks();
      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const result = await service.resolveBatch(batchProposals, {
        concurrency: 1,
        allowExplicit: false,
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(3);
      expect(itunesFetch).toHaveBeenCalledTimes(2);
      expect(result.tracks).toHaveLength(3);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '6002',
        explicit: false,
        previewUrl: HUMBLE_CLEAN_ITUNES_PREVIEW,
        previewSource: 'itunes',
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: '6004',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
      });
      expect(result.tracks[2]).toMatchObject({
        deezerTrackId: '6005',
        explicit: true,
        previewUrl: SICKO_EXPLICIT_PREVIEW,
        previewSource: 'deezer',
      });
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 3,
        resolvedCount: 3,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-4: omits iTunes attribution and fallbackUsedCount when only explicit iTunes previews exist for a clean track', async () => {
      const { deezerFetch, itunesFetch } = createCleanPrefFetchMocks();
      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const result = await service.resolveBatch([{ artist: 'Dr. Dre', title: 'Still D.R.E.' }], {
        allowExplicit: false,
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(1);
      expect(itunesFetch).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '6004',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it.each([
      { label: 'allowExplicit omitted', options: { concurrency: 1 } },
      { label: 'allowExplicit true', options: { concurrency: 1, allowExplicit: true } },
    ])(
      'CA-3: keeps selecting the higher-ranked explicit Deezer tracks without calling iTunes when $label',
      async ({ options }) => {
        const { deezerFetch, itunesFetch } = createCleanPrefFetchMocks();
        const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
        moduleRef = await Test.createTestingModule({
          imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
        })
          .overrideProvider(APP_ENV_TOKEN)
          .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
          .compile();

        const service = moduleRef.get(CatalogService);
        const result = await service.resolveBatch(batchProposals, options);

        expect(globalFetchSpy).not.toHaveBeenCalled();
        expect(deezerFetch).toHaveBeenCalledTimes(3);
        expect(itunesFetch).not.toHaveBeenCalled();
        expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['6001', '6003', '6005']);
        expect(result.tracks.every((track) => track.explicit === true)).toBe(true);
        expect(result.tracks.every((track) => track.previewSource === 'deezer')).toBe(true);
        expect(result.stats).toEqual({
          proposedCount: 3,
          resolvedCount: 3,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        });
        expect(result.attribution).toEqual({
          providers: ['deezer'],
          deezer: DEEZER_ATTRIBUTION,
        });
        expect('itunes' in result.attribution).toBe(false);
      },
    );

    it('CA-3, CA-4: enforces confirmed clean iTunes previews while permitting untagged cover fallback offline with allowExplicit false', async () => {
      const cleanedPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/10/10/10/mzaf_cleaned.plus.aac.p.m4a';
      const notExplicitPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/20/20/20/mzaf_not_explicit.plus.aac.p.m4a';
      const nullPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/30/30/30/mzaf_null.plus.aac.p.m4a';
      const unknownPreview =
        'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/40/40/40/mzaf_unknown.plus.aac.p.m4a';
      const coverOnlyArtwork100 =
        'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/50/50/50/source/100x100bb.jpg';
      const coverOnlyArtwork600 =
        'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/50/50/50/source/600x600bb.jpg';

      const deezerFetch = vi.fn<FetchLike>((input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        const byQuery: Record<string, RawDeezerTrack> = {
          'Alpha Track Clean': createRawDeezerTrack({
            id: 8001,
            isrc: 'USCL26000001',
            artist: { name: 'Alpha' },
            title: 'Track Clean',
            explicit_lyrics: false,
            preview: null,
            link: 'https://www.deezer.com/track/8001',
          }),
          'Beta Track NotExplicit': createRawDeezerTrack({
            id: 8002,
            isrc: 'USCL26000002',
            artist: { name: 'Beta' },
            title: 'Track NotExplicit',
            explicit_lyrics: false,
            preview: null,
            link: 'https://www.deezer.com/track/8002',
          }),
          'Gamma Track Null': createRawDeezerTrack({
            id: 8003,
            isrc: 'USCL26000003',
            artist: { name: 'Gamma' },
            title: 'Track Null',
            explicit_lyrics: false,
            preview: null,
            link: 'https://www.deezer.com/track/8003',
          }),
          'Delta Track Unknown': createRawDeezerTrack({
            id: 8004,
            isrc: 'USCL26000004',
            artist: { name: 'Delta' },
            title: 'Track Unknown',
            explicit_lyrics: false,
            preview: null,
            link: 'https://www.deezer.com/track/8004',
          }),
          'Epsilon Track MissingCover': createRawDeezerTrack({
            id: 8005,
            isrc: 'USCL26000005',
            artist: { name: 'Epsilon' },
            title: 'Track MissingCover',
            album: {
              title: 'Discovery',
              cover_xl: null,
              cover_big: null,
              cover_medium: null,
            },
            explicit_lyrics: false,
            preview: null,
            link: 'https://www.deezer.com/track/8005',
          }),
        };

        const raw = byQuery[q];
        if (!raw) throw new Error(`Unexpected Deezer query: ${q}`);
        return Promise.resolve(jsonResponse({ data: [raw], total: 1 }));
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const term = toRequestUrl(input).searchParams.get('term') ?? '';
        const byTerm: Record<string, RawItunesTrack> = {
          'Alpha Track Clean': createRawItunesTrack({
            trackId: 9001,
            artistName: 'Alpha',
            trackName: 'Track Clean',
            trackExplicitness: 'cleaned',
            previewUrl: cleanedPreview,
          }),
          'Beta Track NotExplicit': createRawItunesTrack({
            trackId: 9002,
            artistName: 'Beta',
            trackName: 'Track NotExplicit',
            trackExplicitness: 'notExplicit',
            previewUrl: notExplicitPreview,
          }),
          'Gamma Track Null': createRawItunesTrack({
            trackId: 9003,
            artistName: 'Gamma',
            trackName: 'Track Null',
            trackExplicitness: null,
            previewUrl: nullPreview,
          }),
          'Delta Track Unknown': createRawItunesTrack({
            trackId: 9004,
            artistName: 'Delta',
            trackName: 'Track Unknown',
            trackExplicitness: 'unknown',
            previewUrl: unknownPreview,
          }),
          'Epsilon Track MissingCover': createRawItunesTrack({
            trackId: 9005,
            artistName: 'Epsilon',
            trackName: 'Track MissingCover',
            trackExplicitness: null,
            previewUrl: nullPreview,
            artworkUrl100: coverOnlyArtwork100,
          }),
        };

        const raw = byTerm[term];
        if (!raw) throw new Error(`Unexpected iTunes term: ${term}`);
        return Promise.resolve(jsonResponse({ resultCount: 1, results: [raw] }));
      });

      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const result = await service.resolveBatch(
        [
          { artist: 'Alpha', title: 'Track Clean' },
          { artist: 'Beta', title: 'Track NotExplicit' },
          { artist: 'Gamma', title: 'Track Null' },
          { artist: 'Delta', title: 'Track Unknown' },
          { artist: 'Epsilon', title: 'Track MissingCover' },
        ],
        { concurrency: 1, allowExplicit: false },
      );

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(deezerFetch).toHaveBeenCalledTimes(5);
      expect(itunesFetch).toHaveBeenCalledTimes(5);
      expect(result.tracks).toHaveLength(5);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '8001',
        previewUrl: cleanedPreview,
        previewSource: 'itunes',
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: '8002',
        previewUrl: notExplicitPreview,
        previewSource: 'itunes',
      });
      expect(result.tracks[2]).toMatchObject({
        deezerTrackId: '8003',
        previewUrl: null,
        previewSource: 'none',
      });
      expect(result.tracks[3]).toMatchObject({
        deezerTrackId: '8004',
        previewUrl: null,
        previewSource: 'none',
      });
      expect(result.tracks[4]).toMatchObject({
        deezerTrackId: '8005',
        previewUrl: null,
        previewSource: 'none',
        coverUrl: coverOnlyArtwork600,
      });
      expect(result.stats).toEqual({
        proposedCount: 5,
        resolvedCount: 5,
        fallbackUsedCount: 3,
        missingPreviewCount: 3,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-3: omits iTunes attribution and fallbackUsedCount offline when only null/unknown iTunes previews exist and covers are present', async () => {
      const deezerFetch = vi.fn<FetchLike>((input) => {
        const q = toRequestUrl(input).searchParams.get('q') ?? '';
        const isNull = q === 'Gamma Track Null';
        return Promise.resolve(
          jsonResponse({
            data: [
              createRawDeezerTrack({
                id: isNull ? 8101 : 8102,
                isrc: isNull ? 'USCL26000101' : 'USCL26000102',
                artist: { name: isNull ? 'Gamma' : 'Delta' },
                title: isNull ? 'Track Null' : 'Track Unknown',
                explicit_lyrics: false,
                preview: null,
                link: `https://www.deezer.com/track/${isNull ? 8101 : 8102}`,
              }),
            ],
            total: 1,
          }),
        );
      });

      const itunesFetch = vi.fn<FetchLike>((input) => {
        const term = toRequestUrl(input).searchParams.get('term') ?? '';
        const isNull = term === 'Gamma Track Null';
        return Promise.resolve(
          jsonResponse({
            resultCount: 1,
            results: [
              createRawItunesTrack({
                trackId: isNull ? 9101 : 9102,
                artistName: isNull ? 'Gamma' : 'Delta',
                trackName: isNull ? 'Track Null' : 'Track Unknown',
                trackExplicitness: isNull ? null : 'unknown',
                previewUrl:
                  'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/99/99/99/mzaf_untagged.plus.aac.p.m4a',
              }),
            ],
          }),
        );
      });

      const OfflineFetchModule = createOfflineFetchModule({ deezerFetch, itunesFetch });
      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, OfflineFetchModule, CatalogModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(parseEnv({ NODE_ENV: 'test', CATALOG_CONCURRENCY: '1' }))
        .compile();

      const service = moduleRef.get(CatalogService);
      const result = await service.resolveBatch(
        [
          { artist: 'Gamma', title: 'Track Null' },
          { artist: 'Delta', title: 'Track Unknown' },
        ],
        { concurrency: 1, allowExplicit: false },
      );

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(result.tracks).toHaveLength(2);
      expect(result.tracks.every((t) => t.previewUrl === null && t.previewSource === 'none')).toBe(
        true,
      );
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 0,
        missingPreviewCount: 2,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });
  });
});
