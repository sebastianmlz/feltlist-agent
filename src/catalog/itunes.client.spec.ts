import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIPELINE_METRICS_TOKEN, PipelineMetricsRegistry } from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import { AppConfigService, parseEnv } from '@/config';
import type { FetchLike } from './deezer.types';
import * as catalog from './index';
import { ItunesClient } from './itunes.client';
import { parseItunesSearchResponse, upgradeItunesArtworkUrl } from './itunes.schema';
import {
  ITUNES_BASE_URL_TOKEN,
  ITUNES_DEFAULT_BASE_URL,
  ITUNES_DEFAULT_COOLDOWN_MS,
  ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW,
  ITUNES_DEFAULT_SEARCH_LIMIT,
  ITUNES_DEFAULT_WINDOW_MS,
  ITUNES_FETCH_TOKEN,
  ITUNES_MAX_COOLDOWN_MS,
  ITUNES_MAX_SEARCH_LIMIT,
  ITUNES_MIN_COOLDOWN_MS,
  ITUNES_NOW_TOKEN,
  ITUNES_RATE_LIMIT_OPTIONS_TOKEN,
  ITUNES_TARGET_ARTWORK_SIZE,
  type ItunesFallbackResult,
  needsItunesFallback,
} from './itunes.types';

const DEEZER_PREVIEW_URL = 'https://cdnt-preview.dzcdn.net/api/1/1/e/2/3/0/e23a.mp3';
const DEEZER_COVER_URL = 'https://cdn-images.dzcdn.net/images/cover/xl.jpg';

const ITUNES_PREVIEW_M4A =
  'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/4b/2e/3c/mzaf_1234567890.plus.aac.p.m4a';
const ITUNES_ARTWORK_100 =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa-b6b9-b171-40ab-4ff3959ab661/source/100x100bb.jpg';
const ITUNES_ARTWORK_600 =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa-b6b9-b171-40ab-4ff3959ab661/source/600x600bb.jpg';
const ITUNES_VIEW_URL =
  'https://music.apple.com/us/album/three-little-birds/1440811473?i=1440811605&uo=4';

function createConfig(httpTimeoutMs = 2500): AppConfigService {
  return new AppConfigService(
    parseEnv({
      HTTP_TIMEOUT_MS: String(httpTimeoutMs),
    }),
  );
}

function createRawItunesSong(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: 1440811605,
    trackName: 'Three Little Birds',
    artistName: 'Bob Marley & The Wailers',
    collectionName: 'Exodus',
    previewUrl: ITUNES_PREVIEW_M4A,
    artworkUrl30: ITUNES_ARTWORK_100.replace('100x100bb.jpg', '30x30bb.jpg'),
    artworkUrl60: ITUNES_ARTWORK_100.replace('100x100bb.jpg', '60x60bb.jpg'),
    artworkUrl100: ITUNES_ARTWORK_100,
    trackTimeMillis: 180560,
    trackExplicitness: 'notExplicit',
    trackViewUrl: ITUNES_VIEW_URL,
    ...overrides,
  };
}

function createItunesResponse(results: unknown[], status = 200): Response {
  return new Response(
    JSON.stringify({
      resultCount: results.length,
      results,
    }),
    {
      status,
      headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
    },
  );
}

function getFirstFetchCall(fetchFn: ReturnType<typeof vi.fn<FetchLike>>): {
  url: URL;
  init: RequestInit | undefined;
} {
  const call = fetchFn.mock.calls[0];
  if (!call) {
    throw new Error('Expected fetchFn to have been called at least once');
  }
  const [input, init] = call;
  return { url: new URL(String(input)), init };
}

function createAbortableFetch(
  buildAbortError: () => Error = () => new DOMException('The operation was aborted', 'AbortError'),
): {
  fetchFn: ReturnType<typeof vi.fn<FetchLike>>;
  getSignal: () => AbortSignal | null | undefined;
} {
  let capturedSignal: AbortSignal | null | undefined;
  const fetchFn = vi.fn<FetchLike>((_input, init) => {
    capturedSignal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(buildAbortError());
        return;
      }
      signal?.addEventListener('abort', () => reject(buildAbortError()), { once: true });
    });
  });

  return {
    fetchFn,
    getSignal: () => capturedSignal,
  };
}

function createRateLimitedResponse(retryAfter?: string): Response {
  const headers = new Headers();
  if (retryAfter !== undefined) {
    headers.set('Retry-After', retryAfter);
  }
  return new Response('Too Many Requests', { status: 429, headers });
}

function createFakeClock(initialMs = 1_700_000_000_000): {
  now: () => number;
  advance: (ms: number) => void;
  set: (ms: number) => void;
} {
  let current = initialMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createFallbackQuery(overrides: Partial<Parameters<ItunesClient['findFallback']>[0]> = {}) {
  return {
    artist: 'Bob Marley',
    title: 'Three Little Birds',
    previewUrl: null,
    coverUrl: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ItunesClient', () => {
  describe('fallback guard and request construction', () => {
    it('CA-1: short-circuits without calling fetch when both previewUrl and coverUrl are populated', async () => {
      const fetchFn = vi.fn<FetchLike>();
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Daft Punk',
        title: 'Harder, Better, Faster, Stronger',
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: DEEZER_COVER_URL,
      });

      expect(result).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('CA-1: short-circuits without calling fetch when artist or title is blank', async () => {
      const fetchFn = vi.fn<FetchLike>();
      const client = new ItunesClient(createConfig(), fetchFn);

      expect(
        await client.findFallback({
          artist: '',
          title: 'Three Little Birds',
          previewUrl: null,
          coverUrl: null,
        }),
      ).toBeNull();
      expect(
        await client.findFallback({
          artist: '   ',
          title: 'Three Little Birds',
          previewUrl: null,
          coverUrl: null,
        }),
      ).toBeNull();
      expect(
        await client.findFallback({
          artist: 'Bob Marley',
          title: '\t\n',
          previewUrl: null,
          coverUrl: null,
        }),
      ).toBeNull();

      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('CA-1: queries iTunes when previewUrl, coverUrl, or both are missing or blank', async () => {
      const cases = [
        { previewUrl: null, coverUrl: DEEZER_COVER_URL },
        { previewUrl: '   ', coverUrl: DEEZER_COVER_URL },
        { previewUrl: undefined, coverUrl: DEEZER_COVER_URL },
        { previewUrl: DEEZER_PREVIEW_URL, coverUrl: null },
        { previewUrl: DEEZER_PREVIEW_URL, coverUrl: '' },
        { previewUrl: DEEZER_PREVIEW_URL, coverUrl: undefined },
        { previewUrl: null, coverUrl: null },
      ];

      for (const fields of cases) {
        const fetchFn = vi
          .fn<FetchLike>()
          .mockResolvedValue(createItunesResponse([createRawItunesSong()]));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback({
          artist: 'Bob Marley',
          title: 'Three Little Birds',
          ...fields,
        });

        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(result).not.toBeNull();
      }
    });

    it('CA-1: builds a flat GET search URL with media=music, entity=song, default limit=3, Accept header, and AbortSignal', async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
      const client = new ItunesClient(createConfig(), fetchFn);

      await client.findFallback({
        artist: '  alt-J  ',
        title: '  Breezeblocks  ',
        previewUrl: null,
        coverUrl: null,
      });

      expect(fetchFn).toHaveBeenCalledTimes(1);
      const { url, init } = getFirstFetchCall(fetchFn);
      expect(`${url.origin}${url.pathname}`).toBe(`${ITUNES_DEFAULT_BASE_URL}/search`);
      expect(url.searchParams.get('term')).toBe('alt-J Breezeblocks');
      expect(url.searchParams.get('term')).not.toContain('"');
      expect(url.searchParams.get('media')).toBe('music');
      expect(url.searchParams.get('entity')).toBe('song');
      expect(url.searchParams.get('limit')).toBe(String(ITUNES_DEFAULT_SEARCH_LIMIT));
      expect(init?.method).toBe('GET');
      expect(new Headers(init?.headers).get('accept')).toBe('application/json');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it('CA-1: clamps custom limit to 1..25 and falls back to 3 for non-finite values', async () => {
      const cases: Array<{ input: number | undefined; expected: string }> = [
        { input: undefined, expected: '3' },
        { input: 10, expected: '10' },
        { input: 4.9, expected: '4' },
        { input: 0, expected: '1' },
        { input: 0.5, expected: '1' },
        { input: -5, expected: '1' },
        { input: 99, expected: '25' },
        { input: Number.NaN, expected: '3' },
        { input: Number.POSITIVE_INFINITY, expected: '3' },
      ];

      for (const testCase of cases) {
        const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
        const client = new ItunesClient(createConfig(), fetchFn);

        await client.findFallback(
          { artist: 'Daft Punk', title: 'Get Lucky', previewUrl: null, coverUrl: null },
          { limit: testCase.input },
        );

        expect(getFirstFetchCall(fetchFn).url.searchParams.get('limit')).toBe(testCase.expected);
      }
    });

    it('CA-1: handles custom baseUrl with or without trailing slashes', async () => {
      for (const baseUrl of ['https://itunes.proxy.local', 'https://itunes.proxy.local///']) {
        const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
        const client = new ItunesClient(createConfig(), fetchFn, baseUrl);

        await client.findFallback({
          artist: 'Daft Punk',
          title: 'Discovery',
          previewUrl: null,
          coverUrl: null,
        });

        const { url } = getFirstFetchCall(fetchFn);
        expect(`${url.origin}${url.pathname}`).toBe('https://itunes.proxy.local/search');
      }
    });

    it('CA-2: parses text/javascript responses and returns the normalized ItunesFallbackResult', async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Bob Marley',
        title: 'Three Little Birds',
        previewUrl: null,
        coverUrl: null,
      });

      const expected: ItunesFallbackResult = {
        itunesTrackId: '1440811605',
        title: 'Three Little Birds',
        artist: 'Bob Marley & The Wailers',
        album: 'Exodus',
        durationSec: 181,
        explicit: false,
        previewUrl: ITUNES_PREVIEW_M4A,
        coverUrl: ITUNES_ARTWORK_600,
        externalUrl: ITUNES_VIEW_URL,
      };

      expect(result).toEqual(expected);
    });

    it('CA-2: propagates explicit flag and durationSec from the winning track', async () => {
      const explicitFetch = vi.fn<FetchLike>().mockResolvedValue(
        createItunesResponse([
          createRawItunesSong({
            trackId: 1440811606,
            trackTimeMillis: 224693,
            trackExplicitness: 'explicit',
          }),
        ]),
      );
      const explicitClient = new ItunesClient(createConfig(), explicitFetch);
      const explicitResult = await explicitClient.findFallback(createFallbackQuery());

      expect(explicitResult?.explicit).toBe(true);
      expect(explicitResult?.durationSec).toBe(225);

      const unknownFetch = vi.fn<FetchLike>().mockResolvedValue(
        createItunesResponse([
          createRawItunesSong({
            trackId: 1440811607,
            trackTimeMillis: null,
            trackExplicitness: null,
          }),
        ]),
      );
      const unknownClient = new ItunesClient(createConfig(), unknownFetch);
      const unknownResult = await unknownClient.findFallback(createFallbackQuery());

      expect(unknownResult?.explicit).toBeNull();
      expect(unknownResult?.durationSec).toBeUndefined();
    });

    it('CA-1: clears timeout timer after a successful response', async () => {
      vi.useFakeTimers();
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
      const client = new ItunesClient(createConfig(1500), fetchFn);

      await client.findFallback({
        artist: 'Daft Punk',
        title: 'One More Time',
        previewUrl: null,
        coverUrl: null,
      });

      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('local track matching and useful-field filtering', () => {
    it.each([
      {
        label: 'collaborator suffix on artist',
        query: { artist: 'Bob Marley', title: 'Three Little Birds' },
        candidate: createRawItunesSong({
          trackId: 1001,
          artistName: 'Bob Marley & The Wailers',
          trackName: 'Three Little Birds',
          collectionName: 'Exodus',
        }),
      },
      {
        label: 'feat collaborator split from artist to title',
        query: { artist: 'Queen & David Bowie', title: 'Under Pressure' },
        candidate: createRawItunesSong({
          trackId: 1002,
          artistName: 'Queen',
          trackName: 'Under Pressure (feat. David Bowie)',
          collectionName: 'Hot Space',
        }),
      },
      {
        label: 'with collaborator split from artist to title',
        query: { artist: 'Kendrick Lamar & SZA', title: 'All The Stars' },
        candidate: createRawItunesSong({
          trackId: 1003,
          artistName: 'Kendrick Lamar',
          trackName: 'All The Stars (with SZA)',
          collectionName: 'Black Panther The Album',
        }),
      },
      {
        label: 'multiple collaborators and Radio Edit',
        query: { artist: 'Daft Punk', title: 'Get Lucky' },
        candidate: createRawItunesSong({
          trackId: 1004,
          artistName: 'Daft Punk, Pharrell Williams & Nile Rodgers',
          trackName: 'Get Lucky (Radio Edit)',
          collectionName: 'Random Access Memories',
        }),
      },
      {
        label: 'diacritics and remaster edition',
        query: { artist: 'Soda Stereo', title: 'De Musica Ligera' },
        candidate: createRawItunesSong({
          trackId: 1005,
          artistName: 'Soda Stereo',
          trackName: 'De Música Ligera (Remasterizado 2007)',
          collectionName: 'Canción Animal',
        }),
      },
      {
        label: 'hyphenated artist name',
        query: { artist: 'alt-J', title: 'Breezeblocks' },
        candidate: createRawItunesSong({
          trackId: 1006,
          artistName: 'alt-J',
          trackName: 'Breezeblocks',
          collectionName: 'An Awesome Wave',
        }),
      },
      {
        label: 'requested conditional variant (En Vivo)',
        query: { artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' },
        candidate: createRawItunesSong({
          trackId: 1007,
          artistName: 'Soda Stereo',
          trackName: 'De Música Ligera (En Vivo)',
          collectionName: 'Me Verás Volver',
        }),
      },
    ])('CA-3: matches valid candidate ($label)', async ({ query, candidate }) => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([candidate]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        ...query,
        previewUrl: null,
        coverUrl: null,
      });

      expect(result?.itunesTrackId).toBe(String(candidate.trackId));
      expect(result?.previewUrl).toBe(ITUNES_PREVIEW_M4A);
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it('CA-3: forwards options.matchOptions to selectBestTrackMatch', async () => {
      const candidate = createRawItunesSong({
        trackId: 1010,
        artistName: 'Daft Punk, Pharrell Williams & Nile Rodgers',
        trackName: 'Get Lucky (Radio Edit)',
        collectionName: 'Random Access Memories',
      });
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([candidate]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const rejected = await client.findFallback(
        { artist: 'Daft Punk', title: 'Get Lucky', previewUrl: null, coverUrl: null },
        { matchOptions: { minArtistScore: 0.95 } },
      );

      expect(rejected).toBeNull();
    });

    it.each([
      {
        label: 'artist prefix mismatch (Queen vs Queen Latifah)',
        query: { artist: 'Queen', title: 'Bohemian Rhapsody' },
        candidate: createRawItunesSong({
          trackId: 2001,
          artistName: 'Queen Latifah',
          trackName: 'Bohemian Rhapsody',
        }),
      },
      {
        label: 'incompatible collaborator (Queen & David Bowie vs Queen & Adam Lambert)',
        query: { artist: 'Queen & David Bowie', title: 'Under Pressure' },
        candidate: createRawItunesSong({
          trackId: 2002,
          artistName: 'Queen & Adam Lambert',
          trackName: 'Under Pressure',
        }),
      },
      {
        label: 'artist mismatch (Prince Royce vs Prince)',
        query: { artist: 'Prince Royce', title: 'Darte un Beso' },
        candidate: createRawItunesSong({
          trackId: 2003,
          artistName: 'Prince',
          trackName: 'Darte un Beso',
        }),
      },
      {
        label: 'different song by same artist (Someone Like You vs Someone Like Me)',
        query: { artist: 'Adele', title: 'Someone Like You' },
        candidate: createRawItunesSong({
          trackId: 2004,
          artistName: 'Adele',
          trackName: 'Someone Like Me',
        }),
      },
      {
        label: 'different numbered part (Pt. 2 vs Pt. 1)',
        query: { artist: 'Pink Floyd', title: 'Another Brick in the Wall, Pt. 2' },
        candidate: createRawItunesSong({
          trackId: 2005,
          artistName: 'Pink Floyd',
          trackName: 'Another Brick in the Wall, Pt. 1',
        }),
      },
      {
        label: 'junk tribute and karaoke variant',
        query: { artist: 'Queen', title: 'Bohemian Rhapsody' },
        candidate: createRawItunesSong({
          trackId: 2006,
          artistName: 'Queen Tribute Band',
          trackName: 'Bohemian Rhapsody (Karaoke Version)',
        }),
      },
      {
        label: 'junk lullaby album variant',
        query: { artist: 'Radiohead', title: 'Creep' },
        candidate: createRawItunesSong({
          trackId: 2007,
          artistName: 'Radiohead',
          trackName: 'Creep',
          collectionName: 'Lullaby Renditions of Radiohead',
        }),
      },
      {
        label: 'unrequested conditional variant (En Vivo)',
        query: { artist: 'Soda Stereo', title: 'De Música Ligera' },
        candidate: createRawItunesSong({
          trackId: 2008,
          artistName: 'Soda Stereo',
          trackName: 'De Música Ligera (En Vivo)',
        }),
      },
    ])('CA-3: rejects invalid candidate ($label)', async ({ query, candidate }) => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([candidate]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        ...query,
        previewUrl: null,
        coverUrl: null,
      });

      expect(result).toBeNull();
    });

    it('CA-1: returns null when matched track lacks the only missing field', async () => {
      const noPreviewCandidate = createRawItunesSong({
        trackId: 3001,
        previewUrl: null,
      });
      const noPreviewFetch = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([noPreviewCandidate]));
      const noPreviewClient = new ItunesClient(createConfig(), noPreviewFetch);

      expect(
        await noPreviewClient.findFallback({
          artist: 'Bob Marley',
          title: 'Three Little Birds',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        }),
      ).toBeNull();

      const noCoverCandidate = createRawItunesSong({
        trackId: 3002,
        artworkUrl100: null,
        artworkUrl60: null,
        artworkUrl30: null,
      });
      const noCoverFetch = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([noCoverCandidate]));
      const noCoverClient = new ItunesClient(createConfig(), noCoverFetch);

      expect(
        await noCoverClient.findFallback({
          artist: 'Bob Marley',
          title: 'Three Little Birds',
          previewUrl: DEEZER_PREVIEW_URL,
          coverUrl: null,
        }),
      ).toBeNull();
    });

    it('CA-1: selects the candidate that provides the missing field over an earlier match lacking it', async () => {
      const exactWithoutPreview = createRawItunesSong({
        trackId: 3010,
        artistName: 'Bob Marley',
        trackName: 'Three Little Birds',
        previewUrl: 'https://video-ssl.mzstatic.com/itunes-assets/Video115/v4/aa/bb/cc/sample.m4v',
      });
      const matchWithPreview = createRawItunesSong({
        trackId: 3011,
        artistName: 'Bob Marley & The Wailers',
        trackName: 'Three Little Birds',
        previewUrl: ITUNES_PREVIEW_M4A,
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([exactWithoutPreview, matchWithPreview]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Bob Marley',
        title: 'Three Little Birds',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      expect(result?.itunesTrackId).toBe('3011');
      expect(result?.previewUrl).toBe(ITUNES_PREVIEW_M4A);
    });

    it('CA-1: accepts a match with coverUrl even when previewUrl is null if coverUrl is what was missing', async () => {
      const coverOnlyCandidate = createRawItunesSong({
        trackId: 3020,
        previewUrl: null,
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([coverOnlyCandidate]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Bob Marley',
        title: 'Three Little Birds',
        previewUrl: DEEZER_PREVIEW_URL,
        coverUrl: null,
      });

      expect(result?.itunesTrackId).toBe('3020');
      expect(result?.previewUrl).toBeNull();
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it.each([
      {
        label: 'live requested, only studio available',
        query: { artist: 'Soda Stereo', title: 'De Música Ligera (En Vivo)' },
        trackName: 'De Música Ligera',
      },
      {
        label: 'remix requested, only original available',
        query: { artist: 'Dua Lipa', title: 'Levitating (Remix)' },
        trackName: 'Levitating',
      },
      {
        label: 'acoustic live requested, only acoustic available',
        query: { artist: 'Eric Clapton', title: 'Layla (Acoustic) (Live)' },
        trackName: 'Layla (Acoustic)',
      },
    ])(
      'CA-3: rejects candidates missing a requested variant: $label',
      async ({ query, trackName }) => {
        const candidate = createRawItunesSong({ artistName: query.artist, trackName });
        for (const missing of [
          { previewUrl: null, coverUrl: DEEZER_COVER_URL },
          { previewUrl: DEEZER_PREVIEW_URL, coverUrl: null },
          { previewUrl: null, coverUrl: null },
        ]) {
          const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([candidate]));
          const client = new ItunesClient(createConfig(), fetchFn);

          expect(await client.findFallback({ ...query, ...missing })).toBeNull();
        }
      },
    );

    it('CA-3: selects the requested variant when the studio version is listed first', async () => {
      const studio = createRawItunesSong({
        trackId: 3030,
        artistName: 'Soda Stereo',
        trackName: 'De Música Ligera',
      });
      const live = createRawItunesSong({
        trackId: 3031,
        artistName: 'Soda Stereo',
        trackName: 'De Música Ligera (En Vivo)',
      });
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([studio, live]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        previewUrl: null,
        coverUrl: DEEZER_COVER_URL,
      });

      expect(result?.itunesTrackId).toBe('3031');
    });

    it('CA-1: prefers a verified match with preview over a closer cover-only match when both fields are missing', async () => {
      const exactCoverOnly = createRawItunesSong({
        trackId: 3040,
        artistName: 'Bob Marley',
        previewUrl: null,
      });
      const collaboratorWithPreview = createRawItunesSong({ trackId: 3041 });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([exactCoverOnly, collaboratorWithPreview]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(createFallbackQuery());

      expect(result?.itunesTrackId).toBe('3041');
      expect(result?.previewUrl).toBe(ITUNES_PREVIEW_M4A);
    });

    it('CA-1: falls back to a cover-only match when the candidate with preview does not match', async () => {
      const coverOnly = createRawItunesSong({ trackId: 3050, previewUrl: null });
      const otherSong = createRawItunesSong({ trackId: 3051, trackName: 'One Love' });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([otherSong, coverOnly]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(createFallbackQuery());

      expect(result?.itunesTrackId).toBe('3050');
      expect(result?.previewUrl).toBeNull();
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it('CA-2: returns null without warning on empty results or only non-song/malformed entries', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const emptyFetch = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
      const emptyClient = new ItunesClient(createConfig(), emptyFetch);
      expect(
        await emptyClient.findFallback({
          artist: 'Unknown Artist',
          title: 'Missing Song',
          previewUrl: null,
          coverUrl: null,
        }),
      ).toBeNull();

      const junkFetch = vi.fn<FetchLike>().mockResolvedValue(
        createItunesResponse([
          createRawItunesSong({
            trackId: 4001,
            kind: 'music-video',
            previewUrl: 'https://video-ssl.mzstatic.com/video.m4v',
          }),
          createRawItunesSong({ trackId: 0 }),
        ]),
      );
      const junkClient = new ItunesClient(createConfig(), junkFetch);
      expect(
        await junkClient.findFallback({
          artist: 'Bob Marley',
          title: 'Three Little Birds',
          previewUrl: null,
          coverUrl: null,
        }),
      ).toBeNull();

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('clean version preference (allowExplicit)', () => {
    const CLEAN_PREVIEW_M4A =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/11/22/33/mzaf_clean_preview.plus.aac.p.m4a';
    const EXPLICIT_PREVIEW_M4A =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/99/88/77/mzaf_explicit_preview.plus.aac.p.m4a';
    const UNKNOWN_PREVIEW_M4A =
      'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/55/44/33/mzaf_unknown_preview.plus.aac.p.m4a';

    it.each([
      {
        label: 'HUMBLE. (explicit vs cleaned)',
        query: { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
        explicitSong: createRawItunesSong({
          trackId: 5001,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE.',
          collectionName: 'DAMN.',
          previewUrl: EXPLICIT_PREVIEW_M4A,
          trackExplicitness: 'explicit',
        }),
        cleanSong: createRawItunesSong({
          trackId: 5002,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE. (Clean)',
          collectionName: 'DAMN.',
          previewUrl: CLEAN_PREVIEW_M4A,
          trackExplicitness: 'cleaned',
        }),
      },
      {
        label: 'Still D.R.E. (explicit vs notExplicit)',
        query: { artist: 'Dr. Dre', title: 'Still D.R.E.' },
        explicitSong: createRawItunesSong({
          trackId: 5003,
          artistName: 'Dr. Dre',
          trackName: 'Still D.R.E.',
          collectionName: '2001',
          previewUrl: EXPLICIT_PREVIEW_M4A,
          trackExplicitness: 'explicit',
        }),
        cleanSong: createRawItunesSong({
          trackId: 5004,
          artistName: 'Dr. Dre',
          trackName: 'Still D.R.E. (Clean Version)',
          collectionName: '2001',
          previewUrl: CLEAN_PREVIEW_M4A,
          trackExplicitness: 'notExplicit',
        }),
      },
    ])(
      'CA-4: selects the clean candidate over an earlier explicit one when allowExplicit is false ($label)',
      async ({ query, explicitSong, cleanSong }) => {
        const fetchFn = vi
          .fn<FetchLike>()
          .mockResolvedValue(createItunesResponse([explicitSong, cleanSong]));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback(
          { ...query, previewUrl: null, coverUrl: null },
          { allowExplicit: false },
        );

        expect(result?.itunesTrackId).toBe(String(cleanSong.trackId));
        expect(result?.explicit).toBe(false);
        expect(result?.previewUrl).toBe(CLEAN_PREVIEW_M4A);
      },
    );

    it('CA-4: prioritizes confirmed clean (notExplicit) over untagged (null) when allowExplicit is false', async () => {
      const untaggedSong = createRawItunesSong({
        trackId: 5010,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: UNKNOWN_PREVIEW_M4A,
        trackExplicitness: null,
      });
      const cleanSong = createRawItunesSong({
        trackId: 5011,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE. (Clean)',
        collectionName: 'DAMN.',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'notExplicit',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([untaggedSong, cleanSong]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
        { allowExplicit: false },
      );

      expect(result?.itunesTrackId).toBe('5011');
      expect(result?.explicit).toBe(false);
      expect(result?.previewUrl).toBe(CLEAN_PREVIEW_M4A);
    });

    it('CA-4: preserves preferClean: true and other matchOptions fields when allowExplicit is false', async () => {
      const untaggedSong = createRawItunesSong({
        trackId: 5012,
        artistName: 'Dr. Dre',
        trackName: 'Still D.R.E.',
        collectionName: '2001',
        previewUrl: UNKNOWN_PREVIEW_M4A,
        trackExplicitness: null,
      });
      const cleanSong = createRawItunesSong({
        trackId: 5013,
        artistName: 'Dr. Dre',
        trackName: 'Still D.R.E. (Clean)',
        collectionName: '2001',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'cleaned',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([untaggedSong, cleanSong]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Dr. Dre', title: 'Still D.R.E.', previewUrl: null, coverUrl: null },
        { allowExplicit: false, matchOptions: { preferClean: false, minArtistScore: 0.9 } },
      );

      expect(result?.itunesTrackId).toBe('5013');
      expect(result?.explicit).toBe(false);

      const collaboratorClean = createRawItunesSong({
        trackId: 5014,
        artistName: 'Daft Punk, Pharrell Williams & Nile Rodgers',
        trackName: 'Get Lucky (Radio Edit)',
        collectionName: 'Random Access Memories',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'notExplicit',
      });
      const strictFetch = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([collaboratorClean]));
      const strictClient = new ItunesClient(createConfig(), strictFetch);

      expect(
        await strictClient.findFallback(
          { artist: 'Daft Punk', title: 'Get Lucky', previewUrl: null, coverUrl: null },
          { allowExplicit: false, matchOptions: { minArtistScore: 0.95 } },
        ),
      ).toBeNull();
    });

    it('CA-4: omits previewUrl and only returns coverUrl for an untagged candidate (trackExplicitness: null) when no clean match exists and allowExplicit is false', async () => {
      const untaggedSong = createRawItunesSong({
        trackId: 5020,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: UNKNOWN_PREVIEW_M4A,
        trackExplicitness: null,
      });
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([untaggedSong]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
        { allowExplicit: false },
      );

      expect(result?.itunesTrackId).toBe('5020');
      expect(result?.explicit).toBeNull();
      expect(result?.previewUrl).toBeNull();
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it.each([
      {
        label: 'cleaned',
        trackExplicitness: 'cleaned',
        expectsResult: true,
      },
      {
        label: 'notExplicit',
        trackExplicitness: 'notExplicit',
        expectsResult: true,
      },
      {
        label: 'explicit',
        trackExplicitness: 'explicit',
        expectsResult: false,
      },
      {
        label: 'null',
        trackExplicitness: null,
        expectsResult: false,
      },
      {
        label: 'unexpected value (unknown)',
        trackExplicitness: 'unknown',
        expectsResult: false,
      },
    ])(
      'CA-3: enforces confirmed clean classification for previewUrl when allowExplicit is false and only previewUrl is missing (trackExplicitness=$label)',
      async ({ trackExplicitness, expectsResult }) => {
        const candidate = createRawItunesSong({
          trackId: 5021,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE.',
          collectionName: 'DAMN.',
          previewUrl: CLEAN_PREVIEW_M4A,
          trackExplicitness,
        });
        const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([candidate]));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback(
          {
            artist: 'Kendrick Lamar',
            title: 'HUMBLE.',
            previewUrl: null,
            coverUrl: DEEZER_COVER_URL,
          },
          { allowExplicit: false },
        );

        if (expectsResult) {
          expect(result?.itunesTrackId).toBe('5021');
          expect(result?.explicit).toBe(false);
          expect(result?.previewUrl).toBe(CLEAN_PREVIEW_M4A);
        } else {
          expect(result).toBeNull();
        }
      },
    );

    it.each([
      { label: 'null', trackExplicitness: null },
      { label: 'unexpected value (unknown)', trackExplicitness: 'unknown' },
    ])(
      'CA-4: returns coverUrl with previewUrl=null when coverUrl is missing and only an untagged candidate exists (trackExplicitness=$label)',
      async ({ trackExplicitness }) => {
        const untaggedSong = createRawItunesSong({
          trackId: 5022,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE.',
          collectionName: 'DAMN.',
          previewUrl: UNKNOWN_PREVIEW_M4A,
          trackExplicitness,
        });

        for (const query of [
          { previewUrl: DEEZER_PREVIEW_URL, coverUrl: null },
          { previewUrl: null, coverUrl: null },
        ]) {
          const fetchFn = vi
            .fn<FetchLike>()
            .mockResolvedValue(createItunesResponse([untaggedSong]));
          const client = new ItunesClient(createConfig(), fetchFn);

          const result = await client.findFallback(
            { artist: 'Kendrick Lamar', title: 'HUMBLE.', ...query },
            { allowExplicit: false },
          );

          expect(result?.itunesTrackId).toBe('5022');
          expect(result?.explicit).toBeNull();
          expect(result?.previewUrl).toBeNull();
          expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
        }
      },
    );

    it('CA-4: prioritizes confirmed clean cover-only candidate over untagged candidate with preview when allowExplicit is false', async () => {
      const unknownWithPreview = createRawItunesSong({
        trackId: 5023,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: UNKNOWN_PREVIEW_M4A,
        trackExplicitness: 'unknown',
      });
      const cleanedCoverOnly = createRawItunesSong({
        trackId: 5024,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE. (Clean)',
        collectionName: 'DAMN.',
        previewUrl: null,
        trackExplicitness: 'cleaned',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([unknownWithPreview, cleanedCoverOnly]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
        { allowExplicit: false },
      );

      expect(result?.itunesTrackId).toBe('5024');
      expect(result?.explicit).toBe(false);
      expect(result?.previewUrl).toBeNull();
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it('CA-3: picks the confirmed clean preview candidate over an earlier unexpected trackExplicitness candidate when allowExplicit is false', async () => {
      const unknownWithPreview = createRawItunesSong({
        trackId: 5025,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: UNKNOWN_PREVIEW_M4A,
        trackExplicitness: 'unknown',
      });
      const cleanedWithPreview = createRawItunesSong({
        trackId: 5026,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE. (Clean)',
        collectionName: 'DAMN.',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'cleaned',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([unknownWithPreview, cleanedWithPreview]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        {
          artist: 'Kendrick Lamar',
          title: 'HUMBLE.',
          previewUrl: null,
          coverUrl: DEEZER_COVER_URL,
        },
        { allowExplicit: false },
      );

      expect(result?.itunesTrackId).toBe('5026');
      expect(result?.explicit).toBe(false);
      expect(result?.previewUrl).toBe(CLEAN_PREVIEW_M4A);
    });

    it.each([
      {
        label: 'missing previewUrl only',
        query: { previewUrl: null, coverUrl: DEEZER_COVER_URL },
      },
      {
        label: 'missing coverUrl only',
        query: { previewUrl: DEEZER_PREVIEW_URL, coverUrl: null },
      },
      {
        label: 'missing both previewUrl and coverUrl',
        query: { previewUrl: null, coverUrl: null },
      },
    ])(
      'CA-4: returns null when only explicit candidates exist and allowExplicit is false ($label)',
      async ({ query }) => {
        const explicitSong = createRawItunesSong({
          trackId: 5030,
          artistName: 'Dr. Dre',
          trackName: 'Still D.R.E.',
          collectionName: '2001',
          previewUrl: EXPLICIT_PREVIEW_M4A,
          trackExplicitness: 'explicit',
        });
        const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([explicitSong]));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback(
          { artist: 'Dr. Dre', title: 'Still D.R.E.', ...query },
          { allowExplicit: false },
        );

        expect(result).toBeNull();
      },
    );

    it('CA-4: excludes explicit preview candidates before choosing a clean cover-only match when allowExplicit is false', async () => {
      const explicitWithPreview = createRawItunesSong({
        trackId: 5031,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: EXPLICIT_PREVIEW_M4A,
        trackExplicitness: 'explicit',
      });
      const cleanCoverOnly = createRawItunesSong({
        trackId: 5032,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE. (Clean)',
        collectionName: 'DAMN.',
        previewUrl: null,
        trackExplicitness: 'cleaned',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([explicitWithPreview, cleanCoverOnly]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
        { allowExplicit: false },
      );

      expect(result?.itunesTrackId).toBe('5032');
      expect(result?.explicit).toBe(false);
      expect(result?.previewUrl).toBeNull();
      expect(result?.coverUrl).toBe(ITUNES_ARTWORK_600);
    });

    it('CA-4: returns null when a conditional variant (En Vivo) is requested and only the studio version is clean', async () => {
      const studioClean = createRawItunesSong({
        trackId: 5040,
        artistName: 'Soda Stereo',
        trackName: 'De Música Ligera',
        collectionName: 'Canción Animal',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'notExplicit',
      });
      const liveExplicit = createRawItunesSong({
        trackId: 5041,
        artistName: 'Soda Stereo',
        trackName: 'De Música Ligera (En Vivo)',
        collectionName: 'Me Verás Volver',
        previewUrl: EXPLICIT_PREVIEW_M4A,
        trackExplicitness: 'explicit',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([studioClean, liveExplicit]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        {
          artist: 'Soda Stereo',
          title: 'De Música Ligera (En Vivo)',
          previewUrl: null,
          coverUrl: null,
        },
        { allowExplicit: false },
      );

      expect(result).toBeNull();
    });

    it.each([
      { label: 'allowExplicit omitted', options: undefined },
      { label: 'allowExplicit: true', options: { allowExplicit: true } },
    ])('CA-3: keeps selecting an earlier explicit candidate when $label', async ({ options }) => {
      const explicitSong = createRawItunesSong({
        trackId: 5050,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE.',
        collectionName: 'DAMN.',
        previewUrl: EXPLICIT_PREVIEW_M4A,
        trackExplicitness: 'explicit',
      });
      const cleanSong = createRawItunesSong({
        trackId: 5051,
        artistName: 'Kendrick Lamar',
        trackName: 'HUMBLE. (Clean)',
        collectionName: 'DAMN.',
        previewUrl: CLEAN_PREVIEW_M4A,
        trackExplicitness: 'cleaned',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([explicitSong, cleanSong]));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
        options,
      );

      expect(result?.itunesTrackId).toBe('5050');
      expect(result?.explicit).toBe(true);
      expect(result?.previewUrl).toBe(EXPLICIT_PREVIEW_M4A);
    });

    it.each([
      { label: 'allowExplicit omitted', options: undefined },
      { label: 'allowExplicit: true', options: { allowExplicit: true } },
    ])(
      'CA-3: keeps selecting an earlier untagged candidate over a later clean one when $label',
      async ({ options }) => {
        const untaggedSong = createRawItunesSong({
          trackId: 5060,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE.',
          collectionName: 'DAMN.',
          previewUrl: UNKNOWN_PREVIEW_M4A,
          trackExplicitness: null,
        });
        const cleanSong = createRawItunesSong({
          trackId: 5061,
          artistName: 'Kendrick Lamar',
          trackName: 'HUMBLE. (Clean)',
          collectionName: 'DAMN.',
          previewUrl: CLEAN_PREVIEW_M4A,
          trackExplicitness: 'notExplicit',
        });
        const fetchFn = vi
          .fn<FetchLike>()
          .mockResolvedValue(createItunesResponse([untaggedSong, cleanSong]));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback(
          { artist: 'Kendrick Lamar', title: 'HUMBLE.', previewUrl: null, coverUrl: null },
          options,
        );

        expect(result?.itunesTrackId).toBe('5060');
        expect(result?.explicit).toBeNull();
        expect(result?.previewUrl).toBe(UNKNOWN_PREVIEW_M4A);
      },
    );
  });

  describe('search term without edition labels (T5)', () => {
    it.each([
      ['De Música Ligera Remasterizado 2007', 'De Música Ligera'],
      ['Here Comes The Sun (Remastered 2009)', 'Here Comes The Sun'],
      ['Heroes - 2017 Remaster', 'Heroes'],
      ['Heroes - Remastered 2017', 'Heroes'],
      ['De Música Ligera (En Vivo)', 'De Música Ligera (En Vivo)'],
      ['Levitating (Remix)', 'Levitating (Remix)'],
      ['Stay (With Me)', 'Stay (With Me)'],
      ['Song 2 - Part 1', 'Song 2 - Part 1'],
      ['Remastered 2009', 'Remastered 2009'],
    ])('CA-1: searches %s as %s', async (title, expected) => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([]));
      const client = new ItunesClient(createConfig(), fetchFn);

      await client.findFallback({ artist: 'Artist', title });

      expect(getFirstFetchCall(fetchFn).url.searchParams.get('term')).toBe(`Artist ${expected}`);
    });
  });

  describe('silent degradation on external failures', () => {
    it('CA-4: warns and returns null without retrying on HTTP 429', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(new Response('Too Many Requests', { status: 429 }));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Bob Marley',
        title: 'Three Little Birds',
        previewUrl: null,
        coverUrl: null,
      });

      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it.each([403, 500, 503])(
      'CA-4: warns and returns null without retrying on HTTP %i',
      async (status) => {
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const fetchFn = vi.fn<FetchLike>().mockResolvedValue(new Response('error', { status }));
        const client = new ItunesClient(createConfig(), fetchFn);

        const result = await client.findFallback({
          artist: 'Bob Marley',
          title: 'Three Little Birds',
          previewUrl: null,
          coverUrl: null,
        });

        expect(result).toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      },
    );

    it('CA-4: aborts, warns, clears timer, and returns null when fetch exceeds httpTimeoutMs', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { fetchFn, getSignal } = createAbortableFetch();
      const client = new ItunesClient(createConfig(1200), fetchFn);

      const promise = client.findFallback({
        artist: 'Bob Marley',
        title: 'Three Little Birds',
        previewUrl: null,
        coverUrl: null,
      });

      await vi.advanceTimersByTimeAsync(1199);
      expect(getSignal()?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const result = await promise;

      expect(getSignal()?.aborted).toBe(true);
      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-4: respects options.timeoutMs override and falls back to config timeout for invalid values', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const overrideCase = createAbortableFetch();
      const overrideClient = new ItunesClient(createConfig(5000), overrideCase.fetchFn);
      const overridePromise = overrideClient.findFallback(
        { artist: 'alt-J', title: 'Breezeblocks', previewUrl: null, coverUrl: null },
        { timeoutMs: 250 },
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(await overridePromise).toBeNull();
      expect(overrideCase.getSignal()?.aborted).toBe(true);

      const fallbackCase = createAbortableFetch();
      const fallbackClient = new ItunesClient(createConfig(1400), fallbackCase.fetchFn);
      const fallbackPromise = fallbackClient.findFallback(
        { artist: 'alt-J', title: 'Breezeblocks', previewUrl: null, coverUrl: null },
        { timeoutMs: 0 },
      );
      await vi.advanceTimersByTimeAsync(1399);
      expect(fallbackCase.getSignal()?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await fallbackPromise).toBeNull();
      expect(fallbackCase.getSignal()?.aborted).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('CA-4: warns and returns null when abort rejects with a non-AbortError', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { fetchFn, getSignal } = createAbortableFetch(
        () => new Error('socket closed after abort'),
      );
      const client = new ItunesClient(createConfig(1300), fetchFn);

      const promise = client.findFallback({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewUrl: null,
        coverUrl: null,
      });
      await vi.advanceTimersByTimeAsync(1300);

      expect(getSignal()?.aborted).toBe(true);
      expect(await promise).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('CA-4: aborts, warns, clears timer, and returns null when timeout fires during response.json()', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      let capturedSignal: AbortSignal | null | undefined;
      const fetchFn = vi.fn<FetchLike>((_input, init) => {
        capturedSignal = init?.signal;
        const response = createItunesResponse([]);
        vi.spyOn(response, 'json').mockImplementation(
          () =>
            new Promise<unknown>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted) {
                reject(abortError);
                return;
              }
              signal?.addEventListener('abort', () => reject(abortError), { once: true });
            }),
        );
        return Promise.resolve(response);
      });
      const client = new ItunesClient(createConfig(1200), fetchFn);

      const promise = client.findFallback({
        artist: 'Daft Punk',
        title: 'One More Time',
        previewUrl: null,
        coverUrl: null,
      });

      await vi.advanceTimersByTimeAsync(1199);
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await promise).toBeNull();
      expect(capturedSignal?.aborted).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-4: warns with error detail and returns null without retrying on network error', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = vi.fn<FetchLike>().mockRejectedValue(new TypeError('fetch failed'));
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Daft Punk',
        title: 'Voyager',
        previewUrl: null,
        coverUrl: null,
      });

      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const rawWarn = String(warnSpy.mock.calls[0]?.[0] ?? '');
      const parsedWarn = JSON.parse(rawWarn) as Record<string, unknown>;
      expect(parsedWarn).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'NETWORK_ERROR',
      });
      expect(parsedWarn.durationMs).toEqual(expect.any(Number));
      expect(rawWarn).not.toContain('fetch failed');
    });

    it('CA-4: warns with structured NETWORK_ERROR and returns null on corrupt JSON body', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
        new Response('not-valid-json{', {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
        }),
      );
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Daft Punk',
        title: 'Crescendolls',
        previewUrl: null,
        coverUrl: null,
      });

      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const rawWarn = String(warnSpy.mock.calls[0]?.[0] ?? '');
      const parsedWarn = JSON.parse(rawWarn) as Record<string, unknown>;
      expect(parsedWarn).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'NETWORK_ERROR',
      });
      expect(parsedWarn.durationMs).toEqual(expect.any(Number));
      expect(rawWarn).not.toMatch(/not-valid-json/i);
    });

    it('CA-4: omits non-Error failure text from structured Logger.warn and returns null', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = vi.fn<FetchLike>().mockRejectedValue('unexpected transport string failure');
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback(createFallbackQuery());

      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const rawWarn = String(warnSpy.mock.calls[0]?.[0] ?? '');
      const parsedWarn = JSON.parse(rawWarn) as Record<string, unknown>;
      expect(parsedWarn).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'NETWORK_ERROR',
      });
      expect(parsedWarn.durationMs).toEqual(expect.any(Number));
      expect(rawWarn).not.toContain('unexpected transport string failure');
    });

    it('CA-4: warns and returns null on malformed root envelope', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
        }),
      );
      const client = new ItunesClient(createConfig(), fetchFn);

      const result = await client.findFallback({
        artist: 'Daft Punk',
        title: 'High Life',
        previewUrl: null,
        coverUrl: null,
      });

      expect(result).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('active HTTP 429 protection', () => {
    it('CA-4: enforces default sliding window of 20 requests per 60s and recovers after window expiry', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock();
      const fetchFn = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now);

      for (let i = 0; i < ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW; i += 1) {
        expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      }
      expect(fetchFn).toHaveBeenCalledTimes(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW);
      expect(warnSpy).not.toHaveBeenCalled();

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      clock.advance(ITUNES_DEFAULT_WINDOW_MS - 1);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW);
      expect(warnSpy).toHaveBeenCalledTimes(2);

      clock.advance(1);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW + 1);
    });

    it('CA-4: slides the window per request timestamp instead of resetting all slots at once', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(0);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now, {
        maxRequestsPerWindow: 3,
        windowMs: 60_000,
      });

      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      clock.set(10_000);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      clock.set(20_000);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();

      clock.set(59_999);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      clock.set(60_000);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(4);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(4);

      clock.set(70_000);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(5);
    });

    it('CA-1: does not consume sliding window quota on short-circuited queries', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock();
      const fetchFn = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now, {
        maxRequestsPerWindow: 2,
        windowMs: 60_000,
      });

      expect(
        await client.findFallback(
          createFallbackQuery({
            previewUrl: DEEZER_PREVIEW_URL,
            coverUrl: DEEZER_COVER_URL,
          }),
        ),
      ).toBeNull();
      expect(await client.findFallback(createFallbackQuery({ artist: '   ' }))).toBeNull();
      expect(await client.findFallback(createFallbackQuery({ title: '' }))).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();

      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(
        await client.findFallback(
          createFallbackQuery({
            previewUrl: DEEZER_PREVIEW_URL,
            coverUrl: DEEZER_COVER_URL,
          }),
        ),
      ).toBeNull();
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(warnSpy).not.toHaveBeenCalled();

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('CA-4: records timestamps synchronously before await fetch so concurrent calls cannot exceed the cap', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock();
      const deferreds = [
        createDeferred<Response>(),
        createDeferred<Response>(),
        createDeferred<Response>(),
      ];
      let callIndex = 0;
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = deferreds[callIndex];
        callIndex += 1;
        return deferred
          ? deferred.promise
          : Promise.resolve(createItunesResponse([createRawItunesSong()]));
      });
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now, {
        maxRequestsPerWindow: 3,
        windowMs: 60_000,
      });

      const pending = Array.from({ length: 5 }, () => client.findFallback(createFallbackQuery()));
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledTimes(2);

      for (const deferred of deferreds) {
        deferred.resolve(createItunesResponse([createRawItunesSong()]));
      }

      const results = await Promise.all(pending);
      expect(results.filter((result) => result !== null)).toHaveLength(3);
      expect(results.filter((result) => result === null)).toHaveLength(2);
    });

    it('CA-4: enters default 60s cooldown after HTTP 429 without Retry-After and recovers once expired', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(10_000);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse())
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now);

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      clock.advance(ITUNES_DEFAULT_COOLDOWN_MS - 1);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(2);

      clock.advance(1);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it.each([
      { label: 'numeric seconds within bounds', header: '15', expectedMs: 15_000 },
      { label: 'numeric zero clamped to minimum', header: '0', expectedMs: ITUNES_MIN_COOLDOWN_MS },
      {
        label: 'huge numeric value clamped to maximum',
        header: '9999',
        expectedMs: ITUNES_MAX_COOLDOWN_MS,
      },
      {
        label: 'missing header uses custom defaultCooldownMs',
        header: undefined,
        expectedMs: 12_000,
      },
      {
        label: 'invalid header uses custom defaultCooldownMs',
        header: 'not-a-date-or-number',
        expectedMs: 12_000,
      },
    ])('CA-4: respects Retry-After ($label)', async ({ header, expectedMs }) => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(1_700_000_000_000);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse(header))
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now, {
        defaultCooldownMs: 12_000,
      });

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);

      clock.advance(expectedMs - 1);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);

      clock.advance(1);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('CA-4: parses HTTP-date Retry-After headers (valid future, clamped max, and past fallback)', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const futureBase = 1_700_000_000_000;
      const futureClock = createFakeClock(futureBase);
      const futureFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(
          createRateLimitedResponse(new Date(futureBase + 25_000).toUTCString()),
        )
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const futureClient = new ItunesClient(
        createConfig(),
        futureFetch,
        ITUNES_DEFAULT_BASE_URL,
        futureClock.now,
        { defaultCooldownMs: 12_000 },
      );

      expect(await futureClient.findFallback(createFallbackQuery())).toBeNull();
      futureClock.advance(24_999);
      expect(await futureClient.findFallback(createFallbackQuery())).toBeNull();
      expect(futureFetch).toHaveBeenCalledTimes(1);
      futureClock.advance(1);
      expect(await futureClient.findFallback(createFallbackQuery())).not.toBeNull();
      expect(futureFetch).toHaveBeenCalledTimes(2);

      const maxBase = 1_700_000_100_000;
      const maxClock = createFakeClock(maxBase);
      const maxFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse(new Date(maxBase + 600_000).toUTCString()))
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const maxClient = new ItunesClient(
        createConfig(),
        maxFetch,
        ITUNES_DEFAULT_BASE_URL,
        maxClock.now,
        { defaultCooldownMs: 12_000 },
      );

      expect(await maxClient.findFallback(createFallbackQuery())).toBeNull();
      maxClock.advance(ITUNES_MAX_COOLDOWN_MS - 1);
      expect(await maxClient.findFallback(createFallbackQuery())).toBeNull();
      expect(maxFetch).toHaveBeenCalledTimes(1);
      maxClock.advance(1);
      expect(await maxClient.findFallback(createFallbackQuery())).not.toBeNull();
      expect(maxFetch).toHaveBeenCalledTimes(2);

      const pastBase = 1_700_000_500_000;
      const pastClock = createFakeClock(pastBase);
      const pastFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse(new Date(pastBase - 5_000).toUTCString()))
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const pastClient = new ItunesClient(
        createConfig(),
        pastFetch,
        ITUNES_DEFAULT_BASE_URL,
        pastClock.now,
        { defaultCooldownMs: 12_000 },
      );

      expect(await pastClient.findFallback(createFallbackQuery())).toBeNull();
      pastClock.advance(11_999);
      expect(await pastClient.findFallback(createFallbackQuery())).toBeNull();
      expect(pastFetch).toHaveBeenCalledTimes(1);
      pastClock.advance(1);
      expect(await pastClient.findFallback(createFallbackQuery())).not.toBeNull();
      expect(pastFetch).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(6);
    });

    it('CA-4: trims Retry-After headers when responses use mocks without real Headers normalization', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const base = 1_700_000_000_000;
      const cases = [
        { header: '  15  ', expectedMs: 15_000 },
        { header: `  ${new Date(base + 25_000).toUTCString()}  `, expectedMs: 25_000 },
        { header: '   ', expectedMs: 12_000 },
      ];

      for (const { header, expectedMs } of cases) {
        const clock = createFakeClock(base);
        const mockRateLimitedResponse = {
          ok: false,
          status: 429,
          headers: { get: () => header },
        } as unknown as Response;
        const fetchFn = vi
          .fn<FetchLike>()
          .mockResolvedValueOnce(mockRateLimitedResponse)
          .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
        const client = new ItunesClient(
          createConfig(),
          fetchFn,
          ITUNES_DEFAULT_BASE_URL,
          clock.now,
          { defaultCooldownMs: 12_000 },
        );

        expect(await client.findFallback(createFallbackQuery())).toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(1);

        clock.advance(expectedMs - 1);
        expect(await client.findFallback(createFallbackQuery())).toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(1);

        clock.advance(1);
        expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
        expect(fetchFn).toHaveBeenCalledTimes(2);
      }

      expect(warnSpy).toHaveBeenCalledTimes(6);
    });

    it('CA-4: keeps the longer active cooldown when concurrent HTTP 429 responses arrive', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(100_000);
      const firstResponse = createDeferred<Response>();
      const secondResponse = createDeferred<Response>();
      const fetchFn = vi
        .fn<FetchLike>()
        .mockReturnValueOnce(firstResponse.promise)
        .mockReturnValueOnce(secondResponse.promise)
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now);

      const firstCall = client.findFallback(createFallbackQuery());
      const secondCall = client.findFallback(createFallbackQuery());

      firstResponse.resolve(createRateLimitedResponse('120'));
      await firstCall;
      secondResponse.resolve(createRateLimitedResponse('5'));
      await secondCall;

      clock.advance(119_999);
      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);

      clock.advance(1);
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(3);
    });

    it('CA-1: short-circuits without warning during an active cooldown', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(0);
      const fetchFn = vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse('30'));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now);

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      expect(
        await client.findFallback(
          createFallbackQuery({
            previewUrl: DEEZER_PREVIEW_URL,
            coverUrl: DEEZER_COVER_URL,
          }),
        ),
      ).toBeNull();
      expect(await client.findFallback(createFallbackQuery({ artist: '' }))).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('CA-4: does not trigger cooldown on non-429 HTTP errors', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(0);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }))
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now);

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('CA-4: falls back to safe defaults when rateLimitOptions values are invalid or non-finite', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const windowClock = createFakeClock(0);
      const windowFetch = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const windowClient = new ItunesClient(
        createConfig(),
        windowFetch,
        ITUNES_DEFAULT_BASE_URL,
        windowClock.now,
        {
          maxRequestsPerWindow: 0,
          windowMs: Number.NaN,
          defaultCooldownMs: Number.NEGATIVE_INFINITY,
        },
      );

      for (let i = 0; i < ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW; i += 1) {
        expect(await windowClient.findFallback(createFallbackQuery())).not.toBeNull();
      }
      expect(await windowClient.findFallback(createFallbackQuery())).toBeNull();
      expect(windowFetch).toHaveBeenCalledTimes(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW);

      windowClock.advance(ITUNES_DEFAULT_WINDOW_MS - 1);
      expect(await windowClient.findFallback(createFallbackQuery())).toBeNull();
      windowClock.advance(1);
      expect(await windowClient.findFallback(createFallbackQuery())).not.toBeNull();

      const cooldownClock = createFakeClock(0);
      const cooldownFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse())
        .mockResolvedValueOnce(createItunesResponse([createRawItunesSong()]));
      const cooldownClient = new ItunesClient(
        createConfig(),
        cooldownFetch,
        ITUNES_DEFAULT_BASE_URL,
        cooldownClock.now,
        {
          maxRequestsPerWindow: Number.POSITIVE_INFINITY,
          windowMs: -1,
          defaultCooldownMs: 0,
        },
      );

      expect(await cooldownClient.findFallback(createFallbackQuery())).toBeNull();
      cooldownClock.advance(ITUNES_DEFAULT_COOLDOWN_MS - 1);
      expect(await cooldownClient.findFallback(createFallbackQuery())).toBeNull();
      expect(cooldownFetch).toHaveBeenCalledTimes(1);
      cooldownClock.advance(1);
      expect(await cooldownClient.findFallback(createFallbackQuery())).not.toBeNull();
      expect(cooldownFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('NestJS DI resolution and public barrel exports', () => {
    it('CA-5: resolves ItunesClient via NestJS DI with all optional tokens', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(0);
      const customFetch = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const moduleRef = await Test.createTestingModule({
        providers: [
          ItunesClient,
          { provide: AppConfigService, useValue: createConfig(3000) },
          { provide: ITUNES_FETCH_TOKEN, useValue: customFetch },
          { provide: ITUNES_BASE_URL_TOKEN, useValue: 'https://itunes.test.local/' },
          { provide: ITUNES_NOW_TOKEN, useValue: clock.now },
          {
            provide: ITUNES_RATE_LIMIT_OPTIONS_TOKEN,
            useValue: { maxRequestsPerWindow: 1, windowMs: 30_000, defaultCooldownMs: 10_000 },
          },
        ],
      }).compile();

      try {
        const client = moduleRef.get(ItunesClient);
        expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
        expect(getFirstFetchCall(customFetch).url.origin).toBe('https://itunes.test.local');

        expect(await client.findFallback(createFallbackQuery())).toBeNull();
        expect(customFetch).toHaveBeenCalledTimes(1);

        clock.advance(30_000);
        expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
        expect(customFetch).toHaveBeenCalledTimes(2);
      } finally {
        await moduleRef.close();
      }
    });

    it('CA-5: resolves ItunesClient with default baseUrl and falls back to globalThis.fetch when ITUNES_FETCH_TOKEN is omitted', async () => {
      const globalFetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(createItunesResponse([createRawItunesSong()]));
      const moduleRef = await Test.createTestingModule({
        providers: [ItunesClient, { provide: AppConfigService, useValue: createConfig(3000) }],
      }).compile();

      try {
        const client = moduleRef.get(ItunesClient);
        const result = await client.findFallback(createFallbackQuery());

        expect(result).not.toBeNull();
        expect(globalFetchSpy).toHaveBeenCalledTimes(1);
        const call = globalFetchSpy.mock.calls[0];
        if (!call) {
          throw new Error('Expected globalThis.fetch to have been called');
        }
        const calledUrl =
          call[0] instanceof Request ? new URL(call[0].url) : new URL(String(call[0]));
        expect(`${calledUrl.origin}${calledUrl.pathname}`).toBe(
          `${ITUNES_DEFAULT_BASE_URL}/search`,
        );
        expect(calledUrl.searchParams.get('term')).toBe('Bob Marley Three Little Birds');
        expect(calledUrl.searchParams.get('media')).toBe('music');
        expect(calledUrl.searchParams.get('entity')).toBe('song');
        expect(calledUrl.searchParams.get('limit')).toBe(String(ITUNES_DEFAULT_SEARCH_LIMIT));
      } finally {
        await moduleRef.close();
      }
    });

    it('CA-5: re-exports public iTunes catalog API from src/catalog/index.ts', () => {
      expect(catalog.ItunesClient).toBe(ItunesClient);
      expect(catalog.parseItunesSearchResponse).toBe(parseItunesSearchResponse);
      expect(catalog.upgradeItunesArtworkUrl).toBe(upgradeItunesArtworkUrl);
      expect(catalog.needsItunesFallback).toBe(needsItunesFallback);
      expect(catalog.ITUNES_DEFAULT_BASE_URL).toBe(ITUNES_DEFAULT_BASE_URL);
      expect(catalog.ITUNES_DEFAULT_SEARCH_LIMIT).toBe(ITUNES_DEFAULT_SEARCH_LIMIT);
      expect(catalog.ITUNES_MAX_SEARCH_LIMIT).toBe(ITUNES_MAX_SEARCH_LIMIT);
      expect(catalog.ITUNES_TARGET_ARTWORK_SIZE).toBe(ITUNES_TARGET_ARTWORK_SIZE);
      expect(catalog.ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW).toBe(
        ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW,
      );
      expect(catalog.ITUNES_DEFAULT_WINDOW_MS).toBe(ITUNES_DEFAULT_WINDOW_MS);
      expect(catalog.ITUNES_DEFAULT_COOLDOWN_MS).toBe(ITUNES_DEFAULT_COOLDOWN_MS);
      expect(catalog.ITUNES_MIN_COOLDOWN_MS).toBe(ITUNES_MIN_COOLDOWN_MS);
      expect(catalog.ITUNES_MAX_COOLDOWN_MS).toBe(ITUNES_MAX_COOLDOWN_MS);
      expect(catalog.ITUNES_FETCH_TOKEN).toBe(ITUNES_FETCH_TOKEN);
      expect(catalog.ITUNES_BASE_URL_TOKEN).toBe(ITUNES_BASE_URL_TOKEN);
      expect(catalog.ITUNES_NOW_TOKEN).toBe(ITUNES_NOW_TOKEN);
      expect(catalog.ITUNES_RATE_LIMIT_OPTIONS_TOKEN).toBe(ITUNES_RATE_LIMIT_OPTIONS_TOKEN);
    });
  });

  describe('external AbortSignal', () => {
    it('CA-1: returns null immediately without calling fetch or consuming sliding window quota when options.signal is already aborted', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock(0);
      const fetchFn = vi
        .fn<FetchLike>()
        .mockImplementation(() => Promise.resolve(createItunesResponse([createRawItunesSong()])));
      const client = new ItunesClient(createConfig(), fetchFn, ITUNES_DEFAULT_BASE_URL, clock.now, {
        maxRequestsPerWindow: 1,
        windowMs: 60_000,
      });

      const abortedController = new AbortController();
      abortedController.abort();

      expect(
        await client.findFallback(createFallbackQuery(), { signal: abortedController.signal }),
      ).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();

      // The single quota slot must still be available after the pre-aborted call.
      expect(await client.findFallback(createFallbackQuery())).not.toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);

      expect(await client.findFallback(createFallbackQuery())).toBeNull();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('CA-2: cancels in-flight fetch, warns, cleans up timer and listener, and returns null when options.signal aborts mid-request', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { fetchFn, getSignal } = createAbortableFetch();
      const client = new ItunesClient(createConfig(5000), fetchFn);

      const externalController = new AbortController();
      const removeListenerSpy = vi.spyOn(externalController.signal, 'removeEventListener');
      const promise = client.findFallback(createFallbackQuery(), {
        signal: externalController.signal,
      });

      await flushMicrotasks();
      expect(getSignal()?.aborted).toBe(false);

      externalController.abort();
      const result = await promise;

      expect(result).toBeNull();
      expect(getSignal()?.aborted).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-2: cleans up external signal abort listener after a successful findFallback response', async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(createItunesResponse([createRawItunesSong()]));
      const client = new ItunesClient(createConfig(5000), fetchFn);
      const externalController = new AbortController();
      const removeListenerSpy = vi.spyOn(externalController.signal, 'removeEventListener');

      const result = await client.findFallback(createFallbackQuery(), {
        signal: externalController.signal,
      });

      expect(result).not.toBeNull();
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('CA-2: returns null and cleans up timer and listener when options.signal aborts while reading response.json()', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      let capturedSignal: AbortSignal | null | undefined;
      const fetchFn = vi.fn<FetchLike>((_input, init) => {
        capturedSignal = init?.signal;
        const response = createItunesResponse([]);
        vi.spyOn(response, 'json').mockImplementation(
          () =>
            new Promise<unknown>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted) {
                reject(abortError);
                return;
              }
              signal?.addEventListener('abort', () => reject(abortError), { once: true });
            }),
        );
        return Promise.resolve(response);
      });
      const client = new ItunesClient(createConfig(5000), fetchFn);
      const externalController = new AbortController();
      const removeListenerSpy = vi.spyOn(externalController.signal, 'removeEventListener');

      const promise = client.findFallback(createFallbackQuery(), {
        signal: externalController.signal,
      });

      await flushMicrotasks();
      expect(capturedSignal?.aborted).toBe(false);

      externalController.abort();
      expect(await promise).toBeNull();
      expect(capturedSignal?.aborted).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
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

    it('CA-1: emits structured logs for COOLDOWN_ACTIVE and local RATE_LIMITED with requestId and no track markers', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock();
      const cooldownFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse('30'));
      const cooldownClient = new ItunesClient(
        createConfig(),
        cooldownFetch,
        ITUNES_DEFAULT_BASE_URL,
        clock.now,
        { maxRequestsPerWindow: 1, windowMs: 60_000, defaultCooldownMs: 30_000 },
      );

      await runWithRequestContext({ requestId: 'req-itunes-429-115' }, async () => {
        await cooldownClient.findFallback(
          createFallbackQuery({
            artist: 'ARTIST_MARKER_429_115',
            title: 'TITLE_MARKER_429_115',
          }),
        );
        await cooldownClient.findFallback(
          createFallbackQuery({
            artist: 'ARTIST_MARKER_COOL_115',
            title: 'TITLE_MARKER_COOL_115',
          }),
        );
      });

      const localLimitClient = new ItunesClient(
        createConfig(),
        vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([])),
        ITUNES_DEFAULT_BASE_URL,
        clock.now,
        { maxRequestsPerWindow: 1, windowMs: 60_000 },
      );
      await runWithRequestContext({ requestId: 'req-itunes-limit-115' }, async () => {
        await localLimitClient.findFallback(
          createFallbackQuery({
            artist: 'ARTIST_MARKER_LIM_115',
            title: 'TITLE_MARKER_LIM_115',
          }),
        );
        await localLimitClient.findFallback(
          createFallbackQuery({
            artist: 'ARTIST_MARKER_LIM_115',
            title: 'TITLE_MARKER_LIM_115',
          }),
        );
      });

      expect(warnSpy).toHaveBeenCalledTimes(3);
      const http429 = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(http429.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-itunes-429-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'RATE_LIMITED',
        status: 429,
      });
      expect(http429.parsed.durationMs).toEqual(expect.any(Number));
      expect(http429.raw).not.toContain('ARTIST_MARKER_429_115');
      expect(http429.raw).not.toContain('TITLE_MARKER_429_115');

      const cooldown = parseWarnEntry(warnSpy.mock.calls[1]);
      expect(cooldown.parsed).toEqual({
        event: 'provider_degradation',
        requestId: 'req-itunes-429-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'COOLDOWN_ACTIVE',
      });
      expect(cooldown.raw).not.toContain('ARTIST_MARKER_COOL_115');
      expect(cooldown.raw).not.toContain('TITLE_MARKER_COOL_115');

      const localRateLimit = parseWarnEntry(warnSpy.mock.calls[2]);
      expect(localRateLimit.parsed).toEqual({
        event: 'provider_degradation',
        requestId: 'req-itunes-limit-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'RATE_LIMITED',
      });
      expect(localRateLimit.raw).not.toContain('ARTIST_MARKER_LIM_115');
      expect(localRateLimit.raw).not.toContain('TITLE_MARKER_LIM_115');
    });

    it('CA-1: emits structured logs for HTTP_ERROR, INVALID_RESPONSE, TIMEOUT, and NETWORK_ERROR without leaking upstream text or term', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const httpErrClient = new ItunesClient(
        createConfig(),
        vi
          .fn<FetchLike>()
          .mockResolvedValue(new Response('ITUNES_BODY_MARKER_503', { status: 503 })),
      );
      await runWithRequestContext({ requestId: 'req-itunes-503-115' }, () =>
        httpErrClient.findFallback(
          createFallbackQuery({ artist: 'ARTIST_MARKER_503', title: 'TITLE_MARKER_503' }),
        ),
      );

      const invalidClient = new ItunesClient(
        createConfig(),
        vi.fn<FetchLike>().mockResolvedValue(
          new Response(JSON.stringify({ unexpected: 'ITUNES_PAYLOAD_MARKER' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
      await runWithRequestContext({ requestId: 'req-itunes-inv-115' }, () =>
        invalidClient.findFallback(
          createFallbackQuery({ artist: 'ARTIST_MARKER_INV', title: 'TITLE_MARKER_INV' }),
        ),
      );

      const { fetchFn: timeoutFetch } = createAbortableFetch(
        () => new Error('ITUNES_TIMEOUT_MARKER_URL?term=ARTIST_MARKER_TO'),
      );
      const timeoutClient = new ItunesClient(createConfig(1000), timeoutFetch);
      const timeoutPromise = runWithRequestContext({ requestId: 'req-itunes-to-115' }, () =>
        timeoutClient.findFallback(
          createFallbackQuery({ artist: 'ARTIST_MARKER_TO', title: 'TITLE_MARKER_TO' }),
        ),
      );
      await vi.advanceTimersByTimeAsync(1000);
      await timeoutPromise;

      const netErrClient = new ItunesClient(
        createConfig(),
        vi
          .fn<FetchLike>()
          .mockRejectedValue(
            new Error(
              'ITUNES_UPSTREAM_MARKER_115 https://itunes.apple.com/search?term=ARTIST_MARKER_NET',
            ),
          ),
      );
      await runWithRequestContext({ requestId: 'req-itunes-net-115' }, () =>
        netErrClient.findFallback(
          createFallbackQuery({ artist: 'ARTIST_MARKER_NET', title: 'TITLE_MARKER_NET' }),
        ),
      );

      expect(warnSpy).toHaveBeenCalledTimes(4);
      const http503 = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(http503.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-itunes-503-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'HTTP_ERROR',
        status: 503,
      });
      expect(http503.parsed.durationMs).toEqual(expect.any(Number));

      const invalidResp = parseWarnEntry(warnSpy.mock.calls[1]);
      expect(invalidResp.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-itunes-inv-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'INVALID_RESPONSE',
      });
      expect(invalidResp.parsed.durationMs).toEqual(expect.any(Number));

      const timedOut = parseWarnEntry(warnSpy.mock.calls[2]);
      expect(timedOut.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-itunes-to-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'TIMEOUT',
      });
      expect(timedOut.parsed.durationMs).toEqual(expect.any(Number));

      const netErr = parseWarnEntry(warnSpy.mock.calls[3]);
      expect(netErr.parsed).toMatchObject({
        event: 'provider_degradation',
        requestId: 'req-itunes-net-115',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'NETWORK_ERROR',
      });
      expect(netErr.parsed.durationMs).toEqual(expect.any(Number));

      const allRaw = warnSpy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');
      for (const marker of [
        'ITUNES_BODY_MARKER_503',
        'ITUNES_PAYLOAD_MARKER',
        'ITUNES_TIMEOUT_MARKER_URL',
        'ITUNES_UPSTREAM_MARKER_115',
        'ARTIST_MARKER_503',
        'TITLE_MARKER_503',
        'ARTIST_MARKER_INV',
        'TITLE_MARKER_INV',
        'ARTIST_MARKER_TO',
        'TITLE_MARKER_TO',
        'ARTIST_MARKER_NET',
        'TITLE_MARKER_NET',
      ]) {
        expect(allRaw).not.toContain(marker);
      }
    });

    it('CA-2: omits requestId cleanly when ItunesClient logs outside a request context', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const client = new ItunesClient(
        createConfig(),
        vi.fn<FetchLike>().mockRejectedValue(new Error('OUTSIDE_CONTEXT_ERROR_MARKER')),
      );

      await client.findFallback(createFallbackQuery());

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect('requestId' in parsed).toBe(false);
      expect(parsed).toMatchObject({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code: 'NETWORK_ERROR',
      });
      expect(raw).not.toContain('OUTSIDE_CONTEXT_ERROR_MARKER');
    });
  });

  describe('CA-3 & CA-4: PipelineMetricsRegistry instrumentation', () => {
    async function createInstrumentedClient(options: {
      fetchFn: FetchLike;
      httpTimeoutMs?: number;
      now?: () => number;
      rateLimitOptions?: {
        maxRequestsPerWindow?: number;
        windowMs?: number;
        defaultCooldownMs?: number;
      };
    }) {
      const metrics = new PipelineMetricsRegistry();
      const moduleRef = await Test.createTestingModule({
        providers: [
          ItunesClient,
          { provide: AppConfigService, useValue: createConfig(options.httpTimeoutMs ?? 2500) },
          { provide: ITUNES_FETCH_TOKEN, useValue: options.fetchFn },
          ...(options.now ? [{ provide: ITUNES_NOW_TOKEN, useValue: options.now }] : []),
          ...(options.rateLimitOptions
            ? [{ provide: ITUNES_RATE_LIMIT_OPTIONS_TOKEN, useValue: options.rateLimitOptions }]
            : []),
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      return {
        client: moduleRef.get(ItunesClient),
        metrics,
        close: () => moduleRef.close(),
      };
    }

    it('CA-4: records successful itunes fallback call without degradations or sensitive labels', async () => {
      const clock = createFakeClock();
      const fetchFn = vi.fn<FetchLike>(() => {
        clock.advance(42);
        return Promise.resolve(
          createItunesResponse([
            createRawItunesSong({
              artistName: 'ARTIST_ITUNES_118',
              trackName: 'TITLE_ITUNES_118',
              trackId: 888777666,
            }),
          ]),
        );
      });
      const { client, metrics, close } = await createInstrumentedClient({
        fetchFn,
        now: clock.now,
      });

      try {
        const matched = await runWithRequestContext({ requestId: 'REQ_ITUNES_118' }, () =>
          client.findFallback(
            createFallbackQuery({
              artist: 'ARTIST_ITUNES_118',
              title: 'TITLE_ITUNES_118',
            }),
          ),
        );
        expect(matched).not.toBeNull();

        const snapshot = metrics.snapshot();
        expect(snapshot.providers).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'success',
            reason: null,
            count: 1,
            totalDurationMs: 42,
            minDurationMs: 42,
            maxDurationMs: 42,
          },
        ]);
        expect(snapshot.degradations).toEqual([]);
        const serialized = JSON.stringify(snapshot);
        for (const marker of [
          'REQ_ITUNES_118',
          'ARTIST_ITUNES_118',
          'TITLE_ITUNES_118',
          '888777666',
        ]) {
          expect(serialized).not.toContain(marker);
        }
      } finally {
        await close();
      }
    });

    it('CA-4: records not_found and no_match degradations on 200 responses', async () => {
      const wrongSong = createRawItunesSong({
        trackId: 9999,
        artistName: 'Completely Different Artist',
        trackName: 'Unrelated Track',
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createItunesResponse([]))
        .mockResolvedValueOnce(createItunesResponse([wrongSong]));
      const { client, metrics, close } = await createInstrumentedClient({ fetchFn });

      try {
        expect(await client.findFallback(createFallbackQuery())).toBeNull();
        expect(await client.findFallback(createFallbackQuery())).toBeNull();

        const snapshot = metrics.snapshot();
        expect(snapshot.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'itunes',
              outcome: 'degraded',
              reason: 'not_found',
              count: 1,
            }),
            expect.objectContaining({
              stage: 'resolve_catalog',
              provider: 'itunes',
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
              provider: 'itunes',
              reason: 'not_found',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'itunes',
              reason: 'no_match',
              count: 1,
            },
          ]),
        );
      } finally {
        await close();
      }
    });

    it('CA-4: records rate_limited (HTTP 429 and local window) and cooldown_active degradations', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const clock = createFakeClock();

      const cooldownSetup = await createInstrumentedClient({
        fetchFn: vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse('30')),
        now: clock.now,
        rateLimitOptions: { maxRequestsPerWindow: 2, windowMs: 60_000, defaultCooldownMs: 30_000 },
      });
      const localLimitSetup = await createInstrumentedClient({
        fetchFn: vi.fn<FetchLike>().mockResolvedValue(createItunesResponse([])),
        now: clock.now,
        rateLimitOptions: { maxRequestsPerWindow: 1, windowMs: 60_000 },
      });

      try {
        await cooldownSetup.client.findFallback(createFallbackQuery());
        await cooldownSetup.client.findFallback(createFallbackQuery());

        expect(cooldownSetup.metrics.snapshot().providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'error',
            reason: 'rate_limited',
            count: 1,
          }),
        ]);
        expect(cooldownSetup.metrics.snapshot().degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'itunes',
              reason: 'rate_limited',
              count: 1,
            },
            {
              stage: 'resolve_catalog',
              provider: 'itunes',
              reason: 'cooldown_active',
              count: 1,
            },
          ]),
        );

        await localLimitSetup.client.findFallback(createFallbackQuery());
        await localLimitSetup.client.findFallback(createFallbackQuery());

        const localSnapshot = localLimitSetup.metrics.snapshot();
        expect(localSnapshot.providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'degraded',
            reason: 'not_found',
            count: 1,
          }),
        ]);
        expect(localSnapshot.degradations).toEqual(
          expect.arrayContaining([
            {
              stage: 'resolve_catalog',
              provider: 'itunes',
              reason: 'rate_limited',
              count: 1,
            },
          ]),
        );
      } finally {
        await cooldownSetup.close();
        await localLimitSetup.close();
      }
    });

    it('CA-4: records timeout, http_error, network_error, and invalid_output for itunes', async () => {
      vi.useFakeTimers();
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const { fetchFn: timeoutFetch } = createAbortableFetch();
      const timeoutSetup = await createInstrumentedClient({
        fetchFn: timeoutFetch,
        httpTimeoutMs: 1000,
      });
      const httpSetup = await createInstrumentedClient({
        fetchFn: vi.fn<FetchLike>().mockResolvedValue(new Response('err', { status: 503 })),
      });
      const networkSetup = await createInstrumentedClient({
        fetchFn: vi.fn<FetchLike>().mockRejectedValue(new Error('NETWORK_MARKER_118')),
      });
      const invalidSetup = await createInstrumentedClient({
        fetchFn: vi.fn<FetchLike>().mockResolvedValue(
          new Response(JSON.stringify({ invalid: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      });

      try {
        const timeoutPromise = timeoutSetup.client.findFallback(createFallbackQuery());
        await vi.advanceTimersByTimeAsync(1000);
        await timeoutPromise;

        await httpSetup.client.findFallback(createFallbackQuery());
        await networkSetup.client.findFallback(createFallbackQuery());
        await invalidSetup.client.findFallback(createFallbackQuery());

        expect(timeoutSetup.metrics.snapshot().providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'error',
            reason: 'timeout',
            count: 1,
          }),
        ]);
        expect(timeoutSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'timeout',
            count: 1,
          },
        ]);

        expect(httpSetup.metrics.snapshot().providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'error',
            reason: 'http_error',
            count: 1,
          }),
        ]);
        expect(httpSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'http_error',
            count: 1,
          },
        ]);

        expect(networkSetup.metrics.snapshot().providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'error',
            reason: 'network_error',
            count: 1,
          }),
        ]);
        expect(networkSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'network_error',
            count: 1,
          },
        ]);
        expect(JSON.stringify(networkSetup.metrics.snapshot())).not.toContain('NETWORK_MARKER_118');

        expect(invalidSetup.metrics.snapshot().providers).toEqual([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'error',
            reason: 'invalid_output',
            count: 1,
          }),
        ]);
        expect(invalidSetup.metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'invalid_output',
            count: 1,
          },
        ]);
      } finally {
        await timeoutSetup.close();
        await httpSetup.close();
        await networkSetup.close();
        await invalidSetup.close();
      }
    });
  });
});
