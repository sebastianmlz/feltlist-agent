import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfigService, parseEnv } from '@/config';
import type { FetchLike } from './deezer.types';
import { ItunesClient } from './itunes.client';
import {
  ITUNES_DEFAULT_BASE_URL,
  ITUNES_DEFAULT_SEARCH_LIMIT,
  type ItunesFallbackResult,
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
        previewUrl: ITUNES_PREVIEW_M4A,
        coverUrl: ITUNES_ARTWORK_600,
        externalUrl: ITUNES_VIEW_URL,
      };

      expect(result).toEqual(expected);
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
        previewUrl:
          'https://video-ssl.mzstatic.com/itunes-assets/Video115/v4/aa/bb/cc/sample.m4v',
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

    it('CA-4: warns and returns null without retrying on network error', async () => {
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
    });

    it('CA-4: warns and returns null on corrupt JSON body', async () => {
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
});
