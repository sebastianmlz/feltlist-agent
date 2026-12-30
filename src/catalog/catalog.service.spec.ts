import { HttpStatus, Logger, type Provider } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainException } from '@/common/errors';
import {
  DEGRADATION_REASONS,
  PIPELINE_METRICS_TOKEN,
  PipelineMetricsRegistry,
} from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import { AppConfigService, parseEnv } from '@/config';
import { CatalogService } from './catalog.service';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  UNRESOLVED_CATALOG_REASONS,
  type CatalogResolveOptions,
  type CatalogTrackProposal,
  type ResolvedCatalogTrack,
} from './catalog.types';
import { DeezerClient } from './deezer.client';
import {
  DEEZER_FETCH_TOKEN,
  DEEZER_NOW_TOKEN,
  DEEZER_QUOTA_ERROR_CODE,
  DEEZER_RATE_LIMIT_OPTIONS_TOKEN,
  DeezerClientError,
  type DeezerRateLimitOptions,
  type DeezerSearchOptions,
  type DeezerSearchQuery,
  type DeezerTrack,
  type FetchLike,
} from './deezer.types';
import { ItunesClient } from './itunes.client';
import type {
  ItunesFallbackQuery,
  ItunesFallbackResult,
  ItunesSearchOptions,
} from './itunes.types';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function waitForCondition(predicate: () => boolean, maxTicks = 100): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) {
      return;
    }
    await Promise.resolve();
  }
}

const DEEZER_PREVIEW_URL =
  'https://cdnt-preview.dzcdn.net/api/1/1/a/b/c/0/abc123.mp3?hdnea=exp=1760000000~hmac=deadbeef';
const DEEZER_COVER_URL =
  'https://e-cdns-images.dzcdn.net/images/cover/abc123/500x500-000000-80-0-0.jpg';
const ITUNES_PREVIEW_URL =
  'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/4b/2e/3c/mzaf_1234567890.plus.aac.p.m4a';
const ITUNES_COVER_URL =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa/source/600x600bb.jpg';

function createConfig(catalogConcurrency = 5): AppConfigService {
  return new AppConfigService(
    parseEnv({
      CATALOG_CONCURRENCY: String(catalogConcurrency),
    }),
  );
}

function createDeezerTrack(overrides: Partial<DeezerTrack> = {}): DeezerTrack {
  return {
    deezerTrackId: '3135556',
    isrc: 'GBDUW0000059',
    title: 'Harder, Better, Faster, Stronger',
    artist: 'Daft Punk',
    album: 'Discovery',
    durationSec: 224,
    rank: 912345,
    explicit: false,
    previewUrl: DEEZER_PREVIEW_URL,
    coverUrl: DEEZER_COVER_URL,
    externalUrl: 'https://www.deezer.com/track/3135556',
    ...overrides,
  };
}

function createItunesFallback(overrides: Partial<ItunesFallbackResult> = {}): ItunesFallbackResult {
  return {
    itunesTrackId: '1440811605',
    title: 'Harder, Better, Faster, Stronger',
    artist: 'Daft Punk',
    album: 'Discovery',
    durationSec: 224,
    explicit: false,
    previewUrl: ITUNES_PREVIEW_URL,
    coverUrl: ITUNES_COVER_URL,
    externalUrl: 'https://music.apple.com/us/album/discovery/697194953?i=697195443',
    ...overrides,
  };
}

function createNumberedBatch(count: number): Array<{
  proposal: CatalogTrackProposal;
  track: DeezerTrack;
}> {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const id = String(100000 + number);
    const artist = `Artist ${String(number).padStart(2, '0')}`;
    const title = `Track ${String(number).padStart(2, '0')}`;
    return {
      proposal: {
        artist,
        title,
        reason: `Mood fit #${number}`,
      },
      track: createDeezerTrack({
        deezerTrackId: id,
        isrc: `USFL2600${String(number).padStart(4, '0')}`,
        artist,
        title,
        album: `Album ${number}`,
        durationSec: 180 + number,
        rank: 500000 - number * 100,
        previewUrl: `https://cdnt-preview.dzcdn.net/api/1/1/t/${number}.mp3?hdnea=exp=1760000000~hmac=${number}`,
        coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/${id}/500x500-000000-80-0-0.jpg`,
        externalUrl: `https://www.deezer.com/track/${id}`,
      }),
    };
  });
}

function createService(options?: {
  catalogConcurrency?: number;
  searchTracks?: (
    query: DeezerSearchQuery,
    options?: DeezerSearchOptions,
  ) => Promise<DeezerTrack[]>;
  findFallback?: (
    query: ItunesFallbackQuery,
    options?: ItunesSearchOptions,
  ) => Promise<ItunesFallbackResult | null>;
}) {
  const searchTracks = vi.fn(options?.searchTracks ?? (() => Promise.resolve([])));
  const findFallback = vi.fn(options?.findFallback ?? (() => Promise.resolve(null)));
  const deezerClient = { searchTracks } as unknown as DeezerClient;
  const itunesClient = { findFallback } as unknown as ItunesClient;
  const config = createConfig(options?.catalogConcurrency ?? 5);
  const service = new CatalogService(deezerClient, itunesClient, config);

  return { service, searchTracks, findFallback, config };
}

describe('CatalogService', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('CA-1: bounded concurrency and deterministic ordering', () => {
    it('CA-1: resolves a 25-track batch with configured concurrency 5, peaking at 5 in flight and preserving input order', async () => {
      const batch = createNumberedBatch(25);
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const deferredByIndex = new Map<
        number,
        { deferred: Deferred<DeezerTrack[]>; track: DeezerTrack }
      >();
      let callIndex = 0;
      let inFlight = 0;
      let maxInFlight = 0;

      const { service, searchTracks, findFallback } = createService({
        catalogConcurrency: 5,
        searchTracks: async (query) => {
          const idx = callIndex;
          callIndex += 1;
          const track = trackByKey.get(`${query.artist}::${query.title}`)!;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);

          const deferred = createDeferred<DeezerTrack[]>();
          deferredByIndex.set(idx, { deferred, track });
          try {
            return await deferred.promise;
          } finally {
            inFlight -= 1;
          }
        },
      });

      const pending = service.resolveBatch(batch.map((item) => item.proposal));

      await flushMicrotasks();
      expect(inFlight).toBe(5);
      expect(maxInFlight).toBe(5);

      while (deferredByIndex.size > 0) {
        // Resuelve las peticiones activas en orden inverso para forzar preservación determinista.
        const active = [...deferredByIndex.entries()].sort(([a], [b]) => b - a);
        for (const [idx, entry] of active) {
          deferredByIndex.delete(idx);
          entry.deferred.resolve([entry.track]);
        }
        await flushMicrotasks();
        expect(inFlight).toBeLessThanOrEqual(5);
      }

      const result = await pending;

      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBe(5);
      expect(searchTracks).toHaveBeenCalledTimes(25);
      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(
        batch.map((item) => item.track.deezerTrackId),
      );
      expect(result.tracks.map((track) => track.reason)).toEqual(
        batch.map((item) => item.proposal.reason),
      );
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 25,
        resolvedCount: 25,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-1: allows options.concurrency to override AppConfigService.catalogConcurrency', async () => {
      const batch = createNumberedBatch(9);
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const deferreds = new Map<
        number,
        { deferred: Deferred<DeezerTrack[]>; track: DeezerTrack }
      >();
      let seq = 0;
      let inFlight = 0;
      let maxInFlight = 0;

      const { service } = createService({
        catalogConcurrency: 10,
        searchTracks: async (query) => {
          const id = seq++;
          const track = trackByKey.get(`${query.artist}::${query.title}`)!;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const deferred = createDeferred<DeezerTrack[]>();
          deferreds.set(id, { deferred, track });
          try {
            return await deferred.promise;
          } finally {
            inFlight -= 1;
          }
        },
      });

      const pending = service.resolveBatch(
        batch.map((item) => item.proposal),
        { concurrency: 3 },
      );

      await flushMicrotasks();
      expect(maxInFlight).toBe(3);

      while (deferreds.size > 0) {
        const current = [...deferreds.entries()];
        deferreds.clear();
        for (const [, entry] of current) {
          entry.deferred.resolve([entry.track]);
        }
        await flushMicrotasks();
      }

      const result = await pending;
      expect(maxInFlight).toBe(3);
      expect(result.tracks).toHaveLength(9);
    });

    it('CA-1: executes strictly sequentially when concurrency is 1', async () => {
      const batch = createNumberedBatch(4);
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      let inFlight = 0;
      let maxInFlight = 0;

      const { service } = createService({
        catalogConcurrency: 5,
        searchTracks: async (query) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Promise.resolve();
          inFlight -= 1;
          return [trackByKey.get(`${query.artist}::${query.title}`)!];
        },
      });

      const result = await service.resolveBatch(
        batch.map((item) => item.proposal),
        { concurrency: 1 },
      );

      expect(maxInFlight).toBe(1);
      expect(result.tracks).toHaveLength(4);
    });

    it('CA-1: caps active workers at proposal count when fewer items than concurrency limit', async () => {
      const batch = createNumberedBatch(2);
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const deferreds: Array<{ deferred: Deferred<DeezerTrack[]>; track: DeezerTrack }> = [];
      let inFlight = 0;
      let maxInFlight = 0;

      const { service } = createService({
        catalogConcurrency: 5,
        searchTracks: async (query) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const deferred = createDeferred<DeezerTrack[]>();
          deferreds.push({ deferred, track: trackByKey.get(`${query.artist}::${query.title}`)! });
          try {
            return await deferred.promise;
          } finally {
            inFlight -= 1;
          }
        },
      });

      const pending = service.resolveBatch(batch.map((item) => item.proposal));
      await flushMicrotasks();

      expect(inFlight).toBe(2);
      expect(maxInFlight).toBeLessThanOrEqual(2);

      for (const entry of deferreds.reverse()) {
        entry.deferred.resolve([entry.track]);
      }

      const result = await pending;
      expect(result.tracks.map((t) => t.deezerTrackId)).toEqual(
        batch.map((item) => item.track.deezerTrackId),
      );
    });

    it('CA-1: normalizes invalid and out-of-range concurrency values (0, -3, NaN, 99)', async () => {
      const measureMax = async (count: number, concurrency: number, configLimit = 4) => {
        const batch = createNumberedBatch(count);
        const trackByKey = new Map(
          batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
        );
        const deferreds: Array<{ deferred: Deferred<DeezerTrack[]>; track: DeezerTrack }> = [];
        let inFlight = 0;
        let maxInFlight = 0;

        const { service } = createService({
          catalogConcurrency: configLimit,
          searchTracks: async (query) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const deferred = createDeferred<DeezerTrack[]>();
            deferreds.push({ deferred, track: trackByKey.get(`${query.artist}::${query.title}`)! });
            try {
              return await deferred.promise;
            } finally {
              inFlight -= 1;
            }
          },
        });

        const pending = service.resolveBatch(
          batch.map((item) => item.proposal),
          { concurrency },
        );

        await flushMicrotasks();
        while (deferreds.length > 0) {
          const current = deferreds.splice(0, deferreds.length);
          for (const entry of current) {
            entry.deferred.resolve([entry.track]);
          }
          await flushMicrotasks();
        }

        await pending;
        return maxInFlight;
      };

      expect(await measureMax(10, 0, 4)).toBe(4);
      expect(await measureMax(10, -3, 4)).toBe(4);
      expect(await measureMax(10, Number.NaN, 4)).toBe(4);
      expect(await measureMax(25, 99, 4)).toBe(20);
    });

    it('CA-1: bounds Phase 2 (iTunes) concurrency and starts Phase 2 only after Phase 1 completes', async () => {
      const batch = createNumberedBatch(10).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const events: string[] = [];
      let deezerInFlight = 0;
      let itunesInFlight = 0;
      let maxItunesInFlight = 0;
      let itunesStartedWhileDeezerActive = false;
      const itunesDeferreds: Array<{
        deferred: Deferred<ItunesFallbackResult | null>;
        query: ItunesFallbackQuery;
      }> = [];

      const { service } = createService({
        catalogConcurrency: 5,
        searchTracks: async (query) => {
          deezerInFlight += 1;
          events.push(`deezer-start:${query.title}`);
          await Promise.resolve();
          deezerInFlight -= 1;
          events.push(`deezer-end:${query.title}`);
          return [trackByKey.get(`${query.artist}::${query.title}`)!];
        },
        findFallback: async (query) => {
          if (deezerInFlight > 0) {
            itunesStartedWhileDeezerActive = true;
          }
          events.push(`itunes-start:${query.title}`);
          itunesInFlight += 1;
          maxItunesInFlight = Math.max(maxItunesInFlight, itunesInFlight);
          const deferred = createDeferred<ItunesFallbackResult | null>();
          itunesDeferreds.push({ deferred, query });
          try {
            return await deferred.promise;
          } finally {
            itunesInFlight -= 1;
          }
        },
      });

      const pending = service.resolveBatch(
        batch.map((item) => item.proposal),
        { concurrency: 3 },
      );

      await waitForCondition(() => itunesInFlight >= 3);
      await flushMicrotasks();
      expect(itunesStartedWhileDeezerActive).toBe(false);
      expect(itunesInFlight).toBe(3);

      while (itunesDeferreds.length > 0) {
        const current = itunesDeferreds.splice(0, itunesDeferreds.length).reverse();
        for (const entry of current) {
          entry.deferred.resolve(
            createItunesFallback({
              artist: entry.query.artist,
              title: entry.query.title,
              previewUrl: `https://audio-ssl.mzstatic.com/preview/${encodeURIComponent(entry.query.title)}.m4a`,
            }),
          );
        }
        await flushMicrotasks();
        expect(itunesInFlight).toBeLessThanOrEqual(3);
      }

      const result = await pending;
      let lastDeezerEnd = -1;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.startsWith('deezer-end:')) {
          lastDeezerEnd = i;
          break;
        }
      }
      const firstItunesStart = events.findIndex((e) => e.startsWith('itunes-start:'));

      expect(lastDeezerEnd).toBeGreaterThanOrEqual(0);
      expect(firstItunesStart).toBeGreaterThan(lastDeezerEnd);
      expect(maxItunesInFlight).toBeGreaterThan(1);
      expect(maxItunesInFlight).toBeLessThanOrEqual(3);
      expect(result.stats).toEqual({
        proposedCount: 10,
        resolvedCount: 10,
        fallbackUsedCount: 10,
        missingPreviewCount: 0,
      });
      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(
        batch.map((item) => item.track.deezerTrackId),
      );
      expect(result.tracks.every((track) => track.previewSource === 'itunes')).toBe(true);
    });

    it('CA-1: forwards deezerOptions, itunesOptions, and matchOptions', async () => {
      const candidate = createDeezerTrack({
        artist: 'Radiohead',
        title: 'Everything In Its Right Place',
        previewUrl: null,
      });
      const { service, searchTracks, findFallback } = createService({
        searchTracks: () => Promise.resolve([candidate]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: candidate.artist,
              title: candidate.title,
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const deezerOptions: DeezerSearchOptions = { limit: 5, timeoutMs: 3000 };
      const itunesOptions: ItunesSearchOptions = { limit: 4, timeoutMs: 2500 };

      const result = await service.resolveBatch(
        [{ artist: 'Radiohead', title: 'Everything In Right Place' }],
        {
          deezerOptions,
          itunesOptions,
          matchOptions: { minScore: 0.99, minArtistScore: 0.99, minTitleScore: 0.99 },
        },
      );

      expect(searchTracks).toHaveBeenCalledWith(
        { artist: 'Radiohead', title: 'Everything In Right Place' },
        deezerOptions,
      );
      expect(findFallback).not.toHaveBeenCalled();
      expect(result.unresolved).toEqual([
        {
          proposal: { artist: 'Radiohead', title: 'Everything In Right Place' },
          reason: 'no_match',
        },
      ]);

      await service.resolveBatch(
        [{ artist: 'Radiohead', title: 'Everything In Its Right Place' }],
        { deezerOptions, itunesOptions },
      );

      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: candidate.artist,
          title: candidate.title,
          previewUrl: null,
          coverUrl: candidate.coverUrl,
        },
        itunesOptions,
      );
    });
  });

  describe('CA-2: strict conditional iTunes fallback and no-preview rule', () => {
    it('CA-2: skips iTunes entirely when Deezer provides both previewUrl and coverUrl', async () => {
      const deezerTrack = createDeezerTrack();
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
      });

      const result = await service.resolveBatch([
        {
          artist: 'Daft Punk',
          title: 'Harder, Better, Faster, Stronger',
          reason: 'Energetic synth groove',
        },
      ]);

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks).toEqual([
        {
          isrc: deezerTrack.isrc,
          deezerTrackId: deezerTrack.deezerTrackId,
          title: deezerTrack.title,
          artist: deezerTrack.artist,
          album: deezerTrack.album,
          durationSec: deezerTrack.durationSec,
          explicit: deezerTrack.explicit,
          popularityRank: deezerTrack.rank,
          coverUrl: deezerTrack.coverUrl,
          coverSource: 'deezer',
          previewUrl: deezerTrack.previewUrl,
          previewSource: 'deezer',
          externalUrl: deezerTrack.externalUrl,
          reason: 'Energetic synth groove',
        },
      ]);
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-2: fills missing previewUrl from iTunes while keeping Deezer coverUrl and externalUrl', async () => {
      const deezerTrack = createDeezerTrack({ previewUrl: null, coverUrl: DEEZER_COVER_URL });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: deezerTrack.artist,
          title: deezerTrack.title,
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        undefined,
      );
      expect(result.tracks[0]).toMatchObject({
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
        coverUrl: DEEZER_COVER_URL,
        externalUrl: deezerTrack.externalUrl,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(result.attribution.itunes?.notice).toBe('provided courtesy of iTunes');
    });

    it('CA-2: fills missing coverUrl from iTunes while keeping Deezer previewUrl and previewSource="deezer"', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
        coverUrl: ITUNES_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-2: keeps previewUrl=null and previewSource="none" when iTunes only supplies missing coverUrl', async () => {
      const deezerTrack = createDeezerTrack({ previewUrl: null, coverUrl: null });
      const { service } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: null,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: ITUNES_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-2: fills both previewUrl and coverUrl from iTunes when Deezer lacks both', async () => {
      const deezerTrack = createDeezerTrack({ previewUrl: '   ', coverUrl: '' });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
        coverUrl: ITUNES_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
      expect(result.attribution.providers).toEqual(['deezer', 'itunes']);
    });

    it('CA-2: retains track with previewUrl=null and previewSource="none" without iTunes attribution when iTunes returns null', async () => {
      const deezerTrack = createDeezerTrack({ previewUrl: null, coverUrl: DEEZER_COVER_URL });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () => Promise.resolve(null),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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

    it('CA-2: ignores blank iTunes previewUrl and does not overwrite Deezer coverUrl or count fallback usage', async () => {
      const deezerTrack = createDeezerTrack({ previewUrl: '   ', coverUrl: DEEZER_COVER_URL });
      const { service } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: '   ',
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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
    });

    it('CA-2: tolerates unexpected iTunes errors with Logger.warn and preserves the Deezer track', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const deezerTrack = createDeezerTrack({ previewUrl: null, coverUrl: DEEZER_COVER_URL });
      const { service } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () => Promise.reject(new Error('unexpected iTunes failure')),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(warnSpy).toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: deezerTrack.deezerTrackId,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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
  });

  describe('CA-3: deduplication before iTunes fallback', () => {
    it('CA-3: deduplicates tracks sharing the same normalized ISRC without adding merged duplicates to unresolved', async () => {
      const firstTrack = createDeezerTrack({
        deezerTrackId: '100',
        isrc: 'ar-bb0-90-00012',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        album: 'Canción Animal',
        rank: 700000,
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
      });
      const secondTrack = createDeezerTrack({
        deezerTrackId: '200',
        isrc: 'ARBB09000012',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        album: 'Obras Cumbres',
        rank: 900000,
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(
            query.title === 'De Música Ligera (2007 Remaster)' ? [secondTrack] : [firstTrack],
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Soda Stereo', title: 'De Música Ligera' },
        { artist: 'Soda Stereo', title: 'De Música Ligera (2007 Remaster)' },
      ]);

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]?.deezerTrackId).toBe('200');
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-3: deduplicates remaster vs original by artist::title before Phase 2, keeping the Deezer-preview winner with 0 iTunes calls', async () => {
      const remasterWithoutPreview = createDeezerTrack({
        deezerTrackId: '501',
        isrc: 'GBUM71109999',
        artist: 'Queen',
        title: 'Bohemian Rhapsody - 2011 Remaster',
        album: 'A Night At The Opera (2011 Remaster)',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const originalWithPreview = createDeezerTrack({
        deezerTrackId: '502',
        isrc: 'GBUM71029604',
        artist: 'Queen',
        title: 'Bohemian Rhapsody',
        album: 'A Night At The Opera',
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(
            query.title.includes('2011 Remaster')
              ? [remasterWithoutPreview]
              : [originalWithPreview],
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Queen', title: 'Bohemian Rhapsody (2011 Remaster)' },
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
      ]);

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '502',
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
      });
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-3: invokes iTunes only once when duplicate proposals resolve to the same preview-less song', async () => {
      const trackA = createDeezerTrack({
        deezerTrackId: '601',
        isrc: 'USRC17607839',
        artist: 'Fleetwood Mac',
        title: 'Dreams',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const trackB = createDeezerTrack({
        deezerTrackId: '602',
        isrc: 'usrc-1760-7839',
        artist: 'Fleetwood Mac',
        title: 'Dreams - 2004 Remaster',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(query.title.includes('2004') ? [trackB] : [trackA]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Fleetwood Mac',
              title: 'Dreams',
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Fleetwood Mac', title: 'Dreams' },
        { artist: 'Fleetwood Mac', title: 'Dreams (2004 Remaster)' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]?.previewSource).toBe('itunes');
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
    });

    it('CA-3: preserves distinct conditional variants (studio vs En Vivo)', async () => {
      const studioTrack = createDeezerTrack({
        deezerTrackId: '701',
        isrc: 'ARBB09000012',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        album: 'Canción Animal',
      });
      const liveTrack = createDeezerTrack({
        deezerTrackId: '702',
        isrc: 'ARBB09700199',
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        album: 'El Último Concierto',
      });

      const { service } = createService({
        searchTracks: (query) =>
          Promise.resolve(query.title.includes('En Vivo') ? [liveTrack] : [studioTrack]),
      });

      const result = await service.resolveBatch([
        { artist: 'Soda Stereo', title: 'De Música Ligera' },
        { artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' },
      ]);

      expect(result.tracks).toHaveLength(2);
      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['701', '702']);
      expect(result.unresolved).toEqual([]);
      expect(result.stats.resolvedCount).toBe(2);
    });
  });

  describe('requested version (T5)', () => {
    const studio = createDeezerTrack({
      deezerTrackId: '711',
      isrc: 'ARBB09000012',
      artist: 'Soda Stereo',
      title: 'De Música Ligera Remasterizado 2007',
      album: 'Me Verás Volver (Hits & Más)',
    });
    const live = createDeezerTrack({
      deezerTrackId: '712',
      isrc: 'ARBB09700199',
      artist: 'Soda Stereo',
      title: 'De Música Ligera En Vivo',
      album: 'El Último Concierto',
    });
    const studioProposal = { artist: 'Soda Stereo', title: 'De Música Ligera' };
    const liveProposal = { artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' };

    it('CA-3: reports a live proposal as no_match when Deezer only has the studio version', async () => {
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([studio]),
      });

      const result = await service.resolveBatch([studioProposal, liveProposal]);

      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['711']);
      expect(result.unresolved).toEqual([{ proposal: liveProposal, reason: 'no_match' }]);
      expect(findFallback).not.toHaveBeenCalled();
    });

    it('CA-3: picks each requested version when Deezer returns both', async () => {
      const { service } = createService({
        searchTracks: () => Promise.resolve([studio, live]),
      });

      const result = await service.resolveBatch([studioProposal, liveProposal]);

      expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['711', '712']);
      expect(result.unresolved).toEqual([]);
    });
  });

  describe('CA-4: stats, attribution, unresolved reasons, and error resilience', () => {
    it('CA-4: returns empty result without calling providers for an empty batch', async () => {
      const { service, searchTracks, findFallback } = createService();

      const result = await service.resolveBatch([]);

      expect(searchTracks).not.toHaveBeenCalled();
      expect(findFallback).not.toHaveBeenCalled();
      expect(result).toEqual({
        tracks: [],
        unresolved: [],
        stats: {
          proposedCount: 0,
          resolvedCount: 0,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        },
        attribution: {
          providers: [],
          deezer: DEEZER_ATTRIBUTION,
        },
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-4: omits reason property when the proposal does not include one and preserves it when defined', async () => {
      const trackA = createDeezerTrack({
        deezerTrackId: '1',
        isrc: 'ISRC1',
        artist: 'A',
        title: 'One',
      });
      const trackB = createDeezerTrack({
        deezerTrackId: '2',
        isrc: 'ISRC2',
        artist: 'B',
        title: 'Two',
      });

      const { service } = createService({
        searchTracks: (query) => Promise.resolve(query.artist === 'A' ? [trackA] : [trackB]),
      });

      const result = await service.resolveBatch([
        { artist: 'A', title: 'One', reason: 'Opens with warm guitar chords' },
        { artist: 'B', title: 'Two' },
      ]);

      expect(result.tracks[0]?.reason).toBe('Opens with warm guitar chords');
      expect(result.tracks[1]?.reason).toBeUndefined();
      expect('reason' in result.tracks[1]!).toBe(false);
    });

    it('CA-4: handles mixed batch with invalid_proposal, not_found, no_match, deezer_error, and resolved track in original order', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const validTrack = createDeezerTrack({
        deezerTrackId: '801',
        isrc: 'GBAYE0601498',
        artist: 'Coldplay',
        title: 'Clocks',
      });
      const karaokeCandidate = createDeezerTrack({
        deezerTrackId: '802',
        isrc: 'USKAR0000001',
        artist: 'Karaoke Tribute Band',
        title: 'Bohemian Rhapsody (Karaoke Version)',
        previewUrl: null,
      });

      const proposals: CatalogTrackProposal[] = [
        { artist: '   ', title: 'Blank Artist' },
        { artist: 'Ghost Artist', title: 'Nonexistent Track' },
        { artist: 'Coldplay', title: 'Clocks', reason: 'Iconic piano riff' },
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
        { artist: 'Blur', title: 'Song 2' },
        { artist: 'Valid Artist', title: '   ' },
      ];

      const { service, searchTracks, findFallback } = createService({
        searchTracks: (query) => {
          if (query.artist === 'Ghost Artist') return Promise.resolve([]);
          if (query.artist === 'Coldplay') return Promise.resolve([validTrack]);
          if (query.artist === 'Queen') return Promise.resolve([karaokeCandidate]);
          if (query.artist === 'Blur') {
            return Promise.reject(new DeezerClientError('TIMEOUT', 'Deezer request timed out'));
          }
          return Promise.resolve([]);
        },
      });

      const result = await service.resolveBatch(proposals);

      expect(searchTracks).toHaveBeenCalledTimes(4);
      expect(findFallback).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '801',
        previewSource: 'deezer',
        reason: 'Iconic piano riff',
      });
      expect(result.unresolved).toEqual([
        { proposal: proposals[0], reason: 'invalid_proposal' },
        { proposal: proposals[1], reason: 'not_found' },
        { proposal: proposals[3], reason: 'no_match' },
        { proposal: proposals[4], reason: 'deezer_error' },
        { proposal: proposals[5], reason: 'invalid_proposal' },
      ]);
      expect(result.stats).toEqual({
        proposedCount: 6,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
    });

    it('CA-4: throws DomainException CATALOG_UNAVAILABLE (503) when 100% of valid Deezer searches fail', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.reject(
            query.artist === 'Artist A'
              ? new DeezerClientError('RATE_LIMITED', 'Deezer quota exceeded', { statusCode: 429 })
              : new DeezerClientError('NETWORK_ERROR', 'ECONNRESET'),
          ),
      });

      let caught: unknown;
      try {
        await service.resolveBatch([
          { artist: '   ', title: 'Ignored Invalid' },
          { artist: 'Artist A', title: 'Track A' },
          { artist: 'Artist B', title: 'Track B' },
        ]);
      } catch (error) {
        caught = error;
      }

      expect(findFallback).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('CATALOG_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(domainError.details).toEqual({
        attemptedCount: 2,
        failedCount: 2,
      });
    });

    it('CA-4: does not throw CATALOG_UNAVAILABLE when at least one valid Deezer search responds (even with empty results)', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = createService({
        searchTracks: (query) =>
          query.artist === 'Failing Artist'
            ? Promise.reject(new DeezerClientError('TIMEOUT', 'Timed out'))
            : Promise.resolve([]),
      });

      const result = await service.resolveBatch([
        { artist: 'Failing Artist', title: 'Track 1' },
        { artist: 'Empty Artist', title: 'Track 2' },
      ]);

      expect(result.tracks).toEqual([]);
      expect(result.unresolved).toEqual([
        { proposal: { artist: 'Failing Artist', title: 'Track 1' }, reason: 'deezer_error' },
        { proposal: { artist: 'Empty Artist', title: 'Track 2' }, reason: 'not_found' },
      ]);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 0,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: [],
        deezer: DEEZER_ATTRIBUTION,
      });
    });

    it('CA-4: does not call providers or throw CATALOG_UNAVAILABLE when all proposals are invalid', async () => {
      const { service, searchTracks, findFallback } = createService();
      const proposals: CatalogTrackProposal[] = [
        { artist: '', title: 'Missing Artist' },
        { artist: 'Missing Title', title: '   ' },
      ];

      const result = await service.resolveBatch(proposals);

      expect(searchTracks).not.toHaveBeenCalled();
      expect(findFallback).not.toHaveBeenCalled();
      expect(result).toEqual({
        tracks: [],
        unresolved: [
          { proposal: proposals[0], reason: 'invalid_proposal' },
          { proposal: proposals[1], reason: 'invalid_proposal' },
        ],
        stats: {
          proposedCount: 2,
          resolvedCount: 0,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        },
        attribution: {
          providers: [],
          deezer: DEEZER_ATTRIBUTION,
        },
      });
    });

    it('CA-4: does not mutate the input proposals array or proposal objects', async () => {
      const proposal = Object.freeze({
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
        reason: 'Classic electronic track',
      });
      const proposals = Object.freeze([proposal]);
      const { service } = createService({
        searchTracks: () => Promise.resolve([createDeezerTrack()]),
      });

      const result = await service.resolveBatch(proposals);

      expect(result.tracks).toHaveLength(1);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]).toBe(proposal);
    });
  });

  describe('T4 audit hardening (H1, H2, H3, O1, O2)', () => {
    it('CA-4: rethrows unexpected non-DeezerClientError failures instead of masking them as CATALOG_UNAVAILABLE', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unexpectedError = new TypeError('Unexpected bug inside Deezer response mapping');
      const { service, findFallback } = createService({
        searchTracks: () => Promise.reject(unexpectedError),
      });

      await expect(
        service.resolveBatch([{ artist: 'Daft Punk', title: 'One More Time' }]),
      ).rejects.toBe(unexpectedError);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(findFallback).not.toHaveBeenCalled();
    });

    it('CA-4: rethrows unexpected non-DeezerClientError failures even when other proposals in the batch succeed', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unexpectedError = new Error('Unexpected programming failure');
      const { service } = createService({
        searchTracks: (query) =>
          query.artist === 'Buggy Artist'
            ? Promise.reject(unexpectedError)
            : Promise.resolve([createDeezerTrack({ artist: query.artist, title: query.title })]),
      });

      await expect(
        service.resolveBatch([
          { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
          { artist: 'Buggy Artist', title: 'Crash Track' },
        ]),
      ).rejects.toBe(unexpectedError);
    });

    it('CA-4: catches selectBestTrackMatch errors per proposal, logs Logger.warn, marks unresolved as no_match, and completes valid proposals', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const validTrack = createDeezerTrack({
        deezerTrackId: '901',
        isrc: 'GBDUW0000059',
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
      });
      const malformedCandidate = createDeezerTrack({
        deezerTrackId: '902',
        isrc: 'XXERR0000001',
        artist: undefined as unknown as string,
        title: 'Corrupt Candidate',
      });
      const proposals: CatalogTrackProposal[] = [
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger', reason: 'Valid opener' },
        { artist: 'Broken Match', title: 'Corrupt Candidate' },
      ];

      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(query.artist === 'Broken Match' ? [malformedCandidate] : [validTrack]),
      });

      const result = await service.resolveBatch(proposals);

      expect(findFallback).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const rawWarn = String(warnSpy.mock.calls[0]?.[0] ?? '');
      const parsedWarn = JSON.parse(rawWarn) as Record<string, unknown>;
      expect(parsedWarn).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'MATCH_ERROR',
      });
      expect(rawWarn).not.toContain('Broken Match');
      expect(rawWarn).not.toContain('Corrupt Candidate');
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]?.deezerTrackId).toBe('901');
      expect(result.unresolved).toEqual([{ proposal: proposals[1], reason: 'no_match' }]);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-4: marks a proposal whose matcher throws as no_match without throwing CATALOG_UNAVAILABLE even when it is the only proposal', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const malformedCandidate = createDeezerTrack({
        artist: undefined as unknown as string,
      });
      const proposal: CatalogTrackProposal = { artist: 'Only Broken', title: 'Song' };
      const { service } = createService({
        searchTracks: () => Promise.resolve([malformedCandidate]),
      });

      const result = await service.resolveBatch([proposal]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(result.tracks).toEqual([]);
      expect(result.unresolved).toEqual([{ proposal, reason: 'no_match' }]);
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 0,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-4: treats non-string artist or title values as invalid_proposal without throwing or calling providers', async () => {
      const validTrack = createDeezerTrack({
        deezerTrackId: '903',
        artist: 'Coldplay',
        title: 'Clocks',
      });
      const proposals = [
        { artist: null, title: 'Null Artist' },
        { artist: 'Undefined Title', title: undefined },
        { artist: 42, title: 'Numeric Artist' },
        { artist: 'Coldplay', title: 'Clocks' },
      ] as unknown as CatalogTrackProposal[];

      const { service, searchTracks, findFallback } = createService({
        searchTracks: () => Promise.resolve([validTrack]),
      });

      const result = await service.resolveBatch(proposals);

      expect(searchTracks).toHaveBeenCalledTimes(1);
      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]?.deezerTrackId).toBe('903');
      expect(result.unresolved).toEqual([
        { proposal: proposals[0], reason: 'invalid_proposal' },
        { proposal: proposals[1], reason: 'invalid_proposal' },
        { proposal: proposals[2], reason: 'invalid_proposal' },
      ]);
      expect(result.stats).toEqual({
        proposedCount: 4,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-4: returns empty result without CATALOG_UNAVAILABLE when all proposals have non-string artist or title', async () => {
      const proposals = [
        { artist: null, title: 'Missing' },
        { artist: 'Valid', title: 123 },
      ] as unknown as CatalogTrackProposal[];
      const { service, searchTracks, findFallback } = createService();

      const result = await service.resolveBatch(proposals);

      expect(searchTracks).not.toHaveBeenCalled();
      expect(findFallback).not.toHaveBeenCalled();
      expect(result).toEqual({
        tracks: [],
        unresolved: [
          { proposal: proposals[0], reason: 'invalid_proposal' },
          { proposal: proposals[1], reason: 'invalid_proposal' },
        ],
        stats: {
          proposedCount: 2,
          resolvedCount: 0,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        },
        attribution: {
          providers: [],
          deezer: DEEZER_ATTRIBUTION,
        },
      });
    });

    it('CA-4: includes DeezerClientError.reason in Logger.warn when a Deezer search fails partially', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = createService({
        searchTracks: (query) => {
          if (query.artist === 'Timeout Artist') {
            return Promise.reject(new DeezerClientError('TIMEOUT', 'Deezer request timed out'));
          }
          if (query.artist === 'Quota Artist') {
            return Promise.reject(
              new DeezerClientError('RATE_LIMITED', 'Deezer quota exceeded', { statusCode: 429 }),
            );
          }
          return Promise.resolve([]);
        },
      });

      const result = await service.resolveBatch([
        { artist: 'Timeout Artist', title: 'Track A' },
        { artist: 'Quota Artist', title: 'Track B' },
        { artist: 'Empty Artist', title: 'Track C' },
      ]);

      expect(result.unresolved.map((item) => item.reason)).toEqual([
        'deezer_error',
        'deezer_error',
        'not_found',
      ]);
      const loggedMessages = warnSpy.mock.calls.map((call) => String(call[0] ?? ''));
      const parsedLogs = loggedMessages.map((msg) => JSON.parse(msg) as Record<string, unknown>);
      expect(parsedLogs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'provider_degradation',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'TIMEOUT',
          }),
          expect.objectContaining({
            event: 'provider_degradation',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'RATE_LIMITED',
            status: 429,
          }),
        ]),
      );
      for (const msg of loggedMessages) {
        expect(msg).not.toContain('Timeout Artist');
        expect(msg).not.toContain('Quota Artist');
        expect(msg).not.toContain('Track A');
        expect(msg).not.toContain('Track B');
        expect(msg).not.toContain('Deezer request timed out');
        expect(msg).not.toContain('Deezer quota exceeded');
      }
    });

    it('CA-2: trims surrounding whitespace from Deezer previewUrl and coverUrl and skips iTunes when both are present', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: `  ${DEEZER_PREVIEW_URL}  `,
        coverUrl: `\t${DEEZER_COVER_URL}\n`,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
        previewSource: 'deezer',
      });
    });

    it('CA-2: trims surrounding whitespace from iTunes fallback previewUrl and coverUrl when Deezer has blank URLs', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: '   ',
        coverUrl: '  ',
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: `  ${ITUNES_PREVIEW_URL}  `,
              coverUrl: `  ${ITUNES_COVER_URL}\n`,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(result.tracks[0]).toMatchObject({
        previewUrl: ITUNES_PREVIEW_URL,
        coverUrl: ITUNES_COVER_URL,
        previewSource: 'itunes',
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
    });
  });

  describe('clean version preference (allowExplicit)', () => {
    const HUMBLE_EXPLICIT_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/h/u/m/0/humble-explicit.mp3?hdnea=exp=1760000000~hmac=exp1';
    const HUMBLE_CLEAN_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/h/u/m/0/humble-clean.mp3?hdnea=exp=1760000000~hmac=cln1';
    const STILL_DRE_EXPLICIT_PREVIEW =
      'https://cdnt-preview.dzcdn.net/api/1/1/d/r/e/0/still-dre-explicit.mp3?hdnea=exp=1760000000~hmac=exp2';
    const CLEAN_ITUNES_PREVIEW =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/11/22/33/mzaf_clean.plus.aac.p.m4a';
    const EXPLICIT_ITUNES_PREVIEW =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/99/88/77/mzaf_explicit.plus.aac.p.m4a';

    const humbleExplicit = createDeezerTrack({
      deezerTrackId: 'humble-exp',
      isrc: 'USUM71703085',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      album: 'DAMN.',
      durationSec: 177,
      rank: 980000,
      explicit: true,
      previewUrl: HUMBLE_EXPLICIT_PREVIEW,
      coverUrl: DEEZER_COVER_URL,
      externalUrl: 'https://www.deezer.com/track/humble-exp',
    });
    const humbleClean = createDeezerTrack({
      deezerTrackId: 'humble-cln',
      isrc: 'USUM71703086',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      album: 'DAMN.',
      durationSec: 177,
      rank: 620000,
      explicit: false,
      previewUrl: HUMBLE_CLEAN_PREVIEW,
      coverUrl: DEEZER_COVER_URL,
      externalUrl: 'https://www.deezer.com/track/humble-cln',
    });
    const stillDreExplicit = createDeezerTrack({
      deezerTrackId: 'dre-exp',
      isrc: 'USIR19905121',
      artist: 'Dr. Dre',
      title: 'Still D.R.E.',
      album: '2001',
      durationSec: 270,
      rank: 950000,
      explicit: true,
      previewUrl: STILL_DRE_EXPLICIT_PREVIEW,
      coverUrl: DEEZER_COVER_URL,
      externalUrl: 'https://www.deezer.com/track/dre-exp',
    });
    const stillDreClean = createDeezerTrack({
      deezerTrackId: 'dre-cln',
      isrc: 'USIR19905122',
      artist: 'Dr. Dre & Snoop Dogg',
      title: 'Still D.R.E. (Clean)',
      album: '2001',
      durationSec: 270,
      rank: 420000,
      explicit: false,
      previewUrl: null,
      coverUrl: DEEZER_COVER_URL,
      externalUrl: 'https://www.deezer.com/track/dre-cln',
    });

    it('CA-1: prefers clean Deezer versions for HUMBLE. and Still D.R.E. when allowExplicit is false even if explicit has higher rank, better score, is first, or has previewUrl', async () => {
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(
            query.title === 'HUMBLE.'
              ? [humbleExplicit, humbleClean]
              : [stillDreExplicit, stillDreClean],
          ),
        findFallback: () => Promise.resolve(null),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
          { artist: 'Dr. Dre', title: 'Still D.R.E.' },
        ],
        { allowExplicit: false },
      );

      expect(result.tracks).toHaveLength(2);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: HUMBLE_CLEAN_PREVIEW,
        previewSource: 'deezer',
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: 'dre-cln',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
      });
      expect(result.unresolved).toEqual([]);
      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: 'Dr. Dre & Snoop Dogg',
          title: 'Still D.R.E. (Clean)',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        { allowExplicit: false },
      );
    });

    it('CA-1: keeps the clean version during deduplication when duplicate proposals resolve to explicit and clean tracks with allowExplicit false', async () => {
      const humbleCleanNoPreview = createDeezerTrack({
        ...humbleClean,
        previewUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(
            query.title.includes('Clean') ? [humbleCleanNoPreview] : [humbleExplicit],
          ),
        findFallback: () => Promise.resolve(null),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
          { artist: 'Kendrick Lamar', title: 'HUMBLE. (Clean)' },
        ],
        { allowExplicit: false },
      );

      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
      });
      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: 'Kendrick Lamar',
          title: 'HUMBLE. (Clean)',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        { allowExplicit: false },
      );
    });

    it('CA-1: enforces preferClean true over matchOptions.preferClean false while keeping other matchOptions fields when allowExplicit is false', async () => {
      const collabOnly = createDeezerTrack({
        deezerTrackId: 'collab-only',
        isrc: 'USIR19905129',
        artist: 'Dr. Dre & Snoop Dogg',
        title: 'Still D.R.E. (Clean)',
        explicit: false,
        previewUrl: null,
      });
      const { service } = createService({
        searchTracks: (query) =>
          Promise.resolve(query.title === 'HUMBLE.' ? [humbleExplicit, humbleClean] : [collabOnly]),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
          { artist: 'Dr. Dre', title: 'Still D.R.E.' },
        ],
        {
          allowExplicit: false,
          matchOptions: { preferClean: false, minArtistScore: 0.95 },
        },
      );

      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]?.deezerTrackId).toBe('humble-cln');
      expect(result.tracks[0]?.explicit).toBe(false);
      expect(result.unresolved).toEqual([
        { proposal: { artist: 'Dr. Dre', title: 'Still D.R.E.' }, reason: 'no_match' },
      ]);
    });

    it('CA-2: returns the explicit track with explicit=true when only explicit exists in Deezer and allowExplicit is false', async () => {
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([humbleExplicit]),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-exp',
        explicit: true,
        previewUrl: HUMBLE_EXPLICIT_PREVIEW,
        previewSource: 'deezer',
      });
      expect(result.unresolved).toEqual([]);
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 0,
        missingPreviewCount: 0,
      });
    });

    it('CA-2: rejects clean karaoke, cover, and unrequested live variants and returns the legitimate explicit studio track when allowExplicit is false', async () => {
      const cleanKaraoke = createDeezerTrack({
        deezerTrackId: 'humble-karaoke',
        title: 'HUMBLE. (Karaoke Version)',
        artist: 'Kendrick Lamar',
        explicit: false,
      });
      const cleanCover = createDeezerTrack({
        deezerTrackId: 'humble-cover',
        title: 'HUMBLE. (Piano Cover)',
        artist: 'Kendrick Lamar',
        explicit: false,
      });
      const cleanLive = createDeezerTrack({
        deezerTrackId: 'humble-live',
        title: 'HUMBLE. (Live)',
        artist: 'Kendrick Lamar',
        explicit: false,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([cleanKaraoke, cleanCover, cleanLive, humbleExplicit]),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-exp',
        explicit: true,
      });
      expect(result.unresolved).toEqual([]);
    });

    it('CA-2: keeps explicit=true and skips iTunes fallback when an explicit-only Deezer track lacks previewUrl and allowExplicit is false', async () => {
      const explicitNoPreview = createDeezerTrack({
        ...humbleExplicit,
        previewUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([explicitNoPreview]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Kendrick Lamar',
              title: 'HUMBLE.',
              explicit: false,
              previewUrl: CLEAN_ITUNES_PREVIEW,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-exp',
        explicit: true,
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
      { label: 'allowExplicit omitted', baseOptions: {} },
      { label: 'allowExplicit true', baseOptions: { allowExplicit: true } },
    ])(
      'CA-3: preserves explicit selection, deduplication, fallback application, and unwrapped itunesOptions when $label',
      async ({ baseOptions }) => {
        const cleanNoPreview = createDeezerTrack({ ...humbleClean, previewUrl: null });
        const explicitNoPreview = createDeezerTrack({
          ...stillDreExplicit,
          previewUrl: null,
        });
        const itunesOptions: ItunesSearchOptions = { limit: 4, timeoutMs: 2500 };

        const { service, findFallback } = createService({
          searchTracks: (query) => {
            if (query.title === 'HUMBLE.') return Promise.resolve([humbleExplicit, humbleClean]);
            if (query.title === 'HUMBLE. (Clean)') return Promise.resolve([cleanNoPreview]);
            return Promise.resolve([explicitNoPreview, stillDreClean]);
          },
          findFallback: () =>
            Promise.resolve(
              createItunesFallback({
                artist: 'Dr. Dre',
                title: 'Still D.R.E.',
                explicit: true,
                previewUrl: EXPLICIT_ITUNES_PREVIEW,
              }),
            ),
        });

        const withOptions = await service.resolveBatch(
          [
            { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
            { artist: 'Kendrick Lamar', title: 'HUMBLE. (Clean)' },
            { artist: 'Dr. Dre', title: 'Still D.R.E.' },
          ],
          { ...baseOptions, itunesOptions },
        );

        expect(withOptions.tracks).toHaveLength(2);
        expect(withOptions.tracks[0]).toMatchObject({
          deezerTrackId: 'humble-exp',
          explicit: true,
          previewSource: 'deezer',
        });
        expect(withOptions.tracks[1]).toMatchObject({
          deezerTrackId: 'dre-exp',
          explicit: true,
          previewUrl: EXPLICIT_ITUNES_PREVIEW,
          previewSource: 'itunes',
        });
        expect(withOptions.stats).toEqual({
          proposedCount: 3,
          resolvedCount: 2,
          fallbackUsedCount: 1,
          missingPreviewCount: 0,
        });
        expect(withOptions.attribution).toEqual({
          providers: ['deezer', 'itunes'],
          deezer: DEEZER_ATTRIBUTION,
          itunes: ITUNES_ATTRIBUTION,
        });
        expect(findFallback).toHaveBeenCalledTimes(1);
        expect(findFallback.mock.calls[0]?.[1]).toBe(itunesOptions);

        const { service: noOptsService, findFallback: noOptsFallback } = createService({
          searchTracks: () => Promise.resolve([explicitNoPreview]),
          findFallback: () => Promise.resolve(null),
        });

        await noOptsService.resolveBatch(
          [{ artist: 'Dr. Dre', title: 'Still D.R.E.' }],
          baseOptions,
        );
        expect(noOptsFallback).toHaveBeenCalledWith(
          {
            artist: 'Dr. Dre',
            title: 'Still D.R.E.',
            previewUrl: null,
            coverUrl: DEEZER_COVER_URL,
          },
          undefined,
        );
      },
    );

    it('CA-4: forwards allowExplicit false while preserving other itunesOptions fields', async () => {
      const itunesOptions: ItunesSearchOptions = {
        limit: 4,
        timeoutMs: 2500,
        allowExplicit: true,
      };
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([stillDreClean]),
        findFallback: () => Promise.resolve(null),
      });

      await service.resolveBatch([{ artist: 'Dr. Dre', title: 'Still D.R.E.' }], {
        allowExplicit: false,
        itunesOptions,
      });

      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: 'Dr. Dre & Snoop Dogg',
          title: 'Still D.R.E. (Clean)',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        { limit: 4, timeoutMs: 2500, allowExplicit: false },
      );
    });

    it('CA-4: defensively discards an explicit iTunes fallback result for both previewUrl and coverUrl when allowExplicit is false', async () => {
      const cleanMissingPreview = createDeezerTrack({
        ...humbleClean,
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const cleanMissingCover = createDeezerTrack({
        ...stillDreClean,
        previewUrl: STILL_DRE_EXPLICIT_PREVIEW,
        coverUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve(query.title === 'HUMBLE.' ? [cleanMissingPreview] : [cleanMissingCover]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              explicit: true,
              previewUrl: EXPLICIT_ITUNES_PREVIEW,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
          { artist: 'Dr. Dre', title: 'Still D.R.E.' },
        ],
        { allowExplicit: false },
      );

      expect(findFallback).toHaveBeenCalledTimes(2);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: 'dre-cln',
        explicit: false,
        previewUrl: STILL_DRE_EXPLICIT_PREVIEW,
        previewSource: 'deezer',
        coverUrl: null,
      });
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 0,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-3: applies iTunes previewUrl fallback with explicit=false when allowExplicit is false', async () => {
      const cleanNoPreview = createDeezerTrack({
        ...humbleClean,
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([cleanNoPreview]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Kendrick Lamar',
              title: 'HUMBLE. (Clean)',
              explicit: false,
              previewUrl: CLEAN_ITUNES_PREVIEW,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: CLEAN_ITUNES_PREVIEW,
        previewSource: 'itunes',
        coverUrl: DEEZER_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-3: rejects iTunes previewUrl with explicit=null when allowExplicit is false and coverUrl is already present', async () => {
      const cleanNoPreview = createDeezerTrack({
        ...humbleClean,
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([cleanNoPreview]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Kendrick Lamar',
              title: 'HUMBLE. (Clean)',
              explicit: null,
              previewUrl: CLEAN_ITUNES_PREVIEW,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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

    it('CA-4: ignores previewUrl but applies missing coverUrl from an explicit=null iTunes fallback when allowExplicit is false', async () => {
      const cleanMissingBoth = createDeezerTrack({
        ...humbleClean,
        previewUrl: null,
        coverUrl: null,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([cleanMissingBoth]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Kendrick Lamar',
              title: 'HUMBLE. (Clean)',
              explicit: null,
              previewUrl: CLEAN_ITUNES_PREVIEW,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: ITUNES_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });

    it('CA-4: keeps Deezer previewUrl and applies missing coverUrl from an explicit=null iTunes fallback when allowExplicit is false', async () => {
      const cleanMissingCover = createDeezerTrack({
        ...humbleClean,
        previewUrl: HUMBLE_CLEAN_PREVIEW,
        coverUrl: null,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([cleanMissingCover]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Kendrick Lamar',
              title: 'HUMBLE. (Clean)',
              explicit: null,
              previewUrl: CLEAN_ITUNES_PREVIEW,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Kendrick Lamar', title: 'HUMBLE.' }], {
        allowExplicit: false,
      });

      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: 'humble-cln',
        explicit: false,
        previewUrl: HUMBLE_CLEAN_PREVIEW,
        previewSource: 'deezer',
        coverUrl: ITUNES_COVER_URL,
      });
      expect(result.stats).toEqual({
        proposedCount: 1,
        resolvedCount: 1,
        fallbackUsedCount: 1,
        missingPreviewCount: 0,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
    });
  });

  describe('CA-1 & CA-2: AbortSignal and deadlineAtMs budget propagation', () => {
    it('CA-1: forwards options.signal into deezerOptions and itunesOptions without mutating options', async () => {
      const controller = new AbortController();
      const deezerOptions: DeezerSearchOptions = { limit: 3, timeoutMs: 3000 };
      const itunesOptions: ItunesSearchOptions = { limit: 2, timeoutMs: 2500 };
      const options = {
        deezerOptions,
        itunesOptions,
        signal: controller.signal,
      };
      const optionsSnapshot = structuredClone({ deezerOptions, itunesOptions });

      const previewlessTrack = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, searchTracks, findFallback } = createService({
        searchTracks: () => Promise.resolve([previewlessTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Daft Punk',
              title: 'Instant Crush',
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const result = await service.resolveBatch(
        [{ artist: 'Daft Punk', title: 'Instant Crush' }],
        options,
      );

      expect(result.tracks[0]?.previewSource).toBe('itunes');
      expect(searchTracks).toHaveBeenCalledWith(
        { artist: 'Daft Punk', title: 'Instant Crush' },
        { limit: 3, timeoutMs: 3000, signal: controller.signal },
      );
      expect(findFallback).toHaveBeenCalledWith(
        {
          artist: 'Daft Punk',
          title: 'Instant Crush',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        { limit: 2, timeoutMs: 2500, signal: controller.signal },
      );
      expect(deezerOptions).toEqual(optionsSnapshot.deezerOptions);
      expect(itunesOptions).toEqual(optionsSnapshot.itunesOptions);
      expect('signal' in deezerOptions).toBe(false);
      expect('signal' in itunesOptions).toBe(false);
    });

    it('CA-1: propagates AbortError immediately without calling providers or throwing 503 when options.signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const { service, searchTracks, findFallback } = createService();

      await expect(
        service.resolveBatch(
          [
            { artist: 'Daft Punk', title: 'One More Time' },
            { artist: 'Air', title: 'La Femme d Argent' },
          ],
          { signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(searchTracks).not.toHaveBeenCalled();
      expect(findFallback).not.toHaveBeenCalled();
    });

    it('CA-1: propagates AbortError instead of CATALOG_UNAVAILABLE (503) and skips iTunes when options.signal aborts during Deezer searches', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      const batch = createNumberedBatch(4);
      const started: string[] = [];

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) => {
          started.push(query.artist);
          controller.abort();
          return Promise.reject(new DeezerClientError('TIMEOUT', 'Request aborted'));
        },
      });

      const caught = await service
        .resolveBatch(
          batch.map((item) => item.proposal),
          { concurrency: 1, signal: controller.signal },
        )
        .catch((err: unknown) => err);

      expect(caught).not.toBeInstanceOf(DomainException);
      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(started).toHaveLength(1);
      expect(findFallback).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('CA-1: stops scheduling remaining iTunes fallbacks and propagates AbortError when options.signal aborts during Phase 2', async () => {
      const controller = new AbortController();
      const batch = createNumberedBatch(3).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const itunesStarted: string[] = [];

      const { service } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (query) => {
          itunesStarted.push(query.artist);
          controller.abort();
          return Promise.resolve(null);
        },
      });

      const caught = await service
        .resolveBatch(
          batch.map((item) => item.proposal),
          { concurrency: 1, signal: controller.signal },
        )
        .catch((err: unknown) => err);

      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(itunesStarted).toHaveLength(1);
    });

    it('CA-2: degrades partially when some Deezer searches time out and iTunes returns null with an active signal', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      const validTrack = createDeezerTrack({
        deezerTrackId: '701',
        isrc: 'USFL00000701',
        artist: 'Air',
        title: 'Sexy Boy',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: (query) => {
          if (query.artist === 'Slow Artist') {
            return Promise.reject(new DeezerClientError('TIMEOUT', 'Deezer timeout'));
          }
          return Promise.resolve([validTrack]);
        },
        findFallback: () => Promise.resolve(null),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Slow Artist', title: 'Timeout Track' },
          { artist: 'Air', title: 'Sexy Boy' },
        ],
        { signal: controller.signal },
      );

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: '701',
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
      });
      expect(result.unresolved).toEqual([
        { proposal: { artist: 'Slow Artist', title: 'Timeout Track' }, reason: 'deezer_error' },
      ]);
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
    });

    it('CA-2: skips iTunes fallback and logs warning when deadlineAtMs leaves less than 1000 ms', async () => {
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const previewlessTrack = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([previewlessTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Daft Punk',
              title: 'Instant Crush',
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Daft Punk', title: 'Instant Crush' }], {
        deadlineAtMs: fixedNow + 999,
      });

      expect(findFallback).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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
    });

    it('CA-1: caps itunesOptions.timeoutMs reserving 500 ms and passes an isolated enrichment AbortSignal without mutating input options', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      vi.setSystemTime(fixedNow);

      const previewlessTrack = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const itunesOptions: ItunesSearchOptions = { limit: 3, timeoutMs: 8000 };
      const externalController = new AbortController();

      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([previewlessTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Daft Punk',
              title: 'Instant Crush',
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Daft Punk', title: 'Instant Crush' }], {
        deadlineAtMs: fixedNow + 1500,
        itunesOptions,
        signal: externalController.signal,
      });

      expect(findFallback).toHaveBeenCalledTimes(1);
      const receivedOptions = findFallback.mock.calls[0]?.[1];
      expect(receivedOptions?.signal).toBeInstanceOf(AbortSignal);
      expect(receivedOptions).toEqual({
        limit: 3,
        timeoutMs: 1000,
        signal: receivedOptions?.signal,
      });
      expect(receivedOptions?.signal).not.toBe(externalController.signal);
      expect(receivedOptions?.signal?.aborted).toBe(false);
      expect(externalController.signal.aborted).toBe(false);
      expect(itunesOptions).toEqual({ limit: 3, timeoutMs: 8000 });
      expect('signal' in itunesOptions).toBe(false);
      expect(result.tracks[0]?.previewSource).toBe('itunes');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: skips iTunes fallback and logs warning when deadlineAtMs leaves less than 1000 ms after reserving 500 ms', async () => {
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const previewlessTrack = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([previewlessTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: 'Daft Punk',
              title: 'Instant Crush',
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([{ artist: 'Daft Punk', title: 'Instant Crush' }], {
        deadlineAtMs: fixedNow + 1499,
      });

      expect(findFallback).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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

    it('CA-1: recalculates remaining enrichment budget before each iTunes search without mutating input options', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      let nowMs = fixedNow;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

      const batch = createNumberedBatch(2).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const itunesOptions: ItunesSearchOptions = { limit: 3, timeoutMs: 8000 };
      let calls = 0;

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (query) => {
          calls += 1;
          if (calls === 1) {
            nowMs += 600;
          }
          return Promise.resolve(
            createItunesFallback({
              artist: query.artist,
              title: query.title,
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          );
        },
      });

      const result = await service.resolveBatch(
        batch.map((item) => item.proposal),
        {
          concurrency: 1,
          deadlineAtMs: fixedNow + 3000,
          itunesOptions,
        },
      );

      expect(findFallback).toHaveBeenCalledTimes(2);
      const firstOptions = findFallback.mock.calls[0]?.[1];
      const secondOptions = findFallback.mock.calls[1]?.[1];
      expect(firstOptions?.signal).toBeInstanceOf(AbortSignal);
      expect(firstOptions).toEqual({
        limit: 3,
        timeoutMs: 2500,
        signal: firstOptions?.signal,
      });
      expect(secondOptions?.signal).toBeInstanceOf(AbortSignal);
      expect(secondOptions).toEqual({
        limit: 3,
        timeoutMs: 1900,
        signal: secondOptions?.signal,
      });
      expect(itunesOptions).toEqual({ limit: 3, timeoutMs: 8000 });
      expect('signal' in itunesOptions).toBe(false);
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 2,
        missingPreviewCount: 0,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-2: omits second iTunes search with concurrency 1 when the first slow fallback drops remaining budget below 1000 ms', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      let nowMs = fixedNow;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

      const batch = createNumberedBatch(2).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (query) => {
          nowMs += 1101;
          return Promise.resolve(
            createItunesFallback({
              artist: query.artist,
              title: query.title,
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          );
        },
      });

      const result = await service.resolveBatch(
        batch.map((item) => item.proposal),
        {
          concurrency: 1,
          deadlineAtMs: fixedNow + 2600,
        },
      );

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks).toHaveLength(2);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: batch[0]!.track.deezerTrackId,
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: batch[1]!.track.deezerTrackId,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: batch[1]!.track.coverUrl,
      });
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: emits Logger.warn when a subsequent iTunes search is skipped because remaining budget drops below 1000 ms', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      let nowMs = fixedNow;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const batch = createNumberedBatch(2).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (query) => {
          nowMs += 1101;
          return Promise.resolve(
            createItunesFallback({
              artist: query.artist,
              title: query.title,
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          );
        },
      });

      const result = await service.resolveBatch(
        batch.map((item) => item.proposal),
        {
          concurrency: 1,
          deadlineAtMs: fixedNow + 2600,
        },
      );

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const parsedBudgetWarn = JSON.parse(String(warnSpy.mock.calls[0]?.[0] ?? '')) as Record<
        string,
        unknown
      >;
      expect(parsedBudgetWarn).toEqual({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'BUDGET_EXHAUSTED',
      });
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-2: preserves allowExplicit=false invariant inside completeTrack by skipping iTunes for explicit tracks', async () => {
      const explicitTrack: ResolvedCatalogTrack = {
        deezerTrackId: 'humble-exp',
        isrc: 'USUM71703085',
        title: 'HUMBLE.',
        artist: 'Kendrick Lamar',
        album: 'DAMN.',
        durationSec: 177,
        popularityRank: 950000,
        explicit: true,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
        externalUrl: 'https://www.deezer.com/track/humble-exp',
      };

      const { service, findFallback } = createService({
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              artist: explicitTrack.artist,
              title: explicitTrack.title,
              explicit: false,
              previewUrl: ITUNES_PREVIEW_URL,
            }),
          ),
      });

      const completeTrack = (
        service as unknown as {
          completeTrack: (
            track: ResolvedCatalogTrack,
            options: CatalogResolveOptions,
          ) => Promise<boolean>;
        }
      ).completeTrack.bind(service);

      const enriched = await completeTrack(explicitTrack, { allowExplicit: false });

      expect(enriched).toBe(false);
      expect(findFallback).not.toHaveBeenCalled();
      expect(explicitTrack.previewUrl).toBeNull();
      expect(explicitTrack.previewSource).toBe('none');
    });

    it('CA-2: interrupts second iTunes fallback in flight when enrichment deadline expires, keeping Deezer tracks and prior iTunes enrichments', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const batch = createNumberedBatch(2).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const externalController = new AbortController();
      let secondSignal: AbortSignal | undefined;
      let calls = 0;

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (query, opts) => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve(
              createItunesFallback({
                artist: query.artist,
                title: query.title,
                previewUrl: ITUNES_PREVIEW_URL,
              }),
            );
          }
          secondSignal = opts?.signal;
          return new Promise<ItunesFallbackResult | null>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      });

      const pending = service.resolveBatch(
        batch.map((item) => item.proposal),
        {
          concurrency: 1,
          deadlineAtMs: fixedNow + 2000,
          signal: externalController.signal,
        },
      );

      await waitForCondition(() => calls === 2);
      expect(findFallback).toHaveBeenCalledTimes(2);
      expect(secondSignal).toBeDefined();
      expect(secondSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1499);
      expect(secondSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(secondSignal?.aborted).toBe(true);
      expect(externalController.signal.aborted).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      expect(result.tracks).toHaveLength(2);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: batch[0]!.track.deezerTrackId,
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
      });
      expect(result.tracks[1]).toMatchObject({
        deezerTrackId: batch[1]!.track.deezerTrackId,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: batch[1]!.track.coverUrl,
      });
      expect(result.stats).toEqual({
        proposedCount: 2,
        resolvedCount: 2,
        fallbackUsedCount: 1,
        missingPreviewCount: 1,
      });
      expect(result.attribution).toEqual({
        providers: ['deezer', 'itunes'],
        deezer: DEEZER_ATTRIBUTION,
        itunes: ITUNES_ATTRIBUTION,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: cuts off an unresponsive iTunes fallback at enrichmentDeadlineAtMs without error or iTunes attribution', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const previewlessTrack = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const externalController = new AbortController();
      let receivedSignal: AbortSignal | undefined;

      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([previewlessTrack]),
        findFallback: (_query, opts) => {
          receivedSignal = opts?.signal;
          // Simula un cliente que ignora AbortSignal para verificar la carrera local.
          return new Promise<ItunesFallbackResult | null>(() => undefined);
        },
      });

      const pending = service.resolveBatch([{ artist: 'Daft Punk', title: 'Instant Crush' }], {
        deadlineAtMs: fixedNow + 1500,
        signal: externalController.signal,
      });

      await waitForCondition(() => findFallback.mock.calls.length === 1);
      expect(receivedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1000);
      const result = await pending;

      expect(receivedSignal?.aborted).toBe(true);
      expect(externalController.signal.aborted).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      expect(result.tracks).toHaveLength(1);
      expect(result.tracks[0]).toMatchObject({
        deezerTrackId: previewlessTrack.deezerTrackId,
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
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
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-2: propagates AbortError when external options.signal aborts during Phase 2 even with an active deadlineAtMs', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_000_000;
      vi.setSystemTime(fixedNow);

      const batch = createNumberedBatch(2).map((item) => ({
        proposal: item.proposal,
        track: { ...item.track, previewUrl: null },
      }));
      const trackByKey = new Map(
        batch.map((item) => [`${item.proposal.artist}::${item.proposal.title}`, item.track]),
      );
      const externalController = new AbortController();
      let receivedSignal: AbortSignal | undefined;

      const { service, findFallback } = createService({
        catalogConcurrency: 1,
        searchTracks: (query) =>
          Promise.resolve([trackByKey.get(`${query.artist}::${query.title}`)!]),
        findFallback: (_query, opts) => {
          receivedSignal = opts?.signal;
          return new Promise<ItunesFallbackResult | null>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          });
        },
      });

      const pending = service.resolveBatch(
        batch.map((item) => item.proposal),
        {
          concurrency: 1,
          deadlineAtMs: fixedNow + 2500,
          signal: externalController.signal,
        },
      );

      await waitForCondition(() => findFallback.mock.calls.length === 1);
      externalController.abort();

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(receivedSignal?.aborted).toBe(true);
      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-2: caps deezerOptions.timeoutMs to remaining budget when deadlineAtMs is shorter than configured timeout without mutating input options', async () => {
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

      const track = createDeezerTrack({ artist: 'Daft Punk', title: 'Discovery' });
      const deezerOptions: DeezerSearchOptions = { limit: 4, timeoutMs: 8000 };

      const { service, searchTracks } = createService({
        searchTracks: () => Promise.resolve([track]),
      });

      const result = await service.resolveBatch([{ artist: 'Daft Punk', title: 'Discovery' }], {
        deadlineAtMs: fixedNow + 1500,
        deezerOptions,
      });

      expect(searchTracks).toHaveBeenCalledWith(
        { artist: 'Daft Punk', title: 'Discovery' },
        { limit: 4, timeoutMs: 1500 },
      );
      expect(deezerOptions.timeoutMs).toBe(8000);
      expect(result.tracks).toHaveLength(1);
    });

    it('CA-2: caps Deezer timeout to remaining budget using config.httpTimeoutMs and clamps elapsed deadlineAtMs to 1 ms', async () => {
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

      const track = createDeezerTrack({ artist: 'Daft Punk', title: 'Discovery' });
      const { service, searchTracks } = createService({
        searchTracks: () => Promise.resolve([track]),
      });

      await service.resolveBatch([{ artist: 'Daft Punk', title: 'Discovery' }], {
        deadlineAtMs: fixedNow + 2500,
      });
      expect(searchTracks).toHaveBeenLastCalledWith(
        { artist: 'Daft Punk', title: 'Discovery' },
        { timeoutMs: 2500 },
      );

      await service.resolveBatch([{ artist: 'Daft Punk', title: 'Discovery' }], {
        deadlineAtMs: fixedNow - 500,
      });
      expect(searchTracks).toHaveBeenLastCalledWith(
        { artist: 'Daft Punk', title: 'Discovery' },
        { timeoutMs: 1 },
      );

      await service.resolveBatch([{ artist: 'Daft Punk', title: 'Discovery' }], {
        deadlineAtMs: fixedNow + 20_000,
        deezerOptions: { limit: 3, timeoutMs: 3000 },
      });
      expect(searchTracks).toHaveBeenLastCalledWith(
        { artist: 'Daft Punk', title: 'Discovery' },
        { limit: 3, timeoutMs: 3000 },
      );
    });
  });

  describe('CA-1 & CA-2: structured logging and requestId correlation', () => {
    const ALLOWED_LOG_KEYS = new Set([
      'event',
      'requestId',
      'stage',
      'provider',
      'code',
      'status',
      'durationMs',
    ]);

    function parseWarnEntry(call: unknown[] | undefined): {
      raw: string;
      parsed: Record<string, unknown>;
    } {
      const firstArg = call?.[0];
      expect(typeof firstArg).toBe('string');
      const raw = typeof firstArg === 'string' ? firstArg : '';
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const key of Object.keys(parsed)) {
        expect(ALLOWED_LOG_KEYS.has(key)).toBe(true);
      }
      if ('durationMs' in parsed) {
        expect(typeof parsed.durationMs).toBe('number');
        expect(Number.isInteger(parsed.durationMs)).toBe(true);
        expect(parsed.durationMs as number).toBeGreaterThanOrEqual(0);
      }
      return { raw, parsed };
    }

    it('CA-1: emits allowlisted JSON with requestId and omits artist, title, and upstream messages on Deezer API_ERROR', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = createService({
        searchTracks: () =>
          Promise.reject(
            new DeezerClientError('API_ERROR', 'DEEZER_UPSTREAM_MARKER_API', { statusCode: 502 }),
          ),
      });

      await expect(
        runWithRequestContext({ requestId: 'req-catalog-deezer-115' }, () =>
          service.resolveBatch([{ artist: 'ARTIST_MARKER_115', title: 'TITLE_MARKER_115' }]),
        ),
      ).rejects.toBeInstanceOf(DomainException);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-catalog-deezer-115',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'API_ERROR',
        status: 502,
      });
      expect(parsed.durationMs).toEqual(expect.any(Number));
      expect(raw).not.toContain('ARTIST_MARKER_115');
      expect(raw).not.toContain('TITLE_MARKER_115');
      expect(raw).not.toContain('DEEZER_UPSTREAM_MARKER_API');
    });

    it('CA-1: emits allowlisted JSON with requestId on matcher errors without leaking artist, title, or thrown message', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const malformedCandidate = createDeezerTrack({
        artist: undefined as unknown as string,
        title: 'TITLE_MARKER_MATCH_115',
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([malformedCandidate]),
      });

      await runWithRequestContext({ requestId: 'req-catalog-match-115' }, () =>
        service.resolveBatch([
          { artist: 'ARTIST_MARKER_MATCH_115', title: 'TITLE_MARKER_MATCH_115' },
        ]),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-catalog-match-115',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'MATCH_ERROR',
      });
      expect(parsed.durationMs).toEqual(expect.any(Number));
      expect(raw).not.toContain('ARTIST_MARKER_MATCH_115');
      expect(raw).not.toContain('TITLE_MARKER_MATCH_115');
    });

    it('CA-1: emits allowlisted JSON with requestId for iTunes BUDGET_EXHAUSTED and FALLBACK_ERROR without leaking markers', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

      const missingPreviewTrack = createDeezerTrack({
        artist: 'ARTIST_MARKER_ITUNES_115',
        title: 'TITLE_MARKER_ITUNES_115',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      const budgetService = createService({
        searchTracks: () => Promise.resolve([missingPreviewTrack]),
      });
      await runWithRequestContext({ requestId: 'req-catalog-budget-115' }, () =>
        budgetService.service.resolveBatch(
          [{ artist: 'ARTIST_MARKER_ITUNES_115', title: 'TITLE_MARKER_ITUNES_115' }],
          { deadlineAtMs: fixedNow + 100 },
        ),
      );

      const fallbackErrorService = createService({
        searchTracks: () => Promise.resolve([missingPreviewTrack]),
        findFallback: () => Promise.reject(new Error('ITUNES_UPSTREAM_MARKER_115')),
      });
      await runWithRequestContext({ requestId: 'req-catalog-fallback-115' }, () =>
        fallbackErrorService.service.resolveBatch([
          { artist: 'ARTIST_MARKER_ITUNES_115', title: 'TITLE_MARKER_ITUNES_115' },
        ]),
      );

      expect(warnSpy).toHaveBeenCalledTimes(2);
      const budgetEntry = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(budgetEntry.parsed).toEqual({
        event: 'provider_degradation',
        requestId: 'req-catalog-budget-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'BUDGET_EXHAUSTED',
      });
      expect(budgetEntry.raw).not.toContain('ARTIST_MARKER_ITUNES_115');
      expect(budgetEntry.raw).not.toContain('TITLE_MARKER_ITUNES_115');

      const fallbackEntry = parseWarnEntry(warnSpy.mock.calls[1]);
      expect(fallbackEntry.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-catalog-fallback-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'FALLBACK_ERROR',
      });
      expect(fallbackEntry.parsed.durationMs).toEqual(expect.any(Number));
      expect(fallbackEntry.raw).not.toContain('ARTIST_MARKER_ITUNES_115');
      expect(fallbackEntry.raw).not.toContain('TITLE_MARKER_ITUNES_115');
      expect(fallbackEntry.raw).not.toContain('ITUNES_UPSTREAM_MARKER_115');
    });

    it('CA-2: omits requestId cleanly when CatalogService logs outside a request context', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = createService({
        searchTracks: () =>
          Promise.reject(new DeezerClientError('TIMEOUT', 'DEEZER_TIMEOUT_OUTSIDE_CONTEXT')),
      });

      await expect(
        service.resolveBatch([{ artist: 'Standalone Artist', title: 'Standalone Track' }]),
      ).rejects.toBeInstanceOf(DomainException);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect('requestId' in parsed).toBe(false);
      expect(parsed).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'TIMEOUT',
      });
      expect(raw).not.toContain('DEEZER_TIMEOUT_OUTSIDE_CONTEXT');
    });
  });

  describe('CA-3 & CA-4: PipelineMetricsRegistry instrumentation', () => {
    async function createInstrumentedService(options?: {
      catalogConcurrency?: number;
      searchTracks?: (
        query: DeezerSearchQuery,
        options?: DeezerSearchOptions,
      ) => Promise<DeezerTrack[]>;
      findFallback?: (
        query: ItunesFallbackQuery,
        options?: ItunesSearchOptions,
      ) => Promise<ItunesFallbackResult | null>;
    }) {
      const metrics = new PipelineMetricsRegistry();
      const searchTracks = vi.fn(options?.searchTracks ?? (() => Promise.resolve([])));
      const findFallback = vi.fn(options?.findFallback ?? (() => Promise.resolve(null)));
      const moduleRef = await Test.createTestingModule({
        providers: [
          CatalogService,
          { provide: DeezerClient, useValue: { searchTracks } },
          { provide: ItunesClient, useValue: { findFallback } },
          { provide: AppConfigService, useValue: createConfig(options?.catalogConcurrency ?? 5) },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      return {
        service: moduleRef.get(CatalogService),
        metrics,
        close: () => moduleRef.close(),
      };
    }

    it('CA-4: records successful deezer provider call with no degradations and no high-cardinality labels', async () => {
      const track = createDeezerTrack({
        deezerTrackId: 'TRACK_MARKER_118',
        isrc: 'ISRC_MARKER_118',
        artist: 'ARTIST_MARKER_118',
        title: 'TITLE_MARKER_118',
      });
      const { service, metrics, close } = await createInstrumentedService({
        searchTracks: () => Promise.resolve([track]),
      });

      try {
        await runWithRequestContext({ requestId: 'REQ_MARKER_118' }, () =>
          service.resolveBatch([{ artist: 'ARTIST_MARKER_118', title: 'TITLE_MARKER_118' }]),
        );

        const snapshot = metrics.snapshot();
        expect(snapshot.providers).toHaveLength(1);
        expect(snapshot.providers[0]).toMatchObject({
          stage: 'resolve_catalog',
          provider: 'deezer',
          outcome: 'success',
          reason: null,
          count: 1,
        });
        expect(snapshot.providers[0]!.totalDurationMs).toEqual(expect.any(Number));
        expect(snapshot.providers[0]!.minDurationMs).toEqual(expect.any(Number));
        expect(snapshot.providers[0]!.maxDurationMs).toEqual(expect.any(Number));
        expect(snapshot.providers[0]!.totalDurationMs).toBeGreaterThanOrEqual(0);
        expect(snapshot.degradations).toEqual([]);

        const serialized = JSON.stringify(snapshot);
        for (const marker of [
          'TRACK_MARKER_118',
          'ISRC_MARKER_118',
          'ARTIST_MARKER_118',
          'TITLE_MARKER_118',
          'REQ_MARKER_118',
        ]) {
          expect(serialized).not.toContain(marker);
        }
      } finally {
        await close();
      }
    });

    it('CA-4: records not_found, no_match, and invalid_proposal degradations for deezer', async () => {
      const wrongCandidate = createDeezerTrack({
        artist: 'Completely Different Band',
        title: 'Unrelated Song',
      });
      const { service, metrics, close } = await createInstrumentedService({
        searchTracks: (query) => {
          if (query.title === 'Missing Track') return Promise.resolve([]);
          return Promise.resolve([wrongCandidate]);
        },
      });

      try {
        await service.resolveBatch([
          { artist: '   ', title: 'Invalid Proposal' },
          { artist: 'Artist A', title: 'Missing Track' },
          { artist: 'Artist B', title: 'Mismatched Track' },
        ]);

        const snapshot = metrics.snapshot();
        expect(snapshot.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'degraded',
              reason: 'not_found',
              count: 1,
            }),
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'degraded',
              reason: 'no_match',
              count: 1,
            }),
          ]),
        );
        expect(snapshot.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'invalid_proposal',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'not_found',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'no_match',
              count: 1,
            },
          ]),
        );
      } finally {
        await close();
      }
    });

    it.each([
      { deezerReason: 'RATE_LIMITED' as const, metricReason: 'rate_limited' as const },
      { deezerReason: 'TIMEOUT' as const, metricReason: 'timeout' as const },
      { deezerReason: 'HTTP_ERROR' as const, metricReason: 'http_error' as const },
      { deezerReason: 'API_ERROR' as const, metricReason: 'http_error' as const },
      { deezerReason: 'NETWORK_ERROR' as const, metricReason: 'network_error' as const },
      { deezerReason: 'INVALID_RESPONSE' as const, metricReason: 'invalid_output' as const },
    ])(
      'CA-4: maps DeezerClientError($deezerReason) to error provider call and $metricReason degradation',
      async ({ deezerReason, metricReason }) => {
        vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const { service, metrics, close } = await createInstrumentedService({
          searchTracks: () =>
            Promise.reject(new DeezerClientError(deezerReason, 'DEEZER_SECRET_ERR_118')),
        });

        try {
          await expect(
            service.resolveBatch([{ artist: 'ARTIST_ERR_118', title: 'TITLE_ERR_118' }]),
          ).rejects.toBeInstanceOf(DomainException);

          const snapshot = metrics.snapshot();
          expect(snapshot.providers).toEqual([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'error',
              reason: metricReason,
              count: 1,
            }),
          ]);
          expect(snapshot.degradations).toEqual([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: metricReason,
              count: 1,
            },
          ]);
          const serialized = JSON.stringify(snapshot);
          expect(serialized).not.toContain('DEEZER_SECRET_ERR_118');
          expect(serialized).not.toContain('ARTIST_ERR_118');
          expect(serialized).not.toContain('TITLE_ERR_118');
        } finally {
          await close();
        }
      },
    );

    it('CA-4: records budget_exhausted and explicit_filtered degradations for itunes enrichment', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fixedNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

      const missingPreview = createDeezerTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
        explicit: false,
      });

      const budgetSetup = await createInstrumentedService({
        searchTracks: () => Promise.resolve([missingPreview]),
      });
      const explicitSetup = await createInstrumentedService({
        searchTracks: () => Promise.resolve([missingPreview]),
        findFallback: () => Promise.resolve(createItunesFallback({ explicit: true })),
      });

      try {
        await budgetSetup.service.resolveBatch([{ artist: 'Daft Punk', title: 'Instant Crush' }], {
          deadlineAtMs: fixedNow + 100,
        });
        expect(budgetSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'budget_exhausted',
            count: 1,
          },
        ]);

        await explicitSetup.service.resolveBatch(
          [{ artist: 'Daft Punk', title: 'Instant Crush' }],
          { allowExplicit: false },
        );
        expect(explicitSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'explicit_filtered',
            count: 1,
          },
        ]);
      } finally {
        await budgetSetup.close();
        await explicitSetup.close();
      }
    });
  });

  describe('CA-5: Deezer shared cooldown integration across batches', () => {
    const ALLOWED_LOG_KEYS = new Set([
      'event',
      'requestId',
      'stage',
      'provider',
      'code',
      'status',
      'durationMs',
    ]);

    function toRawDeezerTrack(track: DeezerTrack): Record<string, unknown> {
      return {
        id: Number(track.deezerTrackId),
        isrc: track.isrc,
        title: track.title,
        artist: { name: track.artist },
        album: {
          title: track.album,
          cover_xl: track.coverUrl,
        },
        duration: track.durationSec,
        rank: track.rank,
        explicit_lyrics: track.explicit,
        preview: track.previewUrl ?? '',
        link: track.externalUrl,
      };
    }

    function createJsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
      const responseHeaders = new Headers(headers);
      if (!responseHeaders.has('Content-Type')) {
        responseHeaders.set('Content-Type', 'application/json');
      }
      return new Response(JSON.stringify(body), { status, headers: responseHeaders });
    }

    function parseWarnLogs(warnSpy: { mock: { calls: unknown[][] } }): Array<{
      raw: string;
      parsed: Record<string, unknown>;
    }> {
      return warnSpy.mock.calls.map((call) => {
        const firstArg = call[0];
        expect(typeof firstArg).toBe('string');
        const raw = typeof firstArg === 'string' ? firstArg : '';
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const key of Object.keys(parsed)) {
          expect(ALLOWED_LOG_KEYS.has(key)).toBe(true);
        }
        return { raw, parsed };
      });
    }

    async function createCooldownSetup(options: {
      fetchFn: FetchLike;
      catalogConcurrency?: number;
      initialNow?: number;
      rateLimitOptions?: DeezerRateLimitOptions;
    }) {
      let now = options.initialNow ?? Date.UTC(2026, 11, 26, 16, 0, 0);
      const metrics = new PipelineMetricsRegistry();
      const fetchFn = vi.fn(options.fetchFn);
      const findFallback = vi.fn(() => Promise.resolve(null));
      const providers: Provider[] = [
        CatalogService,
        DeezerClient,
        { provide: ItunesClient, useValue: { findFallback } },
        { provide: AppConfigService, useValue: createConfig(options.catalogConcurrency ?? 1) },
        { provide: DEEZER_FETCH_TOKEN, useValue: fetchFn },
        { provide: DEEZER_NOW_TOKEN, useValue: () => now },
        { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
      ];
      if (options.rateLimitOptions !== undefined) {
        providers.push({
          provide: DEEZER_RATE_LIMIT_OPTIONS_TOKEN,
          useValue: options.rateLimitOptions,
        });
      }
      const moduleRef = await Test.createTestingModule({ providers }).compile();
      return {
        service: moduleRef.get(CatalogService),
        deezerClient: moduleRef.get(DeezerClient),
        metrics,
        fetchFn,
        advanceBy: (ms: number) => {
          now += ms;
        },
        close: () => moduleRef.close(),
      };
    }

    it('CA-5: halts remaining searches on HTTP 429 after initial successes, preserves resolved tracks, logs COOLDOWN_ACTIVE without provider latency distortion, rejects a consecutive batch in cooldown with 503 CATALOG_UNAVAILABLE, and resumes after expiry', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const batch1 = createNumberedBatch(5);
      const batch2 = createNumberedBatch(2).map((item, idx) => ({
        proposal: {
          artist: `Batch2 Artist ${idx + 1}`,
          title: `Batch2 Track ${idx + 1}`,
        },
        track: createDeezerTrack({
          deezerTrackId: String(200001 + idx),
          isrc: `USFL2602000${idx + 1}`,
          artist: `Batch2 Artist ${idx + 1}`,
          title: `Batch2 Track ${idx + 1}`,
        }),
      }));
      const batch3 = [
        {
          proposal: { artist: 'Resume Artist 1', title: 'Resume Track 1' },
          track: createDeezerTrack({
            deezerTrackId: '300001',
            isrc: 'USFL26030001',
            artist: 'Resume Artist 1',
            title: 'Resume Track 1',
          }),
        },
        {
          proposal: { artist: 'Resume Artist 2', title: 'Resume Track 2' },
          track: createDeezerTrack({
            deezerTrackId: '300002',
            isrc: 'USFL26030002',
            artist: 'Resume Artist 2',
            title: 'Resume Track 2',
          }),
        },
      ];
      const tracksByQuery = new Map(
        [...batch1, ...batch2, ...batch3].map((item) => [
          `${item.proposal.artist} ${item.proposal.title}`,
          item.track,
        ]),
      );

      let fetchCallCount = 0;
      const { service, deezerClient, metrics, fetchFn, advanceBy, close } =
        await createCooldownSetup({
          catalogConcurrency: 1,
          rateLimitOptions: {
            defaultCooldownMs: 5_000,
            minCooldownMs: 1_000,
            maxCooldownMs: 60_000,
          },
          fetchFn: (input) => {
            fetchCallCount += 1;
            const query = new URL(String(input)).searchParams.get('q') ?? '';
            if (fetchCallCount === 3) {
              return Promise.resolve(
                new Response('Too Many Requests', {
                  status: 429,
                  headers: { 'Retry-After': '5' },
                }),
              );
            }
            const track = tracksByQuery.get(query);
            return Promise.resolve(
              createJsonResponse({ data: track ? [toRawDeezerTrack(track)] : [] }),
            );
          },
        });

      try {
        const result1 = await runWithRequestContext({ requestId: 'req-cooldown-b1' }, () =>
          service.resolveBatch(batch1.map((item) => item.proposal)),
        );

        expect(fetchFn).toHaveBeenCalledTimes(3);
        expect(deezerClient.isCooldownActive()).toBe(true);
        expect(result1.tracks.map((track) => track.deezerTrackId)).toEqual([
          batch1[0]!.track.deezerTrackId,
          batch1[1]!.track.deezerTrackId,
        ]);
        expect(result1.unresolved).toEqual([
          { proposal: batch1[2]!.proposal, reason: 'deezer_error' },
          { proposal: batch1[3]!.proposal, reason: 'deezer_error' },
          { proposal: batch1[4]!.proposal, reason: 'deezer_error' },
        ]);
        expect(result1.stats).toEqual({
          proposedCount: 5,
          resolvedCount: 2,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        });

        const snapshotAfterB1 = metrics.snapshot();
        expect(snapshotAfterB1.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'success',
              reason: null,
              count: 2,
            }),
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'error',
              reason: 'rate_limited',
              count: 1,
            }),
          ]),
        );
        expect(snapshotAfterB1.providers).toHaveLength(2);
        expect(snapshotAfterB1.providers.some((p) => p.reason === 'cooldown_active')).toBe(false);
        expect(snapshotAfterB1.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'rate_limited',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'cooldown_active',
              count: 2,
            },
          ]),
        );

        const logsAfterB1 = parseWarnLogs(warnSpy);
        expect(logsAfterB1).toHaveLength(3);
        expect(logsAfterB1[0]!.parsed).toMatchObject({
          event: 'provider_degradation',
          requestId: 'req-cooldown-b1',
          stage: 'resolve_catalog',
          provider: 'deezer',
          code: 'RATE_LIMITED',
          status: 429,
        });
        for (const entry of logsAfterB1.slice(1)) {
          expect(entry.parsed).toEqual({
            event: 'provider_degradation',
            requestId: 'req-cooldown-b1',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'COOLDOWN_ACTIVE',
          });
          expect('durationMs' in entry.parsed).toBe(false);
          expect('status' in entry.parsed).toBe(false);
          expect(entry.raw).not.toContain('Artist 04');
          expect(entry.raw).not.toContain('Track 04');
        }

        // Sigue en pausa 1 ms antes de vencer el cooldown de 5 s.
        advanceBy(4_999);
        expect(deezerClient.isCooldownActive()).toBe(true);

        let batch2Error: unknown;
        try {
          await runWithRequestContext({ requestId: 'req-cooldown-b2' }, () =>
            service.resolveBatch(batch2.map((item) => item.proposal)),
          );
        } catch (error) {
          batch2Error = error;
        }

        expect(batch2Error).toBeInstanceOf(DomainException);
        expect(batch2Error).toMatchObject({
          code: 'CATALOG_UNAVAILABLE',
          status: HttpStatus.SERVICE_UNAVAILABLE,
          details: { attemptedCount: 2, failedCount: 2 },
        });
        expect(fetchFn).toHaveBeenCalledTimes(3);

        const snapshotAfterB2 = metrics.snapshot();
        expect(snapshotAfterB2.providers).toHaveLength(2);
        expect(snapshotAfterB2.providers.some((p) => p.reason === 'cooldown_active')).toBe(false);
        expect(snapshotAfterB2.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'cooldown_active',
              count: 4,
            },
          ]),
        );

        const logsAfterB2 = parseWarnLogs(warnSpy);
        expect(logsAfterB2).toHaveLength(5);
        for (const entry of logsAfterB2.slice(3)) {
          expect(entry.parsed).toEqual({
            event: 'provider_degradation',
            requestId: 'req-cooldown-b2',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'COOLDOWN_ACTIVE',
          });
          expect('durationMs' in entry.parsed).toBe(false);
        }

        // Al vencer exactamente el cooldown, un nuevo lote reanuda búsquedas normalmente.
        advanceBy(1);
        expect(deezerClient.isCooldownActive()).toBe(false);

        const result3 = await service.resolveBatch(batch3.map((item) => item.proposal));
        expect(fetchFn).toHaveBeenCalledTimes(5);
        expect(result3.tracks.map((track) => track.deezerTrackId)).toEqual(['300001', '300002']);
        expect(result3.unresolved).toEqual([]);
        expect(metrics.snapshot().providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'success',
              reason: null,
              count: 4,
            }),
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'error',
              reason: 'rate_limited',
              count: 1,
            }),
          ]),
        );
        expect(metrics.snapshot().providers.some((p) => p.reason === 'cooldown_active')).toBe(
          false,
        );
      } finally {
        await close();
      }
    });

    it('CA-5: activates shared cooldown on Deezer quota error code 4, skips remaining and consecutive searches, preserves initial successes, and resumes after expiry', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const batch1 = createNumberedBatch(4);
      const batch2 = [
        {
          proposal: { artist: 'Blocked Artist', title: 'Blocked Track' },
        },
      ];
      const resumedTrack = createDeezerTrack({
        deezerTrackId: '400001',
        isrc: 'USFL26040001',
        artist: 'After Quota Artist',
        title: 'After Quota Track',
      });

      let fetchCallCount = 0;
      const { service, deezerClient, metrics, fetchFn, advanceBy, close } =
        await createCooldownSetup({
          catalogConcurrency: 1,
          rateLimitOptions: {
            defaultCooldownMs: 5_000,
            minCooldownMs: 1_000,
            maxCooldownMs: 60_000,
          },
          fetchFn: (input) => {
            fetchCallCount += 1;
            const query = new URL(String(input)).searchParams.get('q') ?? '';
            if (fetchCallCount === 1) {
              return Promise.resolve(
                createJsonResponse({ data: [toRawDeezerTrack(batch1[0]!.track)] }),
              );
            }
            if (fetchCallCount === 2) {
              return Promise.resolve(
                createJsonResponse({
                  error: {
                    code: DEEZER_QUOTA_ERROR_CODE,
                    message: 'QUOTA_LIMIT_UPSTREAM_MARKER',
                    type: 'Exception',
                  },
                }),
              );
            }
            expect(query).toBe('After Quota Artist After Quota Track');
            return Promise.resolve(createJsonResponse({ data: [toRawDeezerTrack(resumedTrack)] }));
          },
        });

      try {
        const result1 = await runWithRequestContext({ requestId: 'req-quota-b1' }, () =>
          service.resolveBatch(batch1.map((item) => item.proposal)),
        );

        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(deezerClient.isCooldownActive()).toBe(true);
        expect(result1.tracks.map((track) => track.deezerTrackId)).toEqual([
          batch1[0]!.track.deezerTrackId,
        ]);
        expect(result1.unresolved).toEqual([
          { proposal: batch1[1]!.proposal, reason: 'deezer_error' },
          { proposal: batch1[2]!.proposal, reason: 'deezer_error' },
          { proposal: batch1[3]!.proposal, reason: 'deezer_error' },
        ]);

        const snapshotAfterB1 = metrics.snapshot();
        expect(snapshotAfterB1.providers).toHaveLength(2);
        expect(snapshotAfterB1.providers.some((p) => p.reason === 'cooldown_active')).toBe(false);
        expect(snapshotAfterB1.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'rate_limited',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'cooldown_active',
              count: 2,
            },
          ]),
        );

        const logs = parseWarnLogs(warnSpy);
        expect(logs).toHaveLength(3);
        expect(logs[0]!.parsed).toMatchObject({
          event: 'provider_degradation',
          requestId: 'req-quota-b1',
          stage: 'resolve_catalog',
          provider: 'deezer',
          code: 'RATE_LIMITED',
        });
        expect(logs[0]!.raw).not.toContain('QUOTA_LIMIT_UPSTREAM_MARKER');
        for (const entry of logs.slice(1)) {
          expect(entry.parsed).toEqual({
            event: 'provider_degradation',
            requestId: 'req-quota-b1',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'COOLDOWN_ACTIVE',
          });
          expect('durationMs' in entry.parsed).toBe(false);
        }

        await expect(
          service.resolveBatch(batch2.map((item) => item.proposal)),
        ).rejects.toMatchObject({
          code: 'CATALOG_UNAVAILABLE',
          status: HttpStatus.SERVICE_UNAVAILABLE,
          details: { attemptedCount: 1, failedCount: 1 },
        });
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(metrics.snapshot().degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'cooldown_active',
              count: 3,
            },
          ]),
        );

        advanceBy(5_000);
        const result3 = await service.resolveBatch([
          { artist: resumedTrack.artist, title: resumedTrack.title },
        ]);
        expect(fetchFn).toHaveBeenCalledTimes(3);
        expect(result3.tracks.map((track) => track.deezerTrackId)).toEqual(['400001']);
      } finally {
        await close();
      }
    });

    it('CA-5: stops queued searches across two concurrent batches when HTTP 429 triggers cooldown, preserving batch 1 successes and failing batch 2 with 503 CATALOG_UNAVAILABLE', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const batch1 = createNumberedBatch(4);
      const batch2 = [
        { artist: 'Concurrent B2 Artist 1', title: 'Concurrent B2 Track 1' },
        { artist: 'Concurrent B2 Artist 2', title: 'Concurrent B2 Track 2' },
      ];
      const resumedTrack = createDeezerTrack({
        deezerTrackId: '500001',
        isrc: 'USFL26050001',
        artist: 'Concurrent Resumed Artist',
        title: 'Concurrent Resumed Track',
      });

      const trackByQuery = new Map(
        batch1.map((item) => [`${item.proposal.artist} ${item.proposal.title}`, item.track]),
      );
      const secondCallDeferred = createDeferred<Response>();
      const thirdCallDeferred = createDeferred<Response>();
      let fetchCallCount = 0;

      const { service, metrics, fetchFn, advanceBy, close } = await createCooldownSetup({
        catalogConcurrency: 2,
        rateLimitOptions: {
          defaultCooldownMs: 4_000,
          minCooldownMs: 1_000,
          maxCooldownMs: 60_000,
        },
        fetchFn: (input) => {
          fetchCallCount += 1;
          const query = new URL(String(input)).searchParams.get('q') ?? '';
          if (fetchCallCount === 1) {
            return Promise.resolve(
              createJsonResponse({ data: [toRawDeezerTrack(trackByQuery.get(query)!)] }),
            );
          }
          if (fetchCallCount === 2) {
            return secondCallDeferred.promise;
          }
          if (fetchCallCount === 3) {
            return thirdCallDeferred.promise;
          }
          return Promise.resolve(createJsonResponse({ data: [toRawDeezerTrack(resumedTrack)] }));
        },
      });

      try {
        const batch1Promise = runWithRequestContext({ requestId: 'req-concurrent-b1' }, () =>
          service.resolveBatch(batch1.map((item) => item.proposal)),
        );
        // Espera a que p1 termine y p2 + p3 ocupen ambos permisos del semáforo de Deezer.
        await waitForCondition(() => fetchFn.mock.calls.length === 3);

        const batch2Promise = runWithRequestContext({ requestId: 'req-concurrent-b2' }, () =>
          service.resolveBatch(batch2),
        );
        // Captura el rechazo de batch2 antes de drenar el semáforo para evitar unhandled rejection.
        const batch2Settled = batch2Promise.then(
          (value) => ({ status: 'fulfilled' as const, value }),
          (reason: unknown) => ({ status: 'rejected' as const, reason }),
        );
        await flushMicrotasks();

        // Dispara HTTP 429 en p2 mientras batch2 espera en la cola del semáforo y p4 espera turno en batch1.
        secondCallDeferred.resolve(
          new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '4' },
          }),
        );
        await flushMicrotasks(12);

        thirdCallDeferred.resolve(
          createJsonResponse({ data: [toRawDeezerTrack(batch1[2]!.track)] }),
        );

        const [result1, outcome2] = await Promise.all([batch1Promise, batch2Settled]);

        expect(fetchFn).toHaveBeenCalledTimes(3);
        expect(result1.tracks.map((track) => track.deezerTrackId)).toEqual([
          batch1[0]!.track.deezerTrackId,
          batch1[2]!.track.deezerTrackId,
        ]);
        expect(result1.unresolved).toEqual([
          { proposal: batch1[1]!.proposal, reason: 'deezer_error' },
          { proposal: batch1[3]!.proposal, reason: 'deezer_error' },
        ]);

        expect(outcome2.status).toBe('rejected');
        if (outcome2.status === 'rejected') {
          expect(outcome2.reason).toBeInstanceOf(DomainException);
          expect(outcome2.reason).toMatchObject({
            code: 'CATALOG_UNAVAILABLE',
            status: HttpStatus.SERVICE_UNAVAILABLE,
            details: { attemptedCount: 2, failedCount: 2 },
          });
        }

        const snapshot = metrics.snapshot();
        expect(snapshot.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'success',
              reason: null,
              count: 2,
            }),
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'error',
              reason: 'rate_limited',
              count: 1,
            }),
          ]),
        );
        expect(snapshot.providers).toHaveLength(2);
        expect(snapshot.providers.some((p) => p.reason === 'cooldown_active')).toBe(false);
        expect(snapshot.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'rate_limited',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'cooldown_active',
              count: 3,
            },
          ]),
        );

        const logs = parseWarnLogs(warnSpy);
        const cooldownLogs = logs.filter((entry) => entry.parsed.code === 'COOLDOWN_ACTIVE');
        expect(cooldownLogs).toHaveLength(3);
        for (const entry of cooldownLogs) {
          expect('durationMs' in entry.parsed).toBe(false);
        }

        advanceBy(4_000);
        const result3 = await service.resolveBatch([
          { artist: resumedTrack.artist, title: resumedTrack.title },
        ]);
        expect(fetchFn).toHaveBeenCalledTimes(4);
        expect(result3.tracks.map((track) => track.deezerTrackId)).toEqual(['500001']);
      } finally {
        await close();
      }
    });
  });

  describe('CA-1: invalid Deezer payloads vs empty search results', () => {
    const ALLOWED_INVALID_LOG_KEYS = new Set([
      'event',
      'requestId',
      'stage',
      'provider',
      'code',
      'status',
      'durationMs',
      'count',
    ]);

    function createJsonResponse(body: unknown, status = 200): Response {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    function toRawTrack(track: DeezerTrack): Record<string, unknown> {
      return {
        id: Number(track.deezerTrackId),
        isrc: track.isrc,
        title: track.title,
        artist: { name: track.artist },
        album: {
          title: track.album,
          cover_xl: track.coverUrl,
        },
        duration: track.durationSec,
        rank: track.rank,
        explicit_lyrics: track.explicit,
        preview: track.previewUrl ?? '',
        link: track.externalUrl,
      };
    }

    async function createIntegratedSetup(fetchFn: FetchLike) {
      const metrics = new PipelineMetricsRegistry();
      const mockFetch = vi.fn(fetchFn);
      const findFallback = vi.fn(() => Promise.resolve(null));
      const moduleRef = await Test.createTestingModule({
        providers: [
          CatalogService,
          DeezerClient,
          { provide: ItunesClient, useValue: { findFallback } },
          { provide: AppConfigService, useValue: createConfig(2) },
          { provide: DEEZER_FETCH_TOKEN, useValue: mockFetch },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      return {
        service: moduleRef.get(CatalogService),
        metrics,
        fetchFn: mockFetch,
        findFallback,
        close: () => moduleRef.close(),
      };
    }

    it('CA-1: classifies data: [] as not_found without recording invalid_output or throwing CATALOG_UNAVAILABLE', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service, metrics, findFallback, close } = await createIntegratedSetup(() =>
        Promise.resolve(createJsonResponse({ data: [] })),
      );

      try {
        const result = await service.resolveBatch([{ artist: 'Unknown Artist', title: 'Ghost' }]);

        expect(result.tracks).toEqual([]);
        expect(result.unresolved).toEqual([
          { proposal: { artist: 'Unknown Artist', title: 'Ghost' }, reason: 'not_found' },
        ]);
        expect(findFallback).not.toHaveBeenCalled();
        expect(metrics.snapshot().degradations.some((d) => d.reason === 'invalid_output')).toBe(
          false,
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    });

    it('CA-1: classifies non-empty all-invalid Deezer data as deezer_error and records invalid_output without failing valid proposals', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const validTrack = createDeezerTrack({
        deezerTrackId: '700001',
        isrc: 'USFL26070001',
        artist: 'Valid Artist',
        title: 'Valid Song',
      });
      const { service, metrics, close } = await createIntegratedSetup((input) => {
        const query = new URL(String(input)).searchParams.get('q') ?? '';
        if (query.includes('Corrupt Artist')) {
          return Promise.resolve(
            createJsonResponse({
              data: [{ broken: 'RAW_CORRUPT_PAYLOAD_SENTINEL' }, null, 'oops'],
            }),
          );
        }
        if (query.includes('Empty Artist')) {
          return Promise.resolve(createJsonResponse({ data: [] }));
        }
        return Promise.resolve(createJsonResponse({ data: [toRawTrack(validTrack)] }));
      });

      try {
        const result = await runWithRequestContext({ requestId: 'req-ca1-partial' }, () =>
          service.resolveBatch([
            { artist: 'Corrupt Artist', title: 'Corrupt Song' },
            { artist: 'Empty Artist', title: 'Empty Song' },
            { artist: 'Valid Artist', title: 'Valid Song' },
          ]),
        );

        expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['700001']);
        expect(result.unresolved).toEqual([
          { proposal: { artist: 'Corrupt Artist', title: 'Corrupt Song' }, reason: 'deezer_error' },
          { proposal: { artist: 'Empty Artist', title: 'Empty Song' }, reason: 'not_found' },
        ]);
        expect(metrics.snapshot().degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'invalid_output',
              count: 1,
            },
          ]),
        );
        for (const call of warnSpy.mock.calls) {
          const raw = typeof call[0] === 'string' ? call[0] : '';
          expect(raw).not.toContain('RAW_CORRUPT_PAYLOAD_SENTINEL');
        }
      } finally {
        await close();
      }
    });

    it('CA-1: preserves valid tracks and counts exact discarded items on mixed Deezer payloads', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const validTrack = createDeezerTrack({
        deezerTrackId: '700002',
        isrc: 'USFL26070002',
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
      });
      const { service, metrics, close } = await createIntegratedSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [
              null,
              toRawTrack(validTrack),
              { id: 0, title: 'RAW_MIXED_INVALID_SENTINEL' },
              123,
            ],
          }),
        ),
      );

      try {
        const result = await runWithRequestContext({ requestId: 'req-ca1-mixed' }, () =>
          service.resolveBatch([
            { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
          ]),
        );

        expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['700002']);
        expect(result.unresolved).toEqual([]);
        expect(metrics.snapshot().degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'deezer',
              reason: 'invalid_output',
              count: 3,
            },
          ]),
        );

        const parsedLogs = warnSpy.mock.calls.map((call) => {
          const raw = typeof call[0] === 'string' ? call[0] : '';
          expect(raw).not.toContain('RAW_MIXED_INVALID_SENTINEL');
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          for (const key of Object.keys(parsed)) {
            expect(ALLOWED_INVALID_LOG_KEYS.has(key)).toBe(true);
          }
          return parsed;
        });
        expect(parsedLogs).toContainEqual({
          event: 'provider_degradation',
          requestId: 'req-ca1-mixed',
          stage: 'resolve_catalog',
          provider: 'deezer',
          code: 'INVALID_RESPONSE_ITEMS',
          count: 3,
        });
      } finally {
        await close();
      }
    });

    it('CA-1: throws DomainException CATALOG_UNAVAILABLE (503) when all valid proposals receive non-empty all-invalid Deezer payloads', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service, metrics, findFallback, close } = await createIntegratedSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [{ bad: 'RAW_ALL_INVALID_SENTINEL' }, null],
          }),
        ),
      );

      try {
        let caught: unknown;
        try {
          await service.resolveBatch([
            { artist: 'Artist One', title: 'Track One' },
            { artist: 'Artist Two', title: 'Track Two' },
          ]);
        } catch (error) {
          caught = error;
        }

        expect(findFallback).not.toHaveBeenCalled();
        expect(caught).toBeInstanceOf(DomainException);
        const domainError = caught as DomainException;
        expect(domainError.code).toBe('CATALOG_UNAVAILABLE');
        expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
        expect(domainError.details).toEqual({
          attemptedCount: 2,
          failedCount: 2,
        });
        expect(metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'invalid_output',
            count: 2,
          },
        ]);
        for (const call of warnSpy.mock.calls) {
          const raw = typeof call[0] === 'string' ? call[0] : '';
          expect(raw).not.toContain('RAW_ALL_INVALID_SENTINEL');
        }
      } finally {
        await close();
      }
    });
  });

  describe('CA-3: zero-duration catalog track rejection', () => {
    function createJsonResponse(body: unknown, status = 200): Response {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    function toRawTrack(track: DeezerTrack): Record<string, unknown> {
      return {
        id: Number(track.deezerTrackId),
        isrc: track.isrc,
        title: track.title,
        artist: { name: track.artist },
        album: {
          title: track.album,
          cover_xl: track.coverUrl,
        },
        duration: track.durationSec,
        rank: track.rank,
        explicit_lyrics: track.explicit,
        preview: track.previewUrl ?? '',
        link: track.externalUrl,
      };
    }

    async function createZeroDurationSetup(fetchFn: FetchLike) {
      const metrics = new PipelineMetricsRegistry();
      const mockFetch = vi.fn(fetchFn);
      const findFallback = vi.fn(() => Promise.resolve(null));
      const moduleRef = await Test.createTestingModule({
        providers: [
          CatalogService,
          DeezerClient,
          { provide: ItunesClient, useValue: { findFallback } },
          { provide: AppConfigService, useValue: createConfig(2) },
          { provide: DEEZER_FETCH_TOKEN, useValue: mockFetch },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      return {
        service: moduleRef.get(CatalogService),
        metrics,
        findFallback,
        close: () => moduleRef.close(),
      };
    }

    it('CA-3: declares unknown_duration in UNRESOLVED_CATALOG_REASONS and DEGRADATION_REASONS', () => {
      expect(UNRESOLVED_CATALOG_REASONS).toContain('unknown_duration');
      expect(DEGRADATION_REASONS).toContain('unknown_duration');
    });

    it('CA-3: ignores zero-duration Deezer candidates when a positive-duration candidate matches the proposal', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const zeroDurationHigherRank = createDeezerTrack({
        deezerTrackId: '810001',
        isrc: 'USFL26081001',
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
        durationSec: 0,
        rank: 999999,
      });
      const validDurationLowerRank = createDeezerTrack({
        deezerTrackId: '810002',
        isrc: 'USFL26081002',
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
        durationSec: 224,
        rank: 500000,
      });
      const { service, metrics, findFallback, close } = await createZeroDurationSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [toRawTrack(zeroDurationHigherRank), toRawTrack(validDurationLowerRank)],
          }),
        ),
      );

      try {
        const result = await service.resolveBatch([
          { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
        ]);

        expect(result.tracks).toHaveLength(1);
        expect(result.tracks[0]?.deezerTrackId).toBe('810002');
        expect(result.tracks[0]?.durationSec).toBe(224);
        expect(result.unresolved).toEqual([]);
        expect(findFallback).not.toHaveBeenCalled();
        expect(metrics.snapshot().degradations.some((d) => d.reason === 'unknown_duration')).toBe(
          false,
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    });

    it('CA-3: marks proposal as unknown_duration and records metric and structured log when only zero-duration candidates match', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const zeroDurationTrack = createDeezerTrack({
        deezerTrackId: '810003',
        isrc: 'USFL26081003',
        artist: 'Ghost Artist',
        title: 'Zero Length Track',
        durationSec: 0,
        previewUrl: null,
      });
      const { service, metrics, findFallback, close } = await createZeroDurationSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [toRawTrack(zeroDurationTrack)],
          }),
        ),
      );

      try {
        const proposal: CatalogTrackProposal = {
          artist: 'Ghost Artist',
          title: 'Zero Length Track',
        };
        const result = await runWithRequestContext({ requestId: 'req-ca3-zero' }, () =>
          service.resolveBatch([proposal]),
        );

        expect(result.tracks).toEqual([]);
        expect(result.unresolved).toEqual([{ proposal, reason: 'unknown_duration' }]);
        expect(findFallback).not.toHaveBeenCalled();

        const snapshot = metrics.snapshot();
        expect(snapshot.degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'unknown_duration',
            count: 1,
          },
        ]);
        expect(snapshot.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'deezer',
              outcome: 'degraded',
              reason: 'unknown_duration',
              count: 1,
            }),
          ]),
        );

        const parsedLogs = warnSpy.mock.calls.map(
          (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
        );
        expect(parsedLogs).toContainEqual(
          expect.objectContaining({
            event: 'provider_degradation',
            requestId: 'req-ca3-zero',
            stage: 'resolve_catalog',
            provider: 'deezer',
            code: 'UNKNOWN_DURATION',
          }),
        );
      } finally {
        await close();
      }
    });

    it('CA-3: marks proposal as unknown_duration when positive-duration candidates do not match but a zero-duration candidate does', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unrelatedPositive = createDeezerTrack({
        deezerTrackId: '810004',
        isrc: 'USFL26081004',
        artist: 'Completely Different Band',
        title: 'Unrelated Song',
        durationSec: 215,
      });
      const matchingZero = createDeezerTrack({
        deezerTrackId: '810005',
        isrc: 'USFL26081005',
        artist: 'Daft Punk',
        title: 'Zero Version',
        durationSec: 0,
      });
      const { service, metrics, findFallback, close } = await createZeroDurationSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [toRawTrack(unrelatedPositive), toRawTrack(matchingZero)],
          }),
        ),
      );

      try {
        const proposal: CatalogTrackProposal = {
          artist: 'Daft Punk',
          title: 'Zero Version',
        };
        const result = await service.resolveBatch([proposal]);

        expect(result.tracks).toEqual([]);
        expect(result.unresolved).toEqual([{ proposal, reason: 'unknown_duration' }]);
        expect(findFallback).not.toHaveBeenCalled();
        expect(metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'unknown_duration',
            count: 1,
          },
        ]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        await close();
      }
    });

    it('CA-3: keeps non-matching zero-duration candidates as no_match without recording unknown_duration', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unrelatedZero = createDeezerTrack({
        deezerTrackId: '810006',
        isrc: 'USFL26081006',
        artist: 'Other Artist',
        title: 'Other Title',
        durationSec: 0,
      });
      const { service, metrics, close } = await createZeroDurationSetup(() =>
        Promise.resolve(
          createJsonResponse({
            data: [toRawTrack(unrelatedZero)],
          }),
        ),
      );

      try {
        const proposal: CatalogTrackProposal = {
          artist: 'Daft Punk',
          title: 'Instant Crush',
        };
        const result = await service.resolveBatch([proposal]);

        expect(result.tracks).toEqual([]);
        expect(result.unresolved).toEqual([{ proposal, reason: 'no_match' }]);
        expect(metrics.snapshot().degradations.some((d) => d.reason === 'unknown_duration')).toBe(
          false,
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await close();
      }
    });

    it('CA-3: resolves valid proposals and records unknown_duration only for zero-duration proposals in a mixed batch', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const validTrack = createDeezerTrack({
        deezerTrackId: '810007',
        isrc: 'USFL26081007',
        artist: 'Valid Artist',
        title: 'Valid Song',
        durationSec: 198,
      });
      const zeroTrack = createDeezerTrack({
        deezerTrackId: '810008',
        isrc: 'USFL26081008',
        artist: 'Zero Artist',
        title: 'Zero Song',
        durationSec: 0,
      });
      const { service, metrics, close } = await createZeroDurationSetup((input) => {
        const query = new URL(String(input)).searchParams.get('q') ?? '';
        if (query.includes('Zero Artist')) {
          return Promise.resolve(createJsonResponse({ data: [toRawTrack(zeroTrack)] }));
        }
        return Promise.resolve(createJsonResponse({ data: [toRawTrack(validTrack)] }));
      });

      try {
        const result = await service.resolveBatch([
          { artist: 'Valid Artist', title: 'Valid Song' },
          { artist: 'Zero Artist', title: 'Zero Song' },
        ]);

        expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['810007']);
        expect(result.unresolved).toEqual([
          { proposal: { artist: 'Zero Artist', title: 'Zero Song' }, reason: 'unknown_duration' },
        ]);
        expect(metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'unknown_duration',
            count: 1,
          },
        ]);
      } finally {
        await close();
      }
    });
  });

  describe('CA-4: internal coverSource tracking (028-operational-maturity-and-attribution)', () => {
    it('CA-4: sets coverSource="deezer" and previewSource="deezer" when Deezer provides both URLs', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).not.toHaveBeenCalled();
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
        coverUrl: DEEZER_COVER_URL,
        coverSource: 'deezer',
      });
      expect(result.stats.fallbackUsedCount).toBe(0);
    });

    it('CA-4: sets coverSource="none" and previewSource="none" when Deezer lacks both URLs and no fallback succeeds', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: '   ',
        coverUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () => Promise.resolve(null),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: null,
        coverSource: 'none',
      });
      expect(result.stats.fallbackUsedCount).toBe(0);
      expect(result.stats.missingPreviewCount).toBe(1);
    });

    it('CA-4: sets coverSource="itunes" and previewSource="deezer" when iTunes fills only missing coverUrl', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: null,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
        coverUrl: ITUNES_COVER_URL,
        coverSource: 'itunes',
      });
      expect(result.stats.fallbackUsedCount).toBe(1);
    });

    it('CA-4: sets previewSource="itunes" and coverSource="deezer" when iTunes fills only missing previewUrl', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const { service, findFallback } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(1);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: ITUNES_PREVIEW_URL,
        previewSource: 'itunes',
        coverUrl: DEEZER_COVER_URL,
        coverSource: 'deezer',
      });
      expect(result.stats.fallbackUsedCount).toBe(1);
    });

    it('CA-4: sets coverSource="itunes" and previewSource="none" when iTunes fills only coverUrl and leaves previewUrl null', async () => {
      const deezerTrack = createDeezerTrack({
        previewUrl: null,
        coverUrl: null,
      });
      const { service } = createService({
        searchTracks: () => Promise.resolve([deezerTrack]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              previewUrl: null,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch([
        { artist: 'Daft Punk', title: 'Harder, Better, Faster, Stronger' },
      ]);

      expect(result.tracks[0]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: ITUNES_COVER_URL,
        coverSource: 'itunes',
      });
      expect(result.stats.fallbackUsedCount).toBe(1);
    });

    it('CA-4: keeps coverSource and previewSource unchanged with fallbackUsedCount=0 when iTunes fallback is explicit-filtered', async () => {
      const missingCover = createDeezerTrack({
        deezerTrackId: '101',
        isrc: 'USFL26000101',
        artist: 'Artist One',
        title: 'Clean Track Missing Cover',
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: null,
        explicit: false,
      });
      const missingPreview = createDeezerTrack({
        deezerTrackId: '102',
        isrc: 'USFL26000102',
        artist: 'Artist Two',
        title: 'Clean Track Missing Preview',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
        explicit: false,
      });
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve([query.artist === 'Artist One' ? missingCover : missingPreview]),
        findFallback: () =>
          Promise.resolve(
            createItunesFallback({
              explicit: true,
              previewUrl: ITUNES_PREVIEW_URL,
              coverUrl: ITUNES_COVER_URL,
            }),
          ),
      });

      const result = await service.resolveBatch(
        [
          { artist: 'Artist One', title: 'Clean Track Missing Cover' },
          { artist: 'Artist Two', title: 'Clean Track Missing Preview' },
        ],
        { allowExplicit: false },
      );

      expect(findFallback).toHaveBeenCalledTimes(2);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
        coverUrl: null,
        coverSource: 'none',
      });
      expect(result.tracks[1]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
        coverSource: 'deezer',
      });
      expect(result.stats.fallbackUsedCount).toBe(0);
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });

    it('CA-4: keeps coverSource and previewSource unchanged with fallbackUsedCount=0 when iTunes degrades on 429 or timeout', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const missingCover = createDeezerTrack({
        deezerTrackId: '201',
        isrc: 'USFL26000201',
        artist: 'Artist Alpha',
        title: 'Track Missing Cover',
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: null,
      });
      const missingPreview = createDeezerTrack({
        deezerTrackId: '202',
        isrc: 'USFL26000202',
        artist: 'Artist Beta',
        title: 'Track Missing Preview',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });
      const { service, findFallback } = createService({
        searchTracks: (query) =>
          Promise.resolve([query.artist === 'Artist Alpha' ? missingCover : missingPreview]),
        findFallback: (query) =>
          query.artist === 'Artist Alpha'
            ? Promise.resolve(null)
            : Promise.reject(new Error('iTunes request timed out')),
      });

      const result = await service.resolveBatch([
        { artist: 'Artist Alpha', title: 'Track Missing Cover' },
        { artist: 'Artist Beta', title: 'Track Missing Preview' },
      ]);

      expect(findFallback).toHaveBeenCalledTimes(2);
      expect(result.tracks[0]).toMatchObject({
        previewUrl: DEEZER_PREVIEW_URL,
        previewSource: 'deezer',
        coverUrl: null,
        coverSource: 'none',
      });
      expect(result.tracks[1]).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
        coverUrl: DEEZER_COVER_URL,
        coverSource: 'deezer',
      });
      expect(result.stats.fallbackUsedCount).toBe(0);
      expect(result.attribution).toEqual({
        providers: ['deezer'],
        deezer: DEEZER_ATTRIBUTION,
      });
      expect('itunes' in result.attribution).toBe(false);
    });
  });
});
