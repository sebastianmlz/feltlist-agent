import { request as httpRequest } from 'node:http';
import { Global, type INestApplication, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { describe, expect, it, vi } from 'vitest';
import {
  LLM_PROVIDER_TOKEN,
  type FillGapsOutput,
  type LlmProvider,
  type LlmStructuredRequest,
  type PlanAndProposeOutput,
  type ProposedTrack,
} from '@/agent';
import { AppModule } from '@/app.module';
import {
  DEEZER_FETCH_TOKEN,
  ITUNES_FETCH_TOKEN,
  ITUNES_NOW_TOKEN,
  type FetchLike,
  type NowLike,
} from '@/catalog';
import { REQUEST_ID_HEADER } from '@/common';
import { APP_ENV_TOKEN, parseEnv } from '@/config';

interface TrackFixture {
  id: number;
  artist: string;
  title: string;
  preview: string | null;
  cover: string | null;
}

interface ResilienceTestAppOptions {
  envOverrides?: Record<string, string | undefined>;
  llmProvider: LlmProvider;
  deezerFetch: FetchLike;
  itunesFetch: FetchLike;
  itunesNow?: NowLike;
}

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createDeezerRawTrack(track: TrackFixture) {
  return {
    id: track.id,
    isrc: `USRC1760${String(track.id).padStart(4, '0')}`,
    title: track.title,
    artist: { name: track.artist },
    album: {
      title: `${track.title} Album`,
      cover_xl: track.cover,
    },
    duration: 200,
    rank: 400_000,
    explicit_lyrics: false,
    preview: track.preview,
    link: `https://www.deezer.com/track/${track.id}`,
  };
}

function createPlanOutput(
  tracks: readonly Pick<TrackFixture, 'artist' | 'title'>[],
  targetTrackCount: number,
): PlanAndProposeOutput {
  const proposedTracks: ProposedTrack[] = tracks.map(({ artist, title }) => ({
    artist,
    title,
    reason: `Matches the requested vibe (${title}).`,
  }));

  return {
    title: 'Resilience Test Playlist',
    moodSummary: 'Steady focus beats for offline resilience testing.',
    constraints: {
      targetTrackCount,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill'],
    },
    proposedTracks,
  };
}

function createItunesRawTrack(
  track: Pick<TrackFixture, 'id' | 'artist' | 'title'>,
  previewUrl: string,
) {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: track.id + 10_000,
    trackName: track.title,
    artistName: track.artist,
    collectionName: `${track.title} Album`,
    trackTimeMillis: 200_000,
    trackExplicitness: 'notExplicit',
    previewUrl,
    artworkUrl100: `https://is1-ssl.mzstatic.com/image/thumb/Music/${track.id}/100x100bb.jpg`,
    trackViewUrl: `https://music.apple.com/us/album/${track.id}`,
  };
}

function createFillGapsOutput(
  tracks: readonly Pick<TrackFixture, 'artist' | 'title'>[],
): FillGapsOutput {
  return {
    proposedTracks: tracks.map(({ artist, title }) => ({
      artist,
      title,
      reason: `Fills gap with matching vibe (${title}).`,
    })),
  };
}

function waitForAbort(signal: AbortSignal, timeoutMs = 3_000): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error(`Signal was not aborted within ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hangUntilAborted(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function createResilienceApp(
  options: ResilienceTestAppOptions,
): Promise<INestApplication<App>> {
  const {
    envOverrides = {},
    llmProvider,
    deezerFetch,
    itunesFetch,
    itunesNow = Date.now,
  } = options;

  @Global()
  @Module({
    providers: [
      { provide: DEEZER_FETCH_TOKEN, useValue: deezerFetch },
      { provide: ITUNES_FETCH_TOKEN, useValue: itunesFetch },
      { provide: ITUNES_NOW_TOKEN, useValue: itunesNow },
    ],
    exports: [DEEZER_FETCH_TOKEN, ITUNES_FETCH_TOKEN, ITUNES_NOW_TOKEN],
  })
  class OfflineCatalogOverridesModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [OfflineCatalogOverridesModule, AppModule],
  })
    .overrideProvider(APP_ENV_TOKEN)
    .useValue(
      parseEnv({
        NODE_ENV: 'test',
        RATE_LIMIT_MAX: '100',
        ...envOverrides,
      }),
    )
    .overrideProvider(LLM_PROVIDER_TOKEN)
    .useValue(llmProvider)
    .compile();

  const app = moduleRef.createNestApplication<INestApplication<App>>();
  await app.init();
  return app;
}

describe('Resilience & Timeouts (e2e)', () => {
  it('CA-1: returns 504 REQUEST_TIMEOUT and aborts LLM signal when Gemini exceeds REQUEST_TIMEOUT_MS', async () => {
    let capturedSignal: AbortSignal | undefined;
    const deezerFetch = vi.fn<FetchLike>();
    const itunesFetch = vi.fn<FetchLike>();
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        capturedSignal = req.signal;
        return hangUntilAborted(req.signal);
      }),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '1000',
        HTTP_TIMEOUT_MS: '5000',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-timeout-llm')
        .send({ prompt: 'calm ambient music for deep focus' })
        .expect(504);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-timeout-llm');
      expect(response.body).toEqual({
        error: {
          code: 'REQUEST_TIMEOUT',
          message: expect.any(String) as string,
          requestId: 'trace-timeout-llm',
        },
      });
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(true);
      expect(deezerFetch).not.toHaveBeenCalled();
      expect(itunesFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-1: returns 504 REQUEST_TIMEOUT and aborts in-flight Deezer fetches when Deezer exceeds REQUEST_TIMEOUT_MS', async () => {
    const tracks: TrackFixture[] = [
      {
        id: 101,
        artist: 'Loft Tape',
        title: 'Midnight Desk',
        preview: 'https://cdns-preview.dzcdn.net/stream/101.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/101/250x250.jpg',
      },
      {
        id: 102,
        artist: 'Paper Clouds',
        title: 'Rain On Glass',
        preview: 'https://cdns-preview.dzcdn.net/stream/102.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/102/250x250.jpg',
      },
      {
        id: 103,
        artist: 'Velvet Echo',
        title: 'Soft Focus',
        preview: 'https://cdns-preview.dzcdn.net/stream/103.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/103/250x250.jpg',
      },
    ];

    const deezerSignals: AbortSignal[] = [];
    const deezerFetch = vi.fn<FetchLike>((_input, init) => {
      if (init?.signal) deezerSignals.push(init.signal);
      return hangUntilAborted(init?.signal ?? undefined);
    });
    const itunesFetch = vi.fn<FetchLike>();
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() =>
        Promise.resolve(createPlanOutput(tracks, tracks.length) as never),
      ),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '1000',
        HTTP_TIMEOUT_MS: '5000',
        CATALOG_CONCURRENCY: '3',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-timeout-deezer')
        .send({ prompt: 'calm ambient music for deep focus' })
        .expect(504);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-timeout-deezer');
      expect(response.body).toEqual({
        error: {
          code: 'REQUEST_TIMEOUT',
          message: expect.any(String) as string,
          requestId: 'trace-timeout-deezer',
        },
      });
      expect(deezerSignals.length).toBeGreaterThan(0);
      expect(deezerSignals.every((signal) => signal.aborted)).toBe(true);
      expect(itunesFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-2: degrades gracefully to 200 OK with previewSource "none" when partial Deezer searches and iTunes fallback time out', async () => {
    const tracks: TrackFixture[] = [
      {
        id: 201,
        artist: 'Loft Tape',
        title: 'Midnight Desk',
        preview: 'https://cdns-preview.dzcdn.net/stream/201.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/201/250x250.jpg',
      },
      {
        id: 202,
        artist: 'Paper Clouds',
        title: 'Rain On Glass',
        preview: null,
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/202/250x250.jpg',
      },
      {
        id: 203,
        artist: 'Slow Signal',
        title: 'Timeout Track',
        preview: 'https://cdns-preview.dzcdn.net/stream/203.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/203/250x250.jpg',
      },
      {
        id: 204,
        artist: 'Velvet Echo',
        title: 'Soft Focus',
        preview: 'https://cdns-preview.dzcdn.net/stream/204.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/204/250x250.jpg',
      },
    ];

    let deezerTimedOut = false;
    let itunesTimedOut = false;

    const deezerFetch = vi.fn<FetchLike>((input, init) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('q') ?? '';
      if (query.includes('Timeout Track')) {
        return hangUntilAborted(init?.signal ?? undefined).catch((err: unknown) => {
          deezerTimedOut = true;
          throw err;
        });
      }
      const match = tracks.find((track) => query === `${track.artist} ${track.title}`);
      return Promise.resolve(
        createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] }),
      );
    });

    const itunesFetch = vi.fn<FetchLike>((_input, init) =>
      hangUntilAborted(init?.signal ?? undefined).catch((err: unknown) => {
        itunesTimedOut = true;
        throw err;
      }),
    );

    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => Promise.resolve(createPlanOutput(tracks, 3) as never)),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '5000',
        HTTP_TIMEOUT_MS: '1000',
        CATALOG_CONCURRENCY: '4',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-degrade-partial')
        .send({ prompt: 'three mellow study tracks' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-degrade-partial');

      const body = response.body as {
        trackCount: number;
        tracks: {
          deezerTrackId: string;
          previewUrl: string | null;
          previewSource: string;
        }[];
        attribution: { providers: string[] };
      };

      expect(body.trackCount).toBe(3);
      expect(body.tracks).toHaveLength(3);
      expect(body.tracks.map((track) => track.deezerTrackId)).toEqual(['201', '202', '204']);

      const fallbackTrack = body.tracks.find((track) => track.deezerTrackId === '202');
      expect(fallbackTrack).toMatchObject({
        previewUrl: null,
        previewSource: 'none',
      });

      const deezerTracks = body.tracks.filter((track) => track.deezerTrackId !== '202');
      expect(deezerTracks.every((track) => track.previewSource === 'deezer')).toBe(true);
      expect(body.attribution.providers).toEqual(['deezer']);
      expect(deezerTimedOut).toBe(true);
      expect(itunesTimedOut).toBe(true);
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-3: enforces shared global CATALOG_CONCURRENCY=3 across 3 simultaneous POST /playlists/generate requests', async () => {
    const trackByQuery = new Map<string, TrackFixture>();
    const batches: TrackFixture[][] = [1, 2, 3].map((batchIndex) =>
      [1, 2, 3, 4].map((trackIndex) => {
        const id = batchIndex * 100 + trackIndex;
        const fixture: TrackFixture = {
          id,
          artist: `Artist ${batchIndex}-${trackIndex}`,
          title: `Track ${batchIndex}-${trackIndex}`,
          preview: `https://cdns-preview.dzcdn.net/stream/${id}.mp3`,
          cover: `https://e-cdns-images.dzcdn.net/images/cover/${id}/250x250.jpg`,
        };
        trackByQuery.set(`${fixture.artist} ${fixture.title}`, fixture);
        return fixture;
      }),
    );

    let inFlight = 0;
    let maxInFlight = 0;
    let totalDeezerCalls = 0;

    const deezerFetch = vi.fn<FetchLike>(async (input, init) => {
      totalDeezerCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await delayWithAbort(40, init?.signal ?? undefined);
        const url = new URL(String(input));
        const query = url.searchParams.get('q') ?? '';
        const match = trackByQuery.get(query);
        return createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] });
      } finally {
        inFlight -= 1;
      }
    });

    const itunesFetch = vi.fn<FetchLike>();

    let planCallIndex = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => {
        const batch = batches[planCallIndex] ?? batches[0]!;
        planCallIndex += 1;
        return Promise.resolve(createPlanOutput(batch, batch.length) as never);
      }),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '10000',
        HTTP_TIMEOUT_MS: '5000',
        CATALOG_CONCURRENCY: '3',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const responses = await Promise.all([
        request(app.getHttpServer())
          .post('/playlists/generate')
          .send({ prompt: 'concurrent focus mix one' }),
        request(app.getHttpServer())
          .post('/playlists/generate')
          .send({ prompt: 'concurrent focus mix two' }),
        request(app.getHttpServer())
          .post('/playlists/generate')
          .send({ prompt: 'concurrent focus mix three' }),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(200);
        expect((response.body as { trackCount: number }).trackCount).toBe(4);
      }

      expect(totalDeezerCalls).toBe(12);
      expect(maxInFlight).toBeLessThanOrEqual(3);
      expect(maxInFlight).toBe(3);
      expect(inFlight).toBe(0);
      expect(itunesFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-1/CA-2: reserves assembly budget and omits second slow iTunes fallback under CATALOG_CONCURRENCY=1, returning 200 OK', async () => {
    const tracks: TrackFixture[] = [
      {
        id: 401,
        artist: 'Amber Drift',
        title: 'First Light',
        preview: null,
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/401/250x250.jpg',
      },
      {
        id: 402,
        artist: 'Quiet Harbor',
        title: 'Second Wave',
        preview: null,
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/402/250x250.jpg',
      },
    ];

    const deezerFetch = vi.fn<FetchLike>((input) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('q') ?? '';
      const match = tracks.find((track) => query === `${track.artist} ${track.title}`);
      return Promise.resolve(
        createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] }),
      );
    });

    const itunesPreviewUrl = 'https://audio-ssl.itunes.apple.com/itunes-assets/401.m4a';
    const itunesFetch = vi.fn<FetchLike>(async (input, init) => {
      await delayWithAbort(1_150, init?.signal ?? undefined);
      const url = new URL(String(input));
      const term = url.searchParams.get('term') ?? '';
      const match = tracks.find((track) => term.includes(track.title));
      return createJsonResponse({
        results: match ? [createItunesRawTrack(match, itunesPreviewUrl)] : [],
      });
    });

    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => Promise.resolve(createPlanOutput(tracks, 2) as never)),
    };

    const app = await createResilienceApp({
      envOverrides: {
        CATALOG_CONCURRENCY: '1',
        REQUEST_TIMEOUT_MS: '2500',
        HTTP_TIMEOUT_MS: '2000',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-itunes-budget')
        .send({ prompt: 'two calm acoustic tracks for reading' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-itunes-budget');

      const body = response.body as {
        trackCount: number;
        tracks: {
          deezerTrackId: string;
          previewUrl: string | null;
          previewSource: string;
        }[];
        attribution: { providers: string[] };
        metrics: { fallbackUsedCount: number };
      };

      expect(body.trackCount).toBe(2);
      expect(body.tracks.map((track) => track.deezerTrackId)).toEqual(['401', '402']);
      expect(body.tracks[0]).toMatchObject({
        deezerTrackId: '401',
        previewUrl: itunesPreviewUrl,
        previewSource: 'itunes',
      });
      expect(body.tracks[1]).toMatchObject({
        deezerTrackId: '402',
        previewUrl: null,
        previewSource: 'none',
      });
      expect(body.attribution.providers).toEqual(['deezer', 'itunes']);
      expect(body.metrics.fallbackUsedCount).toBe(1);
      expect(itunesFetch).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-3/CA-4: aborts slow Gemini fill_gaps within retry budget and returns 200 OK with first-pass tracks', async () => {
    const pass1Tracks: TrackFixture[] = [
      {
        id: 501,
        artist: 'Nordic Loom',
        title: 'Glass Corridor',
        preview: 'https://cdns-preview.dzcdn.net/stream/501.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/501/250x250.jpg',
      },
      {
        id: 502,
        artist: 'Cedar Haze',
        title: 'Evening Walk',
        preview: 'https://cdns-preview.dzcdn.net/stream/502.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/502/250x250.jpg',
      },
      {
        id: 503,
        artist: 'Missing Artist',
        title: 'Unresolved Track',
        preview: null,
        cover: null,
      },
    ];

    const deezerFetch = vi.fn<FetchLike>((input) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('q') ?? '';
      if (query.includes('Unresolved Track')) {
        return Promise.resolve(createJsonResponse({ data: [] }));
      }
      const match = pass1Tracks.find((track) => query === `${track.artist} ${track.title}`);
      return Promise.resolve(
        createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] }),
      );
    });
    const itunesFetch = vi.fn<FetchLike>();

    let fillGapsSignal: AbortSignal | undefined;
    let fillGapsTimeoutMs: number | undefined;
    let llmCallCount = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          return Promise.resolve(createPlanOutput(pass1Tracks, 3) as never);
        }
        fillGapsSignal = req.signal;
        fillGapsTimeoutMs = req.timeoutMs;
        return hangUntilAborted(req.signal);
      }),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '2600',
        HTTP_TIMEOUT_MS: '5000',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-retry-slow-llm')
        .send({ prompt: 'three mellow instrumental tracks for coding' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-retry-slow-llm');

      const body = response.body as {
        trackCount: number;
        tracks: { deezerTrackId: string }[];
        metrics: { llmCalls: number; retryCount: number };
      };

      expect(body.trackCount).toBe(2);
      expect(body.tracks.map((track) => track.deezerTrackId)).toEqual(['501', '502']);
      expect(body.metrics.llmCalls).toBe(2);
      expect(body.metrics.retryCount).toBe(1);
      expect(fillGapsSignal).toBeDefined();
      expect(fillGapsSignal?.aborted).toBe(true);
      expect(fillGapsTimeoutMs).toBeDefined();
      expect(fillGapsTimeoutMs).toBeLessThan(2_600);
      expect(itunesFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-3/CA-4: aborts slow pass-2 Deezer catalog searches within retry budget and returns 200 OK with first-pass tracks', async () => {
    const pass1Tracks: TrackFixture[] = [
      {
        id: 601,
        artist: 'Nordic Loom',
        title: 'Still Water',
        preview: 'https://cdns-preview.dzcdn.net/stream/601.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/601/250x250.jpg',
      },
      {
        id: 602,
        artist: 'Cedar Haze',
        title: 'Quiet Pine',
        preview: 'https://cdns-preview.dzcdn.net/stream/602.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/602/250x250.jpg',
      },
      {
        id: 603,
        artist: 'Missing Artist',
        title: 'Unresolved Pass One',
        preview: null,
        cover: null,
      },
    ];
    const pass2Tracks: Pick<TrackFixture, 'artist' | 'title'>[] = [
      { artist: 'Slow Catalog A', title: 'Retry Hang One' },
      { artist: 'Slow Catalog B', title: 'Retry Hang Two' },
    ];

    const retryDeezerSignals: AbortSignal[] = [];
    const deezerFetch = vi.fn<FetchLike>((input, init) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('q') ?? '';
      if (query.includes('Retry Hang')) {
        if (init?.signal) retryDeezerSignals.push(init.signal);
        return hangUntilAborted(init?.signal ?? undefined);
      }
      if (query.includes('Unresolved Pass One')) {
        return Promise.resolve(createJsonResponse({ data: [] }));
      }
      const match = pass1Tracks.find((track) => query === `${track.artist} ${track.title}`);
      return Promise.resolve(
        createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] }),
      );
    });
    const itunesFetch = vi.fn<FetchLike>();

    let llmCallCount = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          return Promise.resolve(createPlanOutput(pass1Tracks, 3) as never);
        }
        return Promise.resolve(createFillGapsOutput(pass2Tracks) as never);
      }),
    };

    const app = await createResilienceApp({
      envOverrides: {
        REQUEST_TIMEOUT_MS: '2600',
        HTTP_TIMEOUT_MS: '5000',
        CATALOG_CONCURRENCY: '2',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-retry-slow-catalog')
        .send({ prompt: 'three quiet focus tracks for studying' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-retry-slow-catalog');

      const body = response.body as {
        trackCount: number;
        tracks: { deezerTrackId: string }[];
        metrics: { llmCalls: number; retryCount: number };
      };

      expect(body.trackCount).toBe(2);
      expect(body.tracks.map((track) => track.deezerTrackId)).toEqual(['601', '602']);
      expect(body.metrics.llmCalls).toBe(2);
      expect(body.metrics.retryCount).toBe(1);
      expect(retryDeezerSignals.length).toBeGreaterThan(0);
      expect(retryDeezerSignals.every((signal) => signal.aborted)).toBe(true);
      expect(itunesFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-5/CA-6: aborts in-flight Deezer work, releases semaphore permit, and avoids retries or 500 logs when HTTP client disconnects', async () => {
    const disconnectedTracks: TrackFixture[] = [
      {
        id: 701,
        artist: 'Hanging Artist',
        title: 'Disconnect Track One',
        preview: 'https://cdns-preview.dzcdn.net/stream/701.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/701/250x250.jpg',
      },
      {
        id: 702,
        artist: 'Hanging Artist',
        title: 'Disconnect Track Two',
        preview: 'https://cdns-preview.dzcdn.net/stream/702.mp3',
        cover: 'https://e-cdns-images.dzcdn.net/images/cover/702/250x250.jpg',
      },
    ];
    const followUpTrack: TrackFixture = {
      id: 703,
      artist: 'Fresh Artist',
      title: 'Recovered Track',
      preview: 'https://cdns-preview.dzcdn.net/stream/703.mp3',
      cover: 'https://e-cdns-images.dzcdn.net/images/cover/703/250x250.jpg',
    };

    let notifyFirstDeezerStarted: (() => void) | undefined;
    const firstDeezerStarted = new Promise<void>((resolve) => {
      notifyFirstDeezerStarted = resolve;
    });
    let firstDeezerSignal: AbortSignal | undefined;

    const deezerFetch = vi.fn<FetchLike>((input, init) => {
      const url = new URL(String(input));
      const query = url.searchParams.get('q') ?? '';
      if (query.includes('Disconnect Track')) {
        firstDeezerSignal = init?.signal ?? undefined;
        notifyFirstDeezerStarted?.();
        return hangUntilAborted(init?.signal ?? undefined);
      }
      if (query === `${followUpTrack.artist} ${followUpTrack.title}`) {
        return Promise.resolve(createJsonResponse({ data: [createDeezerRawTrack(followUpTrack)] }));
      }
      return Promise.resolve(createJsonResponse({ data: [] }));
    });
    const itunesFetch = vi.fn<FetchLike>();

    let llmCallCount = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          return Promise.resolve(createPlanOutput(disconnectedTracks, 2) as never);
        }
        return Promise.resolve(createPlanOutput([followUpTrack], 1) as never);
      }),
    };

    const loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const app = await createResilienceApp({
      envOverrides: {
        CATALOG_CONCURRENCY: '1',
        REQUEST_TIMEOUT_MS: '10000',
        HTTP_TIMEOUT_MS: '5000',
      },
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      await app.listen(0, '127.0.0.1');
      const baseUrl = new URL(await app.getUrl());
      const payload = JSON.stringify({ prompt: 'ambient music before disconnect' });

      const clientReq = httpRequest({
        hostname: baseUrl.hostname,
        port: Number(baseUrl.port),
        path: '/playlists/generate',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          [REQUEST_ID_HEADER]: 'trace-client-disconnect',
        },
      });
      clientReq.on('error', () => undefined);
      clientReq.end(payload);

      await firstDeezerStarted;
      expect(firstDeezerSignal).toBeDefined();
      expect(firstDeezerSignal?.aborted).toBe(false);

      clientReq.destroy();
      await waitForAbort(firstDeezerSignal!);

      expect(firstDeezerSignal?.aborted).toBe(true);
      expect(llmCallCount).toBe(1);
      expect(itunesFetch).not.toHaveBeenCalled();

      const followUp = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-after-disconnect')
        .send({ prompt: 'one calm track after disconnect' })
        .expect(200);

      expect(followUp.headers[REQUEST_ID_HEADER]).toBe('trace-after-disconnect');

      const body = followUp.body as {
        trackCount: number;
        tracks: { deezerTrackId: string }[];
      };

      expect(body.trackCount).toBe(1);
      expect(body.tracks.map((track) => track.deezerTrackId)).toEqual(['703']);
      expect(llmCallCount).toBe(2);
      expect(itunesFetch).not.toHaveBeenCalled();
      expect(loggerErrorSpy).not.toHaveBeenCalled();
    } finally {
      loggerErrorSpy.mockRestore();
      await app.close();
    }
  }, 10_000);
});
