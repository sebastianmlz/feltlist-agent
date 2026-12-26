import { request as httpRequest } from 'node:http';
import { Global, HttpStatus, type INestApplication, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { describe, expect, it, vi } from 'vitest';
import {
  GEMINI_BUDGET_NOW_TOKEN,
  LLM_PROVIDER_TOKEN,
  type FillGapsOutput,
  type LlmProvider,
  type LlmStructuredRequest,
  type PlanAndProposeOutput,
  type ProposedTrack,
} from '@/agent';
import { AppModule } from '@/app.module';
import { configureApp } from '@/app.setup';
import {
  DEEZER_FETCH_TOKEN,
  DEEZER_NOW_TOKEN,
  ITUNES_FETCH_TOKEN,
  ITUNES_NOW_TOKEN,
  type FetchLike,
  type NowLike,
} from '@/catalog';
import { DomainException, REQUEST_ID_HEADER } from '@/common';
import { APP_ENV_TOKEN, AppConfigService, parseEnv } from '@/config';
import { GenerationLimiterService } from '@/playlists';
import {
  assertMatchesOpenApiResponse,
  loadExportedOpenApiDocument,
} from './support/openapi-validator';

interface TrackFixture {
  id: number;
  artist: string;
  title: string;
  preview: string | null;
  cover: string | null;
}

interface ConcurrencyTestAppOptions {
  envOverrides?: Record<string, string | undefined>;
  llmProvider: LlmProvider;
  deezerFetch: FetchLike;
  itunesFetch?: FetchLike;
  deezerNow?: NowLike;
  itunesNow?: NowLike;
  geminiBudgetNow?: NowLike;
}

function createJsonResponse(
  payload: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function createDeezerRawTrack(track: TrackFixture) {
  return {
    id: track.id,
    isrc: `USRC2400${String(track.id).padStart(4, '0')}`,
    title: track.title,
    artist: { name: track.artist },
    album: {
      title: `${track.title} Album`,
      cover_xl: track.cover,
    },
    duration: 210,
    rank: 450_000,
    explicit_lyrics: false,
    preview: track.preview,
    link: `https://www.deezer.com/track/${track.id}`,
  };
}

function createTrack(id: number, label: string): TrackFixture {
  return {
    id,
    artist: `Artist ${label}`,
    title: `Song ${label}`,
    preview: `https://cdns-preview.dzcdn.net/stream/${id}.mp3`,
    cover: `https://e-cdns-images.dzcdn.net/images/cover/${id}/250x250.jpg`,
  };
}

function createPlanOutput(
  tracks: readonly Pick<TrackFixture, 'artist' | 'title'>[],
  targetTrackCount: number,
): PlanAndProposeOutput {
  const proposedTracks: ProposedTrack[] = tracks.map(({ artist, title }) => ({
    artist,
    title,
    reason: `Matches the requested mood (${title}).`,
  }));

  return {
    title: 'Concurrency Test Playlist',
    moodSummary: 'Offline test playlist for concurrency and rate limits.',
    constraints: {
      targetTrackCount,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'calm'],
    },
    proposedTracks,
  };
}

function createFillGapsOutput(
  tracks: readonly Pick<TrackFixture, 'artist' | 'title'>[],
): FillGapsOutput {
  return {
    proposedTracks: tracks.map(({ artist, title }) => ({
      artist,
      title,
      reason: `Fills gap with matching mood (${title}).`,
    })),
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

async function createConcurrencyTestApp(
  options: ConcurrencyTestAppOptions,
): Promise<INestApplication<App>> {
  const {
    envOverrides = {},
    llmProvider,
    deezerFetch,
    itunesFetch = vi.fn<FetchLike>(() => Promise.resolve(createJsonResponse({ results: [] }))),
    deezerNow = Date.now,
    itunesNow = Date.now,
    geminiBudgetNow = Date.now,
  } = options;

  @Global()
  @Module({
    providers: [
      { provide: DEEZER_FETCH_TOKEN, useValue: deezerFetch },
      { provide: DEEZER_NOW_TOKEN, useValue: deezerNow },
      { provide: ITUNES_FETCH_TOKEN, useValue: itunesFetch },
      { provide: ITUNES_NOW_TOKEN, useValue: itunesNow },
      { provide: GEMINI_BUDGET_NOW_TOKEN, useValue: geminiBudgetNow },
    ],
    exports: [
      DEEZER_FETCH_TOKEN,
      DEEZER_NOW_TOKEN,
      ITUNES_FETCH_TOKEN,
      ITUNES_NOW_TOKEN,
      GEMINI_BUDGET_NOW_TOKEN,
    ],
  })
  class OfflineRateLimitOverridesModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [OfflineRateLimitOverridesModule, AppModule],
  })
    .overrideProvider(APP_ENV_TOKEN)
    .useValue(
      parseEnv({
        NODE_ENV: 'test',
        GEMINI_API_KEY: 'test-offline-gemini-key',
        LANGSMITH_TRACING: 'false',
        RATE_LIMIT_MAX: '100',
        HTTP_TIMEOUT_MS: '5000',
        REQUEST_TIMEOUT_MS: '10000',
        ...envOverrides,
      }),
    )
    .overrideProvider(LLM_PROVIDER_TOKEN)
    .useValue(llmProvider)
    .compile();

  const app = moduleRef.createNestApplication<INestApplication<App>>();
  configureApp(app, app.get(AppConfigService));
  await app.init();
  return app;
}

describe('Concurrency & Provider Rate Limits (e2e)', () => {
  const openApiDoc = loadExportedOpenApiDocument();

  it('CA-1/CA-3: enforces MAX_CONCURRENT_GENERATIONS with 503 CAPACITY_EXCEEDED, keeps /health available, and releases permits after error and client abort', async () => {
    const recoveredTrack = createTrack(101, 'Recovered');

    const req1Started = createDeferred<void>();
    const req1Gate = createDeferred<PlanAndProposeOutput>();
    const req2Started = createDeferred<void>();
    let req2Signal: AbortSignal | undefined;
    let llmCallCount = 0;

    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          req1Started.resolve();
          return req1Gate.promise as never;
        }
        if (llmCallCount === 2) {
          req2Signal = req.signal;
          req2Started.resolve();
          return hangUntilAborted(req.signal) as never;
        }
        return Promise.resolve(createPlanOutput([recoveredTrack], 1) as never);
      }),
    };

    const deezerFetch = vi.fn<FetchLike>((input) => {
      const query = new URL(String(input)).searchParams.get('q') ?? '';
      if (query === `${recoveredTrack.artist} ${recoveredTrack.title}`) {
        return Promise.resolve(
          createJsonResponse({ data: [createDeezerRawTrack(recoveredTrack)] }),
        );
      }
      return Promise.resolve(createJsonResponse({ data: [] }));
    });

    const loggerErrorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const app = await createConcurrencyTestApp({
      envOverrides: {
        MAX_CONCURRENT_GENERATIONS: '2',
        GEMINI_BUDGET_MAX_CALLS: '10',
        GEMINI_BUDGET_WINDOW_MS: '60000',
      },
      llmProvider,
      deezerFetch,
    });

    let client2Req: ReturnType<typeof httpRequest> | undefined;
    let req1Promise: Promise<request.Response> | undefined;
    let req1Settled = false;

    try {
      await app.listen(0, '127.0.0.1');
      const baseUrl = new URL(await app.getUrl());

      // Client 1 occupies slot 1 (will end with DomainException error)
      // Calling .then() starts the Supertest request immediately.
      req1Promise = request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.1')
        .set(REQUEST_ID_HEADER, 'trace-slot-1')
        .send({ prompt: 'calm acoustic tracks for slot 1' })
        .then((res) => res);

      await req1Started.promise;

      // Client 2 occupies slot 2 (will disconnect mid-flight)
      const payload2 = JSON.stringify({ prompt: 'calm acoustic tracks for slot 2' });
      client2Req = httpRequest({
        hostname: baseUrl.hostname,
        port: Number(baseUrl.port),
        path: '/playlists/generate',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload2),
          'x-forwarded-for': '198.51.100.2',
          [REQUEST_ID_HEADER]: 'trace-slot-2',
        },
      });
      client2Req.on('error', () => undefined);
      client2Req.end(payload2);

      await req2Started.promise;
      expect(req2Signal).toBeDefined();
      expect(req2Signal?.aborted).toBe(false);
      expect(llmCallCount).toBe(2);

      // Client 3 exceeds MAX_CONCURRENT_GENERATIONS -> immediate 503 CAPACITY_EXCEEDED without calling LLM
      const req3Res = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.3')
        .set(REQUEST_ID_HEADER, 'trace-capacity-exceeded')
        .send({ prompt: 'third concurrent request should fail fast' })
        .expect(503);

      expect(req3Res.headers[REQUEST_ID_HEADER]).toBe('trace-capacity-exceeded');
      expect(req3Res.body).toEqual({
        error: {
          code: 'CAPACITY_EXCEEDED',
          message: expect.any(String) as string,
          requestId: 'trace-capacity-exceeded',
        },
      });
      assertMatchesOpenApiResponse(openApiDoc, {
        path: '/playlists/generate',
        method: 'post',
        status: 503,
        body: req3Res.body,
      });
      expect(llmCallCount).toBe(2);

      // GET /health remains 200 OK under full generation saturation
      const healthRes = await request(app.getHttpServer()).get('/health').expect(200);
      expect(healthRes.body).toMatchObject({ status: 'ok' });

      // Free slot 1 via error
      req1Settled = true;
      req1Gate.reject(
        new DomainException(
          'LLM_UNAVAILABLE',
          'Simulated upstream LLM failure',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      );
      const req1Res = await req1Promise;
      expect(req1Res.status).toBe(503);
      expect(req1Res.body).toEqual({
        error: {
          code: 'LLM_UNAVAILABLE',
          message: 'Simulated upstream LLM failure',
          requestId: 'trace-slot-1',
        },
      });

      // Free slot 2 via client disconnect/abort
      const generationLimiter = app.get(GenerationLimiterService);
      client2Req.destroy();
      await waitForAbort(req2Signal!);
      await vi.waitFor(
        () => {
          expect(generationLimiter.inFlight).toBe(0);
        },
        { timeout: 3_000, interval: 5 },
      );

      // Subsequent request is admitted cleanly once permits are released
      const req4Res = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.4')
        .set(REQUEST_ID_HEADER, 'trace-slot-recovered')
        .send({ prompt: 'one calm track after permits freed' })
        .expect(200);

      expect(req4Res.headers[REQUEST_ID_HEADER]).toBe('trace-slot-recovered');
      expect(req4Res.body).toMatchObject({
        trackCount: 1,
        tracks: [{ deezerTrackId: String(recoveredTrack.id) }],
      });
      expect(llmCallCount).toBe(3);
    } finally {
      if (!req1Settled) {
        req1Gate.reject(new Error('test cleanup'));
        await req1Promise?.catch(() => undefined);
      }
      client2Req?.destroy();
      loggerErrorSpy.mockRestore();
      await app.close();
    }
  }, 10_000);

  it('CA-2/CA-3: shares Gemini budget across clients and graph passes, degrades fill_gaps to skipped_budget, rejects with 429 + Retry-After, keeps /health 200, and recovers when window expires', async () => {
    let virtualNowMs = 1_700_000_000_000;
    const track1 = createTrack(201, 'PassOneA');
    const track2 = createTrack(202, 'FillGapA');
    const track3 = createTrack(203, 'PassOneB');
    const track4 = createTrack(204, 'RecoveredC');
    const missingTrack = { artist: 'Ghost Artist', title: 'Missing Song' };
    const knownTracks = [track1, track2, track3, track4];

    let llmCallCount = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        llmCallCount += 1;
        if (req.schemaName === 'fill_gaps') {
          return Promise.resolve(createFillGapsOutput([track2]) as never);
        }
        if (llmCallCount === 1) {
          // Client A pass 1 -> 1 valid + 1 unresolved => triggers fill_gaps (consumes calls 1 & 2)
          return Promise.resolve(createPlanOutput([track1, missingTrack], 2) as never);
        }
        if (llmCallCount === 3) {
          // Client B pass 1 -> consumes call 3/3; 1 valid + 1 unresolved => fill_gaps hits skipped_budget
          return Promise.resolve(createPlanOutput([track3, missingTrack], 2) as never);
        }
        // Client D after window reset
        return Promise.resolve(createPlanOutput([track4], 1) as never);
      }),
    };

    const deezerFetch = vi.fn<FetchLike>((input) => {
      const query = new URL(String(input)).searchParams.get('q') ?? '';
      const match = knownTracks.find((t) => query === `${t.artist} ${t.title}`);
      return Promise.resolve(
        createJsonResponse({ data: match ? [createDeezerRawTrack(match)] : [] }),
      );
    });

    const app = await createConcurrencyTestApp({
      envOverrides: {
        MAX_CONCURRENT_GENERATIONS: '3',
        GEMINI_BUDGET_MAX_CALLS: '3',
        GEMINI_BUDGET_WINDOW_MS: '60000',
      },
      llmProvider,
      deezerFetch,
      geminiBudgetNow: () => virtualNowMs,
    });

    try {
      // Client A consumes 2 calls (plan_and_propose + fill_gaps)
      const resA = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.11')
        .send({ prompt: 'two calm tracks for client A' })
        .expect(200);

      expect(resA.body).toMatchObject({
        trackCount: 2,
        metrics: {
          llmCalls: 2,
          retryCount: 1,
        },
      });
      expect(llmCallCount).toBe(2);

      // Client B consumes 3rd call in plan_and_propose; fill_gaps skips LLM cleanly with skipped_budget
      virtualNowMs += 5_000;
      const resB = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.12')
        .send({ prompt: 'two calm tracks for client B' })
        .expect(200);

      expect(resB.body).toMatchObject({
        trackCount: 1,
        tracks: [{ deezerTrackId: String(track3.id) }],
        metrics: {
          llmCalls: 1,
          retryCount: 0,
          retryOutcome: 'skipped_budget',
        },
      });
      expect(llmCallCount).toBe(3);

      // Client C hits exhausted budget -> early 429 LLM_QUOTA_EXCEEDED with Retry-After, no LLM call
      virtualNowMs += 5_000; // 10s elapsed since oldest call -> 50s remaining
      const resC = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.13')
        .set(REQUEST_ID_HEADER, 'trace-gemini-budget-exhausted')
        .send({ prompt: 'client C should be rejected early' })
        .expect(429);

      expect(resC.headers[REQUEST_ID_HEADER]).toBe('trace-gemini-budget-exhausted');
      expect(resC.headers['retry-after']).toBe('50');
      expect(resC.body).toEqual({
        error: {
          code: 'LLM_QUOTA_EXCEEDED',
          message: expect.any(String) as string,
          requestId: 'trace-gemini-budget-exhausted',
        },
      });
      assertMatchesOpenApiResponse(openApiDoc, {
        path: '/playlists/generate',
        method: 'post',
        status: 429,
        body: resC.body,
      });
      expect(llmCallCount).toBe(3);

      // GET /health remains 200 OK while Gemini budget is exhausted
      const healthRes = await request(app.getHttpServer()).get('/health').expect(200);
      expect(healthRes.body).toMatchObject({ status: 'ok' });

      // Advance clock past window expiration -> budget recovers
      virtualNowMs += 50_001;
      const resD = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('X-Forwarded-For', '198.51.100.14')
        .send({ prompt: 'client D after window reset' })
        .expect(200);

      expect(resD.body).toMatchObject({
        trackCount: 1,
        tracks: [{ deezerTrackId: String(track4.id) }],
      });
      expect(llmCallCount).toBe(4);
    } finally {
      await app.close();
    }
  }, 10_000);

  it('CA-5: preserves prior Deezer successes on 429 cooldown, blocks new Deezer fetches across batches during cooldown, and resumes after cooldown expires', async () => {
    let deezerNowMs = 1_700_000_000_000;
    const trackA = createTrack(301, 'BeforeQuota');
    const trackB = createTrack(302, 'TriggersQuota');
    const trackC = createTrack(303, 'SkippedDuringCooldown');
    const trackD = createTrack(304, 'SecondBatchTrack');

    let planCallCount = 0;
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === 'fill_gaps') {
          return Promise.resolve(createFillGapsOutput([trackC]) as never);
        }
        planCallCount += 1;
        if (planCallCount === 1) {
          return Promise.resolve(createPlanOutput([trackA, trackB, trackC], 3) as never);
        }
        return Promise.resolve(createPlanOutput([trackD], 1) as never);
      }),
    };

    const deezerQueries: string[] = [];
    const deezerFetch = vi.fn<FetchLike>((input) => {
      const query = new URL(String(input)).searchParams.get('q') ?? '';
      deezerQueries.push(query);

      if (query === `${trackA.artist} ${trackA.title}`) {
        return Promise.resolve(createJsonResponse({ data: [createDeezerRawTrack(trackA)] }));
      }
      if (query === `${trackB.artist} ${trackB.title}`) {
        return Promise.resolve(
          createJsonResponse({ error: { message: 'Too Many Requests' } }, 429, {
            'Retry-After': '10',
          }),
        );
      }
      if (query === `${trackD.artist} ${trackD.title}`) {
        return Promise.resolve(createJsonResponse({ data: [createDeezerRawTrack(trackD)] }));
      }
      return Promise.resolve(createJsonResponse({ data: [] }));
    });

    const app = await createConcurrencyTestApp({
      envOverrides: {
        CATALOG_CONCURRENCY: '1',
        MAX_CONCURRENT_GENERATIONS: '3',
        GEMINI_BUDGET_MAX_CALLS: '10',
      },
      llmProvider,
      deezerFetch,
      deezerNow: () => deezerNowMs,
    });

    try {
      // Batch 1: Track A succeeds, Track B hits 429 (Retry-After: 10s), Track C & retry never hit Deezer
      const res1 = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: 'three calm tracks hitting deezer quota mid-batch' })
        .expect(200);

      expect(res1.body).toMatchObject({
        trackCount: 1,
        tracks: [{ deezerTrackId: String(trackA.id), title: trackA.title }],
      });
      expect(deezerQueries).toEqual([
        `${trackA.artist} ${trackA.title}`,
        `${trackB.artist} ${trackB.title}`,
      ]);

      // Batch 2 during active cooldown (only 5s elapsed < 10s): zero new Deezer fetches -> 503 CATALOG_UNAVAILABLE
      deezerNowMs += 5_000;
      const res2 = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-deezer-cooldown-batch2')
        .send({ prompt: 'batch 2 during active deezer cooldown' })
        .expect(503);

      expect(res2.body).toMatchObject({
        error: {
          code: 'CATALOG_UNAVAILABLE',
          message: expect.any(String) as string,
          requestId: 'trace-deezer-cooldown-batch2',
        },
      });
      expect(deezerQueries).toHaveLength(2);

      // Batch 3 after cooldown expires (10s elapsed): Deezer searches resume normally
      deezerNowMs += 5_001;
      const res3 = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: 'batch 3 after deezer cooldown expires' })
        .expect(200);

      expect(res3.body).toMatchObject({
        trackCount: 1,
        tracks: [{ deezerTrackId: String(trackD.id), title: trackD.title }],
      });
      expect(deezerQueries).toEqual([
        `${trackA.artist} ${trackA.title}`,
        `${trackB.artist} ${trackB.title}`,
        `${trackD.artist} ${trackD.title}`,
      ]);
    } finally {
      await app.close();
    }
  }, 10_000);
});
