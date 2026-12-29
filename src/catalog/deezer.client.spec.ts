import { Logger, type Provider } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIPELINE_METRICS_TOKEN, PipelineMetricsRegistry } from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import { AppConfigService, parseEnv } from '@/config';
import { DeezerClient } from './deezer.client';
import { parseDeezerSearchResponse, parseDeezerSearchResponseWithStats } from './deezer.schema';
import {
  DEEZER_BASE_URL_TOKEN,
  DEEZER_DEFAULT_BASE_URL,
  DEEZER_DEFAULT_COOLDOWN_MS,
  DEEZER_DEFAULT_SEARCH_LIMIT,
  DEEZER_ERROR_REASONS,
  DEEZER_FETCH_TOKEN,
  DEEZER_MAX_COOLDOWN_MS,
  DEEZER_MAX_SEARCH_LIMIT,
  DEEZER_MIN_COOLDOWN_MS,
  DEEZER_NOW_TOKEN,
  DEEZER_QUOTA_ERROR_CODE,
  DEEZER_RATE_LIMIT_OPTIONS_TOKEN,
  DeezerClientError,
  type DeezerRateLimitOptions,
  type DeezerTrack,
  type FetchLike,
} from './deezer.types';
import * as catalog from './index';
import { parseRetryAfterMs } from './retry-after';

function createConfig(httpTimeoutMs = 2500, catalogConcurrency?: number): AppConfigService {
  return new AppConfigService(
    parseEnv({
      HTTP_TIMEOUT_MS: String(httpTimeoutMs),
      ...(catalogConcurrency !== undefined
        ? { CATALOG_CONCURRENCY: String(catalogConcurrency) }
        : {}),
    }),
  );
}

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

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createRawTrack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 3135556,
    isrc: 'GBDUW0000059',
    title: 'Harder, Better, Faster, Stronger',
    artist: { name: 'Daft Punk' },
    album: {
      title: 'Discovery',
      cover_xl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      cover_big: 'https://cdn-images.dzcdn.net/images/cover/big.jpg',
      cover_medium: 'https://cdn-images.dzcdn.net/images/cover/medium.jpg',
    },
    duration: 224,
    rank: 923456,
    explicit_lyrics: false,
    preview: 'https://cdnt-preview.dzcdn.net/api/1/1/e/2/3/0/e23a.mp3?hdnea=exp=1760000000',
    link: 'https://www.deezer.com/track/3135556',
    ...overrides,
  };
}

function createJsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has('Content-Type')) {
    responseHeaders.set('Content-Type', 'application/json');
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders,
  });
}

function createRateLimitedResponse(retryAfter?: string): Response {
  const headers = new Headers();
  if (retryAfter !== undefined) {
    headers.set('Retry-After', retryAfter);
  }
  return new Response('Too Many Requests', { status: 429, headers });
}

async function createClientWithClock(options: {
  fetchFn: FetchLike;
  httpTimeoutMs?: number;
  catalogConcurrency?: number;
  initialNow?: number;
  rateLimitOptions?: DeezerRateLimitOptions;
}): Promise<{
  client: DeezerClient;
  getNow: () => number;
  advanceBy: (ms: number) => void;
  close: () => Promise<void>;
}> {
  let now = options.initialNow ?? Date.UTC(2026, 11, 26, 16, 0, 0);
  const providers: Provider[] = [
    DeezerClient,
    {
      provide: AppConfigService,
      useValue: createConfig(options.httpTimeoutMs ?? 5000, options.catalogConcurrency),
    },
    { provide: DEEZER_FETCH_TOKEN, useValue: options.fetchFn },
    { provide: DEEZER_NOW_TOKEN, useValue: () => now },
  ];
  if (options.rateLimitOptions !== undefined) {
    providers.push({
      provide: DEEZER_RATE_LIMIT_OPTIONS_TOKEN,
      useValue: options.rateLimitOptions,
    });
  }
  const moduleRef = await Test.createTestingModule({ providers }).compile();
  return {
    client: moduleRef.get(DeezerClient),
    getNow: () => now,
    advanceBy: (ms: number) => {
      now += ms;
    },
    close: () => moduleRef.close(),
  };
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

async function captureRejectedError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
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

describe('DeezerClient', () => {
  it('CA-1: builds a flat GET search URL with default limit=3, Accept header, and AbortSignal', async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const client = new DeezerClient(createConfig(), fetchFn);

    await client.searchTracks({ artist: 'Daft Punk', title: 'Harder Better' });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const { url, init } = getFirstFetchCall(fetchFn);
    expect(`${url.origin}${url.pathname}`).toBe(`${DEEZER_DEFAULT_BASE_URL}/search`);
    expect(url.searchParams.get('q')).toBe('Daft Punk Harder Better');
    expect(url.searchParams.get('q')).not.toMatch(/["]|artist:|track:/);
    expect(url.searchParams.get('limit')).toBe(String(DEEZER_DEFAULT_SEARCH_LIMIT));
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('accept')).toBe('application/json');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('CA-1: encodes hyphenated, symbol, and unicode artists in flat query without quotes', async () => {
    const cases = [
      { artist: 'alt-J', title: 'Breezeblocks', expected: 'alt-J Breezeblocks' },
      { artist: 'AC/DC', title: 'Back in Black', expected: 'AC/DC Back in Black' },
      { artist: 'Björk & Sigur Rós', title: 'Jóga', expected: 'Björk & Sigur Rós Jóga' },
    ];

    for (const testCase of cases) {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
      const client = new DeezerClient(createConfig(), fetchFn);

      await client.searchTracks({ artist: testCase.artist, title: testCase.title });

      const { url } = getFirstFetchCall(fetchFn);
      expect(url.searchParams.get('q')).toBe(testCase.expected);
      expect(url.searchParams.get('q')).not.toContain('"');
    }
  });

  it('CA-1: builds clean query when only artist or only title is provided', async () => {
    const artistOnlyFetch = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const artistOnlyClient = new DeezerClient(createConfig(), artistOnlyFetch);
    await artistOnlyClient.searchTracks({ artist: '  alt-J  ', title: '   ' });
    expect(getFirstFetchCall(artistOnlyFetch).url.searchParams.get('q')).toBe('alt-J');

    const titleOnlyFetch = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const titleOnlyClient = new DeezerClient(createConfig(), titleOnlyFetch);
    await titleOnlyClient.searchTracks({ artist: '   ', title: '  Breezeblocks  ' });
    expect(getFirstFetchCall(titleOnlyFetch).url.searchParams.get('q')).toBe('Breezeblocks');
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
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
      const client = new DeezerClient(createConfig(), fetchFn);

      await client.searchTracks(
        { artist: 'Daft Punk', title: 'Discovery' },
        { limit: testCase.input },
      );

      expect(getFirstFetchCall(fetchFn).url.searchParams.get('limit')).toBe(testCase.expected);
    }
  });

  it('CA-1: handles custom baseUrl with or without trailing slash', async () => {
    for (const baseUrl of ['https://deezer.proxy.local', 'https://deezer.proxy.local/']) {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
      const client = new DeezerClient(createConfig(), fetchFn, baseUrl);

      await client.searchTracks({ artist: 'Daft Punk', title: 'Veridis Quo' });

      const { url } = getFirstFetchCall(fetchFn);
      expect(`${url.origin}${url.pathname}`).toBe('https://deezer.proxy.local/search');
    }
  });

  it('CA-2: returns normalized DeezerTrack[] on HTTP 200 and omits malformed items', async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      createJsonResponse({
        data: [createRawTrack(), createRawTrack({ id: 999, explicit_lyrics: 'invalid-boolean' })],
      }),
    );
    const client = new DeezerClient(createConfig(), fetchFn);

    const tracks = await client.searchTracks({
      artist: 'Daft Punk',
      title: 'Harder Better Faster Stronger',
    });

    const expected: DeezerTrack[] = [
      {
        deezerTrackId: '3135556',
        isrc: 'GBDUW0000059',
        title: 'Harder, Better, Faster, Stronger',
        artist: 'Daft Punk',
        album: 'Discovery',
        durationSec: 224,
        rank: 923456,
        explicit: false,
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/e/2/3/0/e23a.mp3?hdnea=exp=1760000000',
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
        externalUrl: 'https://www.deezer.com/track/3135556',
      },
    ];

    expect(tracks).toEqual(expected);
  });

  it('CA-3: returns empty array without calling fetch when query is empty or whitespace', async () => {
    const fetchFn = vi.fn<FetchLike>();
    const client = new DeezerClient(createConfig(), fetchFn);

    expect(await client.searchTracks({ artist: '', title: '' })).toEqual([]);
    expect(await client.searchTracks({ artist: '   ', title: '\t\n' })).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('CA-3: returns empty array on HTTP 200 with empty data array', async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const client = new DeezerClient(createConfig(), fetchFn);

    const tracks = await client.searchTracks({ artist: 'Unknown Artist', title: 'Missing Song' });

    expect(tracks).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('CA-1: clears timeout timer after a successful response', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const client = new DeezerClient(createConfig(1500), fetchFn);

    await client.searchTracks({ artist: 'Daft Punk', title: 'One More Time' });

    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: aborts request and throws TIMEOUT using AppConfigService.httpTimeoutMs', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { fetchFn, getSignal } = createAbortableFetch();
    const client = new DeezerClient(createConfig(1200), fetchFn);

    const errorPromise = captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'One More Time' }),
    );

    await vi.advanceTimersByTimeAsync(1199);
    expect(getSignal()?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await errorPromise;

    expect(getSignal()?.aborted).toBe(true);
    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('TIMEOUT');
    expect(deezerError.cause).toBeInstanceOf(Error);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-1: respects options.timeoutMs override and falls back to config timeout for invalid values', async () => {
    vi.useFakeTimers();

    const overrideCase = createAbortableFetch();
    const overrideClient = new DeezerClient(createConfig(5000), overrideCase.fetchFn);
    const overridePromise = captureRejectedError(
      overrideClient.searchTracks({ artist: 'alt-J', title: 'Breezeblocks' }, { timeoutMs: 250 }),
    );
    await vi.advanceTimersByTimeAsync(250);
    const overrideError = await overridePromise;
    expect(overrideCase.getSignal()?.aborted).toBe(true);
    expect(overrideError).toBeInstanceOf(DeezerClientError);
    expect((overrideError as DeezerClientError).reason).toBe('TIMEOUT');

    const fallbackCase = createAbortableFetch();
    const fallbackClient = new DeezerClient(createConfig(1400), fallbackCase.fetchFn);
    const fallbackPromise = captureRejectedError(
      fallbackClient.searchTracks({ artist: 'alt-J', title: 'Breezeblocks' }, { timeoutMs: 0 }),
    );
    await vi.advanceTimersByTimeAsync(1399);
    expect(fallbackCase.getSignal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const fallbackError = await fallbackPromise;
    expect(fallbackCase.getSignal()?.aborted).toBe(true);
    expect(fallbackError).toBeInstanceOf(DeezerClientError);
    expect((fallbackError as DeezerClientError).reason).toBe('TIMEOUT');
  });

  it('CA-3: maps rejection after abort to TIMEOUT even if error name is not AbortError', async () => {
    vi.useFakeTimers();
    const transportError = new Error('socket closed after abort');
    const { fetchFn, getSignal } = createAbortableFetch(() => transportError);
    const client = new DeezerClient(createConfig(1300), fetchFn);

    const errorPromise = captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'Instant Crush' }),
    );
    await vi.advanceTimersByTimeAsync(1300);
    const error = await errorPromise;

    expect(getSignal()?.aborted).toBe(true);
    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('TIMEOUT');
    expect(deezerError.cause).toBe(transportError);
  });

  it('CA-3: throws TIMEOUT when abort fires while reading response.json()', async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const abortError = new DOMException('The operation was aborted', 'AbortError');
    let capturedSignal: AbortSignal | null | undefined;
    const fetchFn = vi.fn<FetchLike>((_input, init) => {
      capturedSignal = init?.signal;
      const response = createJsonResponse({ data: [] });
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
    const client = new DeezerClient(createConfig(1200), fetchFn);

    const errorPromise = captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'One More Time' }),
    );

    await vi.advanceTimersByTimeAsync(1199);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await errorPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('TIMEOUT');
    expect(deezerError.cause).toBe(abortError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: throws NETWORK_ERROR with cause on non-abort fetch rejection without retrying', async () => {
    const networkFailure = new TypeError('fetch failed');
    const fetchFn = vi.fn<FetchLike>().mockRejectedValue(networkFailure);
    const client = new DeezerClient(createConfig(), fetchFn);

    const error = await captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'Voyager' }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('NETWORK_ERROR');
    expect(deezerError.statusCode).toBeUndefined();
    expect(deezerError.cause).toBe(networkFailure);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('CA-3: throws RATE_LIMITED with statusCode 429 on HTTP 429 without retrying', async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValue(new Response('Too Many Requests', { status: 429 }));
    const client = new DeezerClient(createConfig(), fetchFn);

    const error = await captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'Digital Love' }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('RATE_LIMITED');
    expect(deezerError.statusCode).toBe(429);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('CA-3: throws HTTP_ERROR with statusCode on non-429 error status codes without retrying', async () => {
    for (const status of [404, 500, 503]) {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(new Response('error', { status }));
      const client = new DeezerClient(createConfig(), fetchFn);

      const error = await captureRejectedError(
        client.searchTracks({ artist: 'Daft Punk', title: 'Aerodynamic' }),
      );

      expect(error).toBeInstanceOf(DeezerClientError);
      const deezerError = error as DeezerClientError;
      expect(deezerError.reason).toBe('HTTP_ERROR');
      expect(deezerError.statusCode).toBe(status);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    }
  });

  it('CA-3: throws INVALID_RESPONSE with statusCode 200 on invalid JSON body', async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      new Response('not-valid-json{', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const client = new DeezerClient(createConfig(), fetchFn);

    const error = await captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'Crescendolls' }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('INVALID_RESPONSE');
    expect(deezerError.statusCode).toBe(200);
    expect(deezerError.cause).toBeInstanceOf(Error);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('CA-3: propagates RATE_LIMITED and API_ERROR on HTTP 200 Deezer error payloads without retrying', async () => {
    const quotaFetch = vi.fn<FetchLike>().mockResolvedValue(
      createJsonResponse({
        error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 },
      }),
    );
    const quotaClient = new DeezerClient(createConfig(), quotaFetch);
    const quotaError = await captureRejectedError(
      quotaClient.searchTracks({ artist: 'Daft Punk', title: 'Superheroes' }),
    );
    expect(quotaError).toBeInstanceOf(DeezerClientError);
    expect((quotaError as DeezerClientError).reason).toBe('RATE_LIMITED');
    expect((quotaError as DeezerClientError).deezerCode).toBe(4);
    expect(quotaFetch).toHaveBeenCalledTimes(1);

    const apiFetch = vi.fn<FetchLike>().mockResolvedValue(
      createJsonResponse({
        error: { type: 'ParameterException', message: 'Invalid query', code: 300 },
      }),
    );
    const apiClient = new DeezerClient(createConfig(), apiFetch);
    const apiError = await captureRejectedError(
      apiClient.searchTracks({ artist: 'Daft Punk', title: 'Superheroes' }),
    );
    expect(apiError).toBeInstanceOf(DeezerClientError);
    expect((apiError as DeezerClientError).reason).toBe('API_ERROR');
    expect((apiError as DeezerClientError).deezerCode).toBe(300);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('CA-3: throws INVALID_RESPONSE on HTTP 200 with malformed root envelope', async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ unexpected: true }));
    const client = new DeezerClient(createConfig(), fetchFn);

    const error = await captureRejectedError(
      client.searchTracks({ artist: 'Daft Punk', title: 'High Life' }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    expect((error as DeezerClientError).reason).toBe('INVALID_RESPONSE');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('CA-4: resolves DeezerClient via NestJS DI with DEEZER_FETCH_TOKEN and optional DEEZER_BASE_URL_TOKEN', async () => {
    const customFetch = vi
      .fn<FetchLike>()
      .mockResolvedValue(createJsonResponse({ data: [createRawTrack()] }));
    const customModule = await Test.createTestingModule({
      providers: [
        DeezerClient,
        { provide: AppConfigService, useValue: createConfig(3000) },
        { provide: DEEZER_FETCH_TOKEN, useValue: customFetch },
        { provide: DEEZER_BASE_URL_TOKEN, useValue: 'https://deezer.test.local/' },
      ],
    }).compile();

    const customClient = customModule.get(DeezerClient);
    const tracks = await customClient.searchTracks({ artist: 'Daft Punk', title: 'Discovery' });
    expect(tracks).toHaveLength(1);
    expect(getFirstFetchCall(customFetch).url.origin).toBe('https://deezer.test.local');
    await customModule.close();

    const defaultBaseFetch = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
    const defaultBaseModule = await Test.createTestingModule({
      providers: [
        DeezerClient,
        { provide: AppConfigService, useValue: createConfig(3000) },
        { provide: DEEZER_FETCH_TOKEN, useValue: defaultBaseFetch },
      ],
    }).compile();

    const defaultBaseClient = defaultBaseModule.get(DeezerClient);
    await defaultBaseClient.searchTracks({ artist: 'Daft Punk', title: 'Discovery' });
    expect(getFirstFetchCall(defaultBaseFetch).url.origin).toBe(DEEZER_DEFAULT_BASE_URL);
    await defaultBaseModule.close();
  });

  it('CA-4: falls back to globalThis.fetch when DEEZER_FETCH_TOKEN is omitted', async () => {
    const globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(createJsonResponse({ data: [createRawTrack()] }));
    const moduleRef = await Test.createTestingModule({
      providers: [DeezerClient, { provide: AppConfigService, useValue: createConfig(3000) }],
    }).compile();

    try {
      const client = moduleRef.get(DeezerClient);
      const tracks = await client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' });

      expect(tracks).toHaveLength(1);
      expect(globalFetchSpy).toHaveBeenCalledTimes(1);
      const call = globalFetchSpy.mock.calls[0];
      if (!call) {
        throw new Error('Expected globalThis.fetch to have been called');
      }
      const calledUrl =
        call[0] instanceof Request ? new URL(call[0].url) : new URL(String(call[0]));
      expect(`${calledUrl.origin}${calledUrl.pathname}`).toBe(`${DEEZER_DEFAULT_BASE_URL}/search`);
      expect(calledUrl.searchParams.get('q')).toBe('Daft Punk Discovery');
      expect(calledUrl.searchParams.get('limit')).toBe(String(DEEZER_DEFAULT_SEARCH_LIMIT));
    } finally {
      await moduleRef.close();
    }
  });

  it('CA-4: re-exports public catalog API from src/catalog/index.ts', () => {
    expect(catalog.DeezerClient).toBe(DeezerClient);
    expect(catalog.parseDeezerSearchResponse).toBe(parseDeezerSearchResponse);
    expect(catalog.DeezerClientError).toBe(DeezerClientError);
    expect(catalog.DEEZER_DEFAULT_BASE_URL).toBe(DEEZER_DEFAULT_BASE_URL);
    expect(catalog.DEEZER_DEFAULT_SEARCH_LIMIT).toBe(DEEZER_DEFAULT_SEARCH_LIMIT);
    expect(catalog.DEEZER_MAX_SEARCH_LIMIT).toBe(DEEZER_MAX_SEARCH_LIMIT);
    expect(catalog.DEEZER_QUOTA_ERROR_CODE).toBe(DEEZER_QUOTA_ERROR_CODE);
    expect(catalog.DEEZER_DEFAULT_COOLDOWN_MS).toBe(5_000);
    expect(catalog.DEEZER_MIN_COOLDOWN_MS).toBe(1_000);
    expect(catalog.DEEZER_MAX_COOLDOWN_MS).toBe(60_000);
    expect(DEEZER_DEFAULT_COOLDOWN_MS).toBe(5_000);
    expect(DEEZER_MIN_COOLDOWN_MS).toBe(1_000);
    expect(DEEZER_MAX_COOLDOWN_MS).toBe(60_000);
    expect(catalog.DEEZER_ERROR_REASONS).toBe(DEEZER_ERROR_REASONS);
    expect(catalog.DEEZER_ERROR_REASONS).toContain('COOLDOWN_ACTIVE');
    expect(catalog.DEEZER_FETCH_TOKEN).toBe(DEEZER_FETCH_TOKEN);
    expect(catalog.DEEZER_BASE_URL_TOKEN).toBe(DEEZER_BASE_URL_TOKEN);
    expect(typeof DEEZER_NOW_TOKEN).toBe('symbol');
    expect(typeof DEEZER_RATE_LIMIT_OPTIONS_TOKEN).toBe('symbol');
    expect(catalog.DEEZER_NOW_TOKEN).toBe(DEEZER_NOW_TOKEN);
    expect(catalog.DEEZER_RATE_LIMIT_OPTIONS_TOKEN).toBe(DEEZER_RATE_LIMIT_OPTIONS_TOKEN);
  });

  describe('global semaphore concurrency and external AbortSignal', () => {
    it('CA-3: shares config.catalogConcurrency limit across concurrent searchTracks calls on the same instance', async () => {
      const deferreds: Array<Deferred<Response>> = [];
      let inFlight = 0;
      let maxInFlight = 0;

      const fetchFn = vi.fn<FetchLike>(() => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise.finally(() => {
          inFlight -= 1;
        });
      });

      const client = new DeezerClient(createConfig(5000, 2), fetchFn);

      const batchA = [
        client.searchTracks({ artist: 'Artist A1', title: 'Track 1' }),
        client.searchTracks({ artist: 'Artist A2', title: 'Track 2' }),
        client.searchTracks({ artist: 'Artist A3', title: 'Track 3' }),
      ];
      const batchB = [
        client.searchTracks({ artist: 'Artist B1', title: 'Track 4' }),
        client.searchTracks({ artist: 'Artist B2', title: 'Track 5' }),
        client.searchTracks({ artist: 'Artist B3', title: 'Track 6' }),
      ];
      const allPending = Promise.all([...batchA, ...batchB]);

      await flushMicrotasks();
      expect(inFlight).toBe(2);
      expect(maxInFlight).toBe(2);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      deferreds[0]!.resolve(createJsonResponse({ data: [] }));
      deferreds[1]!.resolve(createJsonResponse({ data: [] }));
      await vi.waitFor(() => {
        expect(fetchFn).toHaveBeenCalledTimes(4);
      });
      expect(inFlight).toBe(2);
      expect(maxInFlight).toBe(2);

      deferreds[2]!.resolve(createJsonResponse({ data: [] }));
      deferreds[3]!.resolve(createJsonResponse({ data: [] }));
      await vi.waitFor(() => {
        expect(fetchFn).toHaveBeenCalledTimes(6);
      });
      expect(inFlight).toBe(2);
      expect(maxInFlight).toBe(2);

      deferreds[4]!.resolve(createJsonResponse({ data: [] }));
      deferreds[5]!.resolve(createJsonResponse({ data: [] }));

      const results = await allPending;
      expect(results).toHaveLength(6);
      expect(maxInFlight).toBe(2);
      expect(inFlight).toBe(0);
    });

    it('CA-1: rejects immediately with AbortError without calling fetch when options.signal is already aborted', async () => {
      vi.useFakeTimers();
      const fetchFn = vi.fn<FetchLike>();
      const client = new DeezerClient(createConfig(5000, 2), fetchFn);
      const externalController = new AbortController();
      externalController.abort();

      const error = await captureRejectedError(
        client.searchTracks(
          { artist: 'Daft Punk', title: 'Veridis Quo' },
          { signal: externalController.signal },
        ),
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('AbortError');
      expect(error).not.toBeInstanceOf(DeezerClientError);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: removes queued call cleanly and rejects with AbortError when options.signal aborts while waiting in semaphore', async () => {
      vi.useFakeTimers();
      const deferreds: Array<Deferred<Response>> = [];
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise;
      });
      const client = new DeezerClient(createConfig(5000, 1), fetchFn);

      const firstPromise = client.searchTracks({ artist: 'Artist 1', title: 'Track 1' });
      const secondController = new AbortController();
      const removeListenerSpy = vi.spyOn(secondController.signal, 'removeEventListener');
      const secondPromise = captureRejectedError(
        client.searchTracks(
          { artist: 'Artist 2', title: 'Track 2' },
          { signal: secondController.signal },
        ),
      );
      const thirdPromise = client.searchTracks({ artist: 'Artist 3', title: 'Track 3' });

      await flushMicrotasks();
      expect(fetchFn).toHaveBeenCalledTimes(1);

      secondController.abort();
      const secondError = await secondPromise;

      expect(secondError).toBeInstanceOf(Error);
      expect((secondError as Error).name).toBe('AbortError');
      expect(secondError).not.toBeInstanceOf(DeezerClientError);
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(fetchFn).toHaveBeenCalledTimes(1);

      deferreds[0]!.resolve(createJsonResponse({ data: [] }));
      await firstPromise;
      await flushMicrotasks();
      expect(fetchFn).toHaveBeenCalledTimes(2);

      deferreds[1]!.resolve(createJsonResponse({ data: [createRawTrack()] }));
      const thirdTracks = await thirdPromise;
      expect(thirdTracks).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: aborts in-flight fetch, throws AbortError, clears timer and listener, and frees slot when options.signal aborts mid-request', async () => {
      vi.useFakeTimers();
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const { fetchFn, getSignal } = createAbortableFetch();
      const client = new DeezerClient(createConfig(5000, 1), fetchFn);

      const externalController = new AbortController();
      const removeListenerSpy = vi.spyOn(externalController.signal, 'removeEventListener');
      const errorPromise = captureRejectedError(
        client.searchTracks(
          { artist: 'Daft Punk', title: 'One More Time' },
          { signal: externalController.signal },
        ),
      );

      await flushMicrotasks();
      expect(getSignal()?.aborted).toBe(false);

      externalController.abort();
      const error = await errorPromise;

      expect(getSignal()?.aborted).toBe(true);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('AbortError');
      expect(error).not.toBeInstanceOf(DeezerClientError);
      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);

      fetchFn.mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
      const recovered = await client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' });
      expect(recovered).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-1: cleans up external signal abort listener after a successful searchTracks response', async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(createJsonResponse({ data: [] }));
      const client = new DeezerClient(createConfig(5000, 2), fetchFn);
      const externalController = new AbortController();
      const removeListenerSpy = vi.spyOn(externalController.signal, 'removeEventListener');

      await client.searchTracks(
        { artist: 'Daft Punk', title: 'Voyager' },
        { signal: externalController.signal },
      );

      expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('CA-2: starts individual timeout timer only after acquiring semaphore slot and frees slot on timeout', async () => {
      vi.useFakeTimers();
      const deferreds: Array<{ signal: AbortSignal | null | undefined; done: Deferred<Response> }> =
        [];
      const fetchFn = vi.fn<FetchLike>((_input, init) => {
        const done = createDeferred<Response>();
        deferreds.push({ signal: init?.signal, done });
        init?.signal?.addEventListener(
          'abort',
          () => done.reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true },
        );
        return done.promise;
      });
      const client = new DeezerClient(createConfig(1200, 1), fetchFn);

      const firstPromise = captureRejectedError(
        client.searchTracks({ artist: 'Artist 1', title: 'Track 1' }),
      );
      let secondSettled = false;
      const secondPromise = captureRejectedError(
        client.searchTracks({ artist: 'Artist 2', title: 'Track 2' }, { timeoutMs: 500 }),
      ).finally(() => {
        secondSettled = true;
      });
      const thirdPromise = client.searchTracks(
        { artist: 'Artist 3', title: 'Track 3' },
        { timeoutMs: 5000 },
      );

      await flushMicrotasks();
      expect(fetchFn).toHaveBeenCalledTimes(1);

      // El tiempo en cola no debe disparar TIMEOUT local antes de iniciar fetch.
      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();
      expect(secondSettled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(deferreds[0]?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(700);
      const firstError = await firstPromise;
      expect(firstError).toBeInstanceOf(DeezerClientError);
      expect((firstError as DeezerClientError).reason).toBe('TIMEOUT');
      expect(deferreds[0]?.signal?.aborted).toBe(true);

      await flushMicrotasks();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(secondSettled).toBe(false);

      // El timeout individual de Artist 2 corre recién desde que adquirió el slot (t=1200ms).
      await vi.advanceTimersByTimeAsync(499);
      await flushMicrotasks();
      expect(deferreds[1]?.signal?.aborted).toBe(false);
      expect(secondSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const secondError = await secondPromise;
      expect(secondError).toBeInstanceOf(DeezerClientError);
      expect((secondError as DeezerClientError).reason).toBe('TIMEOUT');
      expect(deferreds[1]?.signal?.aborted).toBe(true);

      await flushMicrotasks();
      expect(fetchFn).toHaveBeenCalledTimes(3);

      deferreds[2]!.done.resolve(createJsonResponse({ data: [createRawTrack()] }));
      const thirdTracks = await thirdPromise;
      expect(thirdTracks).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('parseRetryAfterMs', () => {
    const baseOptions = {
      now: Date.UTC(2026, 11, 26, 16, 0, 0),
      fallbackMs: 5_000,
      minMs: 1_000,
      maxMs: 60_000,
    };

    it('CA-4: parses non-negative integer seconds and clamps to [minMs, maxMs]', () => {
      expect(parseRetryAfterMs('12', baseOptions)).toBe(12_000);
      expect(parseRetryAfterMs('  7  ', baseOptions)).toBe(7_000);
      expect(parseRetryAfterMs('0', baseOptions)).toBe(1_000);
      expect(parseRetryAfterMs('999999', baseOptions)).toBe(60_000);
    });

    it('CA-4: parses valid future HTTP-date and clamps to [minMs, maxMs]', () => {
      const eightSecLater = new Date(baseOptions.now + 8_000).toUTCString();
      expect(parseRetryAfterMs(eightSecLater, baseOptions)).toBe(8_000);

      const twoMinLater = new Date(baseOptions.now + 120_000).toUTCString();
      expect(parseRetryAfterMs(twoMinLater, baseOptions)).toBe(60_000);

      const halfSecondOptions = {
        ...baseOptions,
        now: baseOptions.now + 500,
      };
      const halfSecondLater = new Date(baseOptions.now + 1_000).toUTCString();
      expect(parseRetryAfterMs(halfSecondLater, halfSecondOptions)).toBe(1_000);
    });

    it('CA-4: returns fallbackMs for missing, empty, negative, malformed, or past headers', () => {
      const invalidValues: Array<string | null | undefined> = [
        null,
        undefined,
        '',
        '   ',
        '-5',
        '12.5',
        'abc',
        '2026-12-26T16:05:00Z',
        new Date(baseOptions.now - 5_000).toUTCString(),
        new Date(baseOptions.now).toUTCString(),
      ];

      for (const value of invalidValues) {
        expect(parseRetryAfterMs(value, baseOptions)).toBe(baseOptions.fallbackMs);
      }
    });
  });

  describe('shared cooldown and Retry-After', () => {
    it('CA-4: activates cooldown on HTTP 429 honoring Retry-After seconds and resumes after expiry', async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse('12'))
        .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
      const { client, advanceBy, close } = await createClientWithClock({ fetchFn });

      try {
        expect(client.isCooldownActive()).toBe(false);
        expect(client.getCooldownRemainingMs()).toBe(0);

        const firstError = await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'Digital Love' }),
        );
        expect(firstError).toBeInstanceOf(DeezerClientError);
        expect((firstError as DeezerClientError).reason).toBe('RATE_LIMITED');
        expect((firstError as DeezerClientError).statusCode).toBe(429);
        expect(client.isCooldownActive()).toBe(true);
        expect(client.getCooldownRemainingMs()).toBe(12_000);

        advanceBy(11_999);
        expect(client.isCooldownActive()).toBe(true);
        expect(client.getCooldownRemainingMs()).toBe(1);

        const blockedError = await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'Voyager' }),
        );
        expect(blockedError).toBeInstanceOf(DeezerClientError);
        expect((blockedError as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(fetchFn).toHaveBeenCalledTimes(1);

        advanceBy(1);
        expect(client.isCooldownActive()).toBe(false);
        expect(client.getCooldownRemainingMs()).toBe(0);

        const tracks = await client.searchTracks({ artist: 'Daft Punk', title: 'Voyager' });
        expect(tracks).toHaveLength(1);
        expect(fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        await close();
      }
    });

    it('CA-4: activates cooldown on HTTP 429 honoring valid future HTTP-date Retry-After', async () => {
      const initialNow = Date.UTC(2026, 11, 26, 16, 0, 0);
      const retryAtHeader = new Date(initialNow + 8_000).toUTCString();
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse(retryAtHeader))
        .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
      const { client, advanceBy, close } = await createClientWithClock({ fetchFn, initialNow });

      try {
        const firstError = await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'Aerodynamic' }),
        );
        expect((firstError as DeezerClientError).reason).toBe('RATE_LIMITED');
        expect(client.getCooldownRemainingMs()).toBe(8_000);

        advanceBy(7_999);
        const blockedError = await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'One More Time' }),
        );
        expect(blockedError).toBeInstanceOf(DeezerClientError);
        expect((blockedError as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(fetchFn).toHaveBeenCalledTimes(1);

        advanceBy(1);
        const tracks = await client.searchTracks({ artist: 'Daft Punk', title: 'One More Time' });
        expect(tracks).toHaveLength(1);
        expect(fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        await close();
      }
    });

    it('CA-4: uses default cooldown when Retry-After is missing or invalid and honors DEEZER_RATE_LIMIT_OPTIONS_TOKEN', async () => {
      const defaultFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse())
        .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
      const defaultSetup = await createClientWithClock({ fetchFn: defaultFetch });

      try {
        await captureRejectedError(
          defaultSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(defaultSetup.client.getCooldownRemainingMs()).toBe(DEEZER_DEFAULT_COOLDOWN_MS);

        defaultSetup.advanceBy(DEEZER_DEFAULT_COOLDOWN_MS - 1);
        const blocked = await captureRejectedError(
          defaultSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect((blocked as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(defaultFetch).toHaveBeenCalledTimes(1);

        defaultSetup.advanceBy(1);
        expect(
          await defaultSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        ).toHaveLength(1);
        expect(defaultFetch).toHaveBeenCalledTimes(2);
      } finally {
        await defaultSetup.close();
      }

      const initialNow = Date.UTC(2026, 11, 26, 16, 0, 0);
      const invalidHeaders = ['-5', 'not-a-date', new Date(initialNow - 10_000).toUTCString()];
      for (const invalidHeader of invalidHeaders) {
        const customFetch = vi
          .fn<FetchLike>()
          .mockResolvedValueOnce(createRateLimitedResponse(invalidHeader))
          .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
        const customSetup = await createClientWithClock({
          fetchFn: customFetch,
          initialNow,
          rateLimitOptions: {
            defaultCooldownMs: 3_500,
            minCooldownMs: 1_000,
            maxCooldownMs: 10_000,
          },
        });

        try {
          await captureRejectedError(
            customSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
          );
          expect(customSetup.client.getCooldownRemainingMs()).toBe(3_500);

          customSetup.advanceBy(3_500);
          expect(
            await customSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
          ).toHaveLength(1);
          expect(customFetch).toHaveBeenCalledTimes(2);
        } finally {
          await customSetup.close();
        }
      }
    });

    it('CA-4: clamps extreme Retry-After values to [minCooldownMs, maxCooldownMs]', async () => {
      const zeroFetch = vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse('0'));
      const zeroSetup = await createClientWithClock({ fetchFn: zeroFetch });
      try {
        await captureRejectedError(
          zeroSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(zeroSetup.client.getCooldownRemainingMs()).toBe(DEEZER_MIN_COOLDOWN_MS);
      } finally {
        await zeroSetup.close();
      }

      const hugeFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse('999999'));
      const hugeSetup = await createClientWithClock({ fetchFn: hugeFetch });
      try {
        await captureRejectedError(
          hugeSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(hugeSetup.client.getCooldownRemainingMs()).toBe(DEEZER_MAX_COOLDOWN_MS);
      } finally {
        await hugeSetup.close();
      }

      const customMinFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse('1'));
      const customMinSetup = await createClientWithClock({
        fetchFn: customMinFetch,
        rateLimitOptions: {
          defaultCooldownMs: 4_000,
          minCooldownMs: 2_000,
          maxCooldownMs: 7_000,
        },
      });
      try {
        await captureRejectedError(
          customMinSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(customMinSetup.client.getCooldownRemainingMs()).toBe(2_000);
      } finally {
        await customMinSetup.close();
      }

      const customMaxFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createRateLimitedResponse('30'));
      const customMaxSetup = await createClientWithClock({
        fetchFn: customMaxFetch,
        rateLimitOptions: {
          defaultCooldownMs: 4_000,
          minCooldownMs: 2_000,
          maxCooldownMs: 7_000,
        },
      });
      try {
        await captureRejectedError(
          customMaxSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(customMaxSetup.client.getCooldownRemainingMs()).toBe(7_000);
      } finally {
        await customMaxSetup.close();
      }
    });

    it('CA-4: clamps defaultCooldownMs into [minCooldownMs, maxCooldownMs]', async () => {
      const belowMinFetch = vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse());
      const belowMinSetup = await createClientWithClock({
        fetchFn: belowMinFetch,
        rateLimitOptions: {
          defaultCooldownMs: 500,
          minCooldownMs: 2_000,
          maxCooldownMs: 7_000,
        },
      });
      try {
        await captureRejectedError(
          belowMinSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(belowMinSetup.client.getCooldownRemainingMs()).toBe(2_000);
      } finally {
        await belowMinSetup.close();
      }

      const aboveMaxFetch = vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse());
      const aboveMaxSetup = await createClientWithClock({
        fetchFn: aboveMaxFetch,
        rateLimitOptions: {
          defaultCooldownMs: 15_000,
          minCooldownMs: 2_000,
          maxCooldownMs: 7_000,
        },
      });
      try {
        await captureRejectedError(
          aboveMaxSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' }),
        );
        expect(aboveMaxSetup.client.getCooldownRemainingMs()).toBe(7_000);
      } finally {
        await aboveMaxSetup.close();
      }
    });

    it('CA-4: activates cooldown on Deezer quota payload (code: 4) with default or Retry-After header', async () => {
      const defaultQuotaFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(
          createJsonResponse({
            error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 },
          }),
        )
        .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
      const defaultSetup = await createClientWithClock({ fetchFn: defaultQuotaFetch });

      try {
        const quotaError = await captureRejectedError(
          defaultSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Superheroes' }),
        );
        expect(quotaError).toBeInstanceOf(DeezerClientError);
        expect((quotaError as DeezerClientError).reason).toBe('RATE_LIMITED');
        expect((quotaError as DeezerClientError).deezerCode).toBe(DEEZER_QUOTA_ERROR_CODE);
        expect(defaultSetup.client.isCooldownActive()).toBe(true);
        expect(defaultSetup.client.getCooldownRemainingMs()).toBe(DEEZER_DEFAULT_COOLDOWN_MS);

        const blocked = await captureRejectedError(
          defaultSetup.client.searchTracks({ artist: 'Daft Punk', title: 'High Life' }),
        );
        expect(blocked).toBeInstanceOf(DeezerClientError);
        expect((blocked as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(defaultQuotaFetch).toHaveBeenCalledTimes(1);

        defaultSetup.advanceBy(DEEZER_DEFAULT_COOLDOWN_MS);
        const tracks = await defaultSetup.client.searchTracks({
          artist: 'Daft Punk',
          title: 'High Life',
        });
        expect(tracks).toHaveLength(1);
        expect(defaultQuotaFetch).toHaveBeenCalledTimes(2);
      } finally {
        await defaultSetup.close();
      }

      const headerQuotaFetch = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(
          createJsonResponse(
            { error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 } },
            200,
            { 'Retry-After': '9' },
          ),
        );
      const headerSetup = await createClientWithClock({ fetchFn: headerQuotaFetch });
      try {
        await captureRejectedError(
          headerSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Superheroes' }),
        );
        expect(headerSetup.client.getCooldownRemainingMs()).toBe(9_000);
      } finally {
        await headerSetup.close();
      }
    });

    it('CA-4: keeps the longest active cooldown when concurrent HTTP 429 responses arrive', async () => {
      const deferreds: Array<Deferred<Response>> = [];
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise;
      });
      const { client, advanceBy, close } = await createClientWithClock({
        fetchFn,
        catalogConcurrency: 2,
      });

      try {
        const firstPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 1', title: 'Track 1' }),
        );
        const secondPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 2', title: 'Track 2' }),
        );
        await flushMicrotasks();
        expect(fetchFn).toHaveBeenCalledTimes(2);

        deferreds[0]!.resolve(createRateLimitedResponse('20'));
        await firstPromise;
        expect(client.getCooldownRemainingMs()).toBe(20_000);

        deferreds[1]!.resolve(createRateLimitedResponse('3'));
        await secondPromise;
        expect(client.getCooldownRemainingMs()).toBe(20_000);

        advanceBy(19_999);
        expect(client.isCooldownActive()).toBe(true);
        advanceBy(1);
        expect(client.isCooldownActive()).toBe(false);
      } finally {
        await close();
      }
    });

    it('CA-4: rejects queued semaphore calls immediately with COOLDOWN_ACTIVE without calling fetchFn on HTTP 429', async () => {
      const deferreds: Array<Deferred<Response>> = [];
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise;
      });
      const { client, advanceBy, close } = await createClientWithClock({
        fetchFn,
        catalogConcurrency: 1,
      });

      try {
        const firstPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 1', title: 'Track 1' }),
        );
        const secondPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 2', title: 'Track 2' }),
        );
        const thirdPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 3', title: 'Track 3' }),
        );
        await flushMicrotasks();
        expect(fetchFn).toHaveBeenCalledTimes(1);

        deferreds[0]!.resolve(createRateLimitedResponse('6'));
        const [firstError, secondError, thirdError] = await Promise.all([
          firstPromise,
          secondPromise,
          thirdPromise,
        ]);

        expect((firstError as DeezerClientError).reason).toBe('RATE_LIMITED');
        expect(secondError).toBeInstanceOf(DeezerClientError);
        expect((secondError as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(thirdError).toBeInstanceOf(DeezerClientError);
        expect((thirdError as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(fetchFn).toHaveBeenCalledTimes(1);

        advanceBy(6_000);
        const recoveredPromise = client.searchTracks({ artist: 'Artist 4', title: 'Track 4' });
        await flushMicrotasks();
        expect(fetchFn).toHaveBeenCalledTimes(2);
        deferreds[1]!.resolve(createJsonResponse({ data: [createRawTrack()] }));
        expect(await recoveredPromise).toHaveLength(1);
      } finally {
        await close();
      }
    });

    it('CA-4: rejects queued semaphore calls immediately with COOLDOWN_ACTIVE on Deezer quota payload (code: 4)', async () => {
      const deferreds: Array<Deferred<Response>> = [];
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise;
      });
      const { client, close } = await createClientWithClock({
        fetchFn,
        catalogConcurrency: 1,
      });

      try {
        const firstPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 1', title: 'Track 1' }),
        );
        const secondPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 2', title: 'Track 2' }),
        );
        await flushMicrotasks();
        expect(fetchFn).toHaveBeenCalledTimes(1);

        deferreds[0]!.resolve(
          createJsonResponse({
            error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 },
          }),
        );
        const [firstError, secondError] = await Promise.all([firstPromise, secondPromise]);

        expect((firstError as DeezerClientError).reason).toBe('RATE_LIMITED');
        expect((firstError as DeezerClientError).deezerCode).toBe(4);
        expect(secondError).toBeInstanceOf(DeezerClientError);
        expect((secondError as DeezerClientError).reason).toBe('COOLDOWN_ACTIVE');
        expect(fetchFn).toHaveBeenCalledTimes(1);
      } finally {
        await close();
      }
    });

    it('CA-4: does not activate cooldown for isolated HTTP, API, network, invalid response, or timeout errors', async () => {
      const errorCases: Array<{
        label: string;
        expectedReason: DeezerClientError['reason'];
        mockResponse: () => Promise<Response>;
      }> = [
        {
          label: 'HTTP 404',
          expectedReason: 'HTTP_ERROR',
          mockResponse: () => Promise.resolve(new Response('not found', { status: 404 })),
        },
        {
          label: 'HTTP 500',
          expectedReason: 'HTTP_ERROR',
          mockResponse: () => Promise.resolve(new Response('server error', { status: 500 })),
        },
        {
          label: 'HTTP 502',
          expectedReason: 'HTTP_ERROR',
          mockResponse: () => Promise.resolve(new Response('bad gateway', { status: 502 })),
        },
        {
          label: 'HTTP 503',
          expectedReason: 'HTTP_ERROR',
          mockResponse: () => Promise.resolve(new Response('unavailable', { status: 503 })),
        },
        {
          label: 'API_ERROR with code !== 4',
          expectedReason: 'API_ERROR',
          mockResponse: () =>
            Promise.resolve(
              createJsonResponse({
                error: { type: 'ParameterException', message: 'Invalid query', code: 100 },
              }),
            ),
        },
        {
          label: 'NETWORK_ERROR',
          expectedReason: 'NETWORK_ERROR',
          mockResponse: () => Promise.reject(new TypeError('fetch failed')),
        },
        {
          label: 'INVALID_RESPONSE (malformed JSON)',
          expectedReason: 'INVALID_RESPONSE',
          mockResponse: () =>
            Promise.resolve(
              new Response('not-json{', {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            ),
        },
        {
          label: 'INVALID_RESPONSE (unexpected envelope)',
          expectedReason: 'INVALID_RESPONSE',
          mockResponse: () => Promise.resolve(createJsonResponse({ unexpected: true })),
        },
      ];

      for (const testCase of errorCases) {
        const fetchFn = vi
          .fn<FetchLike>()
          .mockImplementationOnce(() => testCase.mockResponse())
          .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
        const { client, close } = await createClientWithClock({ fetchFn });

        try {
          const error = await captureRejectedError(
            client.searchTracks({ artist: 'Daft Punk', title: testCase.label }),
          );
          expect(error).toBeInstanceOf(DeezerClientError);
          expect((error as DeezerClientError).reason).toBe(testCase.expectedReason);
          expect(client.isCooldownActive()).toBe(false);
          expect(client.getCooldownRemainingMs()).toBe(0);

          const recovered = await client.searchTracks({ artist: 'Daft Punk', title: 'Discovery' });
          expect(recovered).toHaveLength(1);
          expect(fetchFn).toHaveBeenCalledTimes(2);
        } finally {
          await close();
        }
      }

      vi.useFakeTimers();
      const abortable = createAbortableFetch();
      const timeoutSetup = await createClientWithClock({
        fetchFn: abortable.fetchFn,
        httpTimeoutMs: 1_000,
      });
      try {
        const timeoutPromise = captureRejectedError(
          timeoutSetup.client.searchTracks({ artist: 'Daft Punk', title: 'Timeout' }),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        const timeoutError = await timeoutPromise;
        expect(timeoutError).toBeInstanceOf(DeezerClientError);
        expect((timeoutError as DeezerClientError).reason).toBe('TIMEOUT');
        expect(timeoutSetup.client.isCooldownActive()).toBe(false);
        expect(timeoutSetup.client.getCooldownRemainingMs()).toBe(0);

        abortable.fetchFn.mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack()] }));
        const recovered = await timeoutSetup.client.searchTracks({
          artist: 'Daft Punk',
          title: 'Discovery',
        });
        expect(recovered).toHaveLength(1);
        expect(abortable.fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        await timeoutSetup.close();
      }
    });

    it('CA-4: does not extend an active cooldown when an in-flight request fails with an isolated error', async () => {
      const deferreds: Array<Deferred<Response>> = [];
      const fetchFn = vi.fn<FetchLike>(() => {
        const deferred = createDeferred<Response>();
        deferreds.push(deferred);
        return deferred.promise;
      });
      const { client, close } = await createClientWithClock({
        fetchFn,
        catalogConcurrency: 2,
      });

      try {
        const firstPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 1', title: 'Track 1' }),
        );
        const secondPromise = captureRejectedError(
          client.searchTracks({ artist: 'Artist 2', title: 'Track 2' }),
        );
        await flushMicrotasks();

        deferreds[0]!.resolve(createRateLimitedResponse('10'));
        await firstPromise;
        expect(client.getCooldownRemainingMs()).toBe(10_000);

        deferreds[1]!.resolve(
          new Response('server error', { status: 500, headers: { 'Retry-After': '60' } }),
        );
        const secondError = await secondPromise;
        expect((secondError as DeezerClientError).reason).toBe('HTTP_ERROR');
        expect(client.getCooldownRemainingMs()).toBe(10_000);
      } finally {
        await close();
      }
    });

    it('CA-4: throws AbortError before checking active cooldown when options.signal is already aborted', async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValueOnce(createRateLimitedResponse('10'));
      const { client, close } = await createClientWithClock({ fetchFn });

      try {
        await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'Digital Love' }),
        );
        expect(client.isCooldownActive()).toBe(true);

        const controller = new AbortController();
        controller.abort();
        const error = await captureRejectedError(
          client.searchTracks(
            { artist: 'Daft Punk', title: 'Voyager' },
            { signal: controller.signal },
          ),
        );
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('AbortError');
        expect(error).not.toBeInstanceOf(DeezerClientError);
        expect(fetchFn).toHaveBeenCalledTimes(1);
      } finally {
        await close();
      }
    });
  });

  describe('CA-1: invalid item counting and all-invalid payload rejection', () => {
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

    it('CA-1: re-exports parseDeezerSearchResponseWithStats from src/catalog/index.ts', () => {
      expect(typeof catalog.parseDeezerSearchResponseWithStats).toBe('function');
      expect(catalog.parseDeezerSearchResponseWithStats).toBe(parseDeezerSearchResponseWithStats);
    });

    it('CA-1: keeps valid tracks on mixed payloads, records invalid_output with exact count, and logs INVALID_RESPONSE_ITEMS without leaking payloads', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
        createJsonResponse({
          data: [
            createRawTrack({ id: 501, title: 'Valid Track' }),
            { id: 0, title: 'RAW_ITEM_SECRET_MARKER' },
            null,
            'corrupt-entry',
          ],
        }),
      );
      const moduleRef = await Test.createTestingModule({
        providers: [
          DeezerClient,
          { provide: AppConfigService, useValue: createConfig() },
          { provide: DEEZER_FETCH_TOKEN, useValue: fetchFn },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      try {
        const client = moduleRef.get(DeezerClient);
        const tracks = await runWithRequestContext({ requestId: 'req-deezer-mixed' }, () =>
          client.searchTracks({ artist: 'Daft Punk', title: 'Valid Track' }),
        );

        expect(tracks.map((track) => track.deezerTrackId)).toEqual(['501']);
        expect(metrics.snapshot().degradations).toEqual([
          {
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'invalid_output',
            count: 3,
          },
        ]);

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const rawLog =
          typeof warnSpy.mock.calls[0]?.[0] === 'string' ? warnSpy.mock.calls[0][0] : '';
        expect(rawLog).not.toContain('RAW_ITEM_SECRET_MARKER');
        expect(rawLog).not.toContain('corrupt-entry');
        const parsed = JSON.parse(rawLog) as Record<string, unknown>;
        for (const key of Object.keys(parsed)) {
          expect(ALLOWED_INVALID_LOG_KEYS.has(key)).toBe(true);
        }
        expect(parsed).toEqual({
          event: 'provider_degradation',
          requestId: 'req-deezer-mixed',
          stage: 'resolve_catalog',
          provider: 'deezer',
          code: 'INVALID_RESPONSE_ITEMS',
          count: 3,
        });
      } finally {
        await moduleRef.close();
      }
    });

    it('CA-1: does not record invalid_output or emit INVALID_RESPONSE_ITEMS when data is empty or all items are valid', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(createJsonResponse({ data: [] }))
        .mockResolvedValueOnce(createJsonResponse({ data: [createRawTrack({ id: 601 })] }));
      const moduleRef = await Test.createTestingModule({
        providers: [
          DeezerClient,
          { provide: AppConfigService, useValue: createConfig() },
          { provide: DEEZER_FETCH_TOKEN, useValue: fetchFn },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      try {
        const client = moduleRef.get(DeezerClient);
        expect(await client.searchTracks({ artist: 'Empty', title: 'Track' })).toEqual([]);
        expect(await client.searchTracks({ artist: 'Valid', title: 'Track' })).toHaveLength(1);
        expect(metrics.snapshot().degradations).toEqual([]);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });

    it('CA-1: throws DeezerClientError(INVALID_RESPONSE) without activating cooldown or logging discarded items when non-empty data has only invalid items', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const metrics = new PipelineMetricsRegistry();
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
        createJsonResponse({
          data: [{ broken: 'ALL_INVALID_SECRET' }, null],
        }),
      );
      const moduleRef = await Test.createTestingModule({
        providers: [
          DeezerClient,
          { provide: AppConfigService, useValue: createConfig() },
          { provide: DEEZER_FETCH_TOKEN, useValue: fetchFn },
          { provide: PIPELINE_METRICS_TOKEN, useValue: metrics },
        ],
      }).compile();

      try {
        const client = moduleRef.get(DeezerClient);
        const error = await captureRejectedError(
          client.searchTracks({ artist: 'Daft Punk', title: 'Corrupt Batch' }),
        );

        expect(error).toBeInstanceOf(DeezerClientError);
        expect((error as DeezerClientError).reason).toBe('INVALID_RESPONSE');
        expect((error as DeezerClientError).message).not.toContain('ALL_INVALID_SECRET');
        expect(client.isCooldownActive()).toBe(false);
        expect(metrics.snapshot().degradations).toEqual([]);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        await moduleRef.close();
      }
    });
  });
});
