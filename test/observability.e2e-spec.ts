import { Global, HttpStatus, Logger, Module, type INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  LLM_PROVIDER_TOKEN,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  type AssembledPlaylist,
  type FillGapsOutput,
  type LlmProvider,
  type LlmStructuredRequest,
  type PlanAndProposeOutput,
} from '@/agent';
import { AppModule } from '@/app.module';
import { configureApp } from '@/app.setup';
import {
  DEEZER_FETCH_TOKEN,
  ITUNES_FETCH_TOKEN,
  ITUNES_NOW_TOKEN,
  type FetchLike,
  type NowLike,
} from '@/catalog';
import {
  DomainException,
  PipelineMetricsRegistry,
  REQUEST_ID_HEADER,
  type ErrorEnvelope,
} from '@/common';
import { APP_ENV_TOKEN, AppConfigService, parseEnv } from '@/config';
import { buildOpenApiDocument } from '@/swagger';
import {
  assertMatchesOpenApiResponse,
  loadExportedOpenApiDocument,
} from './support/openapi-validator';
import {
  createCatalogHandlers,
  createJsonResponse,
  createRawDeezerTrack,
  createRawItunesTrack,
  type MockTrackSeed,
} from './support/playlists-e2e.fixtures';

interface ObservabilityAppOptions {
  llmProvider: LlmProvider;
  deezerFetch?: FetchLike;
  itunesFetch?: FetchLike;
  itunesNow?: NowLike;
  envOverrides?: Record<string, string | undefined>;
}

const emptyDeezerFetch: FetchLike = () =>
  Promise.resolve(createJsonResponse({ data: [], total: 0 }));

const emptyItunesFetch: FetchLike = () =>
  Promise.resolve(createJsonResponse({ resultCount: 0, results: [] }));

function buildPlanOutput(
  seeds: readonly MockTrackSeed[],
  overrides?: {
    title?: string;
    moodSummary?: string;
    constraints?: Partial<PlanAndProposeOutput['constraints']>;
  },
): PlanAndProposeOutput {
  return {
    title: overrides?.title ?? 'Production Observability Playlist',
    moodSummary: overrides?.moodSummary ?? 'Offline observability verification set.',
    constraints: {
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill'],
      ...overrides?.constraints,
    },
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fits requested vibe (#${index + 1})`,
    })),
  };
}

function buildFillGapsOutput(seeds: readonly MockTrackSeed[]): FillGapsOutput {
  return {
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fills remaining gap (#${index + 1})`,
    })),
  };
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

async function createProductionApp(
  options: ObservabilityAppOptions,
): Promise<INestApplication<App>> {
  const {
    llmProvider,
    deezerFetch = emptyDeezerFetch,
    itunesFetch = emptyItunesFetch,
    itunesNow = Date.now,
    envOverrides = {},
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
  class OfflineObservabilityCatalogModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [OfflineObservabilityCatalogModule, AppModule],
  })
    .overrideProvider(APP_ENV_TOKEN)
    .useValue(
      parseEnv({
        NODE_ENV: 'production',
        GEMINI_API_KEY: 'test-offline-gemini-key',
        LANGSMITH_TRACING: 'false',
        RATE_LIMIT_MAX: '100',
        RATE_LIMIT_TTL_MS: '60000',
        CATALOG_CONCURRENCY: '5',
        HTTP_TIMEOUT_MS: '5000',
        REQUEST_TIMEOUT_MS: '15000',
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

function captureRequestLogs() {
  const entries: Array<{ level: 'log' | 'warn' | 'error'; raw: string }> = [];
  const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
    entries.push({ level: 'log', raw: String(message) });
  });
  const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
    entries.push({ level: 'warn', raw: String(message) });
  });
  const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
    entries.push({ level: 'error', raw: String(message) });
  });
  return { entries, logSpy, warnSpy, errorSpy };
}

describe('Production Observability & Stage Metrics (e2e)', () => {
  let document: OpenAPIObject;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    document = loadExportedOpenApiDocument();
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline observability e2e test');
    });
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1, CA-2: omits query, prompt, artist/title, and upstream Deezer/iTunes error markers from production logs and correlates every entry by X-Request-Id', async () => {
    const okSeed: MockTrackSeed = {
      id: 9101,
      artist: 'ARTIST_MARKER_115_OK',
      title: 'TITLE_MARKER_115_OK',
      durationSec: 210,
      deezerPreview: null,
    };
    const failingSeed: MockTrackSeed = {
      id: 9102,
      artist: 'ARTIST_MARKER_115_ERR',
      title: 'TITLE_MARKER_115_ERR',
      durationSec: 205,
    };

    const deezerFetch: FetchLike = (input) => {
      const url = input instanceof URL ? input : new URL(input);
      const q = url.searchParams.get('q') ?? '';
      if (q.includes('ARTIST_MARKER_115_ERR')) {
        return Promise.resolve(
          createJsonResponse({
            error: {
              type: 'Exception',
              code: 500,
              message: 'DEEZER_UPSTREAM_MARKER_FAIL',
            },
          }),
        );
      }
      return Promise.resolve(
        createJsonResponse({
          data: [createRawDeezerTrack(okSeed)],
          total: 1,
        }),
      );
    };

    const itunesFetch: FetchLike = () => Promise.reject(new Error('ITUNES_UPSTREAM_MARKER_500'));

    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return Promise.resolve(
            buildPlanOutput([okSeed, failingSeed], {
              constraints: { targetTrackCount: 1 },
            }) as never,
          );
        }
        throw new Error(`Unexpected schema: ${String(req.schemaName)}`);
      }),
    };

    const app = await createProductionApp({
      llmProvider,
      deezerFetch,
      itunesFetch,
    });

    try {
      const { entries } = captureRequestLogs();

      const response = await request(app.getHttpServer())
        .post('/playlists/generate?token=QUERY_MARKER_999&user=LEAK_ME#frag')
        .set(REQUEST_ID_HEADER, 'trace-obs-115')
        .send({ prompt: 'calm focus music PROMPT_MARKER_115' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-obs-115');

      const logEntries = entries.filter((entry) => entry.level === 'log');
      const warnEntries = entries.filter((entry) => entry.level === 'warn');
      expect(logEntries.length).toBeGreaterThanOrEqual(1);
      expect(warnEntries.length).toBeGreaterThanOrEqual(2);

      const parsedEntries = entries.map(
        (entry) => JSON.parse(entry.raw) as Record<string, unknown>,
      );

      for (const parsed of parsedEntries) {
        expect(parsed.requestId).toBe('trace-obs-115');
      }

      expect(parsedEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'http_request',
            requestId: 'trace-obs-115',
            stage: 'http',
            method: 'POST',
            path: '/playlists/generate',
            status: 200,
          }),
          expect.objectContaining({
            event: 'provider_degradation',
            requestId: 'trace-obs-115',
            stage: 'resolve_catalog',
            provider: 'deezer',
          }),
          expect.objectContaining({
            event: 'provider_degradation',
            requestId: 'trace-obs-115',
            stage: 'resolve_catalog',
            provider: 'itunes',
          }),
        ]),
      );

      const allRawLogs = entries.map((entry) => entry.raw).join('\n');
      for (const marker of [
        'QUERY_MARKER_999',
        'LEAK_ME',
        'PROMPT_MARKER_115',
        'ARTIST_MARKER_115_OK',
        'TITLE_MARKER_115_OK',
        'ARTIST_MARKER_115_ERR',
        'TITLE_MARKER_115_ERR',
        'DEEZER_UPSTREAM_MARKER_FAIL',
        'ITUNES_UPSTREAM_MARKER_500',
      ]) {
        expect(allRawLogs).not.toContain(marker);
      }
    } finally {
      await app.close();
    }
  });

  it('CA-1, CA-2: omits exception.message and stack on 500 errors in production while preserving requestId, code, status, clean path, and errorName', async () => {
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => Promise.reject(new Error('INTERNAL_SECRET_MARKER_500'))),
    };

    const app = await createProductionApp({ llmProvider });

    try {
      const { entries } = captureRequestLogs();

      const response = await request(app.getHttpServer())
        .post('/playlists/generate?secret=QUERY_SECRET_500')
        .set(REQUEST_ID_HEADER, 'trace-obs-500')
        .send({ prompt: 'PROMPT_MARKER_500_SECRET' })
        .expect(500);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-obs-500');
      expect((response.body as ErrorEnvelope).error).toMatchObject({
        code: 'INTERNAL_ERROR',
        requestId: 'trace-obs-500',
      });

      const errorEntries = entries.filter((entry) => entry.level === 'error');
      expect(errorEntries.length).toBeGreaterThanOrEqual(1);

      const parsedErrors = errorEntries.map(
        (entry) => JSON.parse(entry.raw) as Record<string, unknown>,
      );
      const httpError = parsedErrors.find((entry) => entry.event === 'http_error');
      expect(httpError).toMatchObject({
        event: 'http_error',
        requestId: 'trace-obs-500',
        stage: 'http',
        code: 'INTERNAL_ERROR',
        status: 500,
        method: 'POST',
        path: '/playlists/generate',
        errorName: 'Error',
      });
      expect(httpError).not.toHaveProperty('error');
      expect(httpError).not.toHaveProperty('stack');

      const allRawLogs = entries.map((entry) => entry.raw).join('\n');
      for (const marker of [
        'INTERNAL_SECRET_MARKER_500',
        'QUERY_SECRET_500',
        'PROMPT_MARKER_500_SECRET',
      ]) {
        expect(allRawLogs).not.toContain(marker);
      }
    } finally {
      await app.close();
    }
  });

  it('CA-3, CA-4, CA-5: records stage and provider metrics on success (Deezer + iTunes fallback) without leaking IDs/prompts or altering HTTP/OpenAPI contract', async () => {
    const seeds: MockTrackSeed[] = [
      {
        id: 9201,
        isrc: 'USOBS2692011',
        artist: 'ObsSuccessArtistOne',
        title: 'ObsSuccessTitleOne',
        durationSec: 200,
      },
      {
        id: 9202,
        isrc: 'USOBS2692022',
        artist: 'ObsSuccessArtistTwo',
        title: 'ObsSuccessTitleTwo',
        durationSec: 210,
        deezerPreview: null,
      },
    ];
    const catalog = createCatalogHandlers(seeds);
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return Promise.resolve(
            buildPlanOutput(seeds, { constraints: { targetTrackCount: 2 } }) as never,
          );
        }
        throw new Error(`Unexpected schema: ${String(req.schemaName)}`);
      }),
    };

    const app = await createProductionApp({
      llmProvider,
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-metrics-success-1')
        .send({ prompt: 'PROMPT_METRICS_SUCCESS_1 calm instrumental' })
        .expect(200);

      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: response.body as unknown,
      });

      const body = response.body as AssembledPlaylist & Record<string, unknown>;
      expect(body).not.toHaveProperty('stages');
      expect(body).not.toHaveProperty('providers');
      expect(body).not.toHaveProperty('degradations');
      expect(Object.keys(body.metrics).sort()).toEqual([
        'fallbackUsedCount',
        'latencyMs',
        'llmCalls',
        'resolvedCount',
        'retryCount',
        'retryOutcome',
      ]);

      const snapshot = app.get(PipelineMetricsRegistry).snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'resolve_catalog', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'validate_and_fit', outcome: 'success', count: 1 }),
          expect.objectContaining({ stage: 'assemble_response', outcome: 'success', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'plan_and_propose',
            provider: 'gemini',
            outcome: 'success',
            reason: null,
            count: 1,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            outcome: 'success',
            reason: null,
            count: 2,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            outcome: 'success',
            reason: null,
            count: 1,
          }),
        ]),
      );
      expect(snapshot.degradations).toEqual([]);

      const serialized = JSON.stringify(snapshot);
      for (const forbidden of [
        'PROMPT_METRICS_SUCCESS_1',
        'ObsSuccessArtistOne',
        'ObsSuccessTitleOne',
        'ObsSuccessArtistTwo',
        'ObsSuccessTitleTwo',
        'trace-metrics-success-1',
        'USOBS2692011',
        'USOBS2692022',
        '9201',
        '9202',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }

      const liveDocument = JSON.parse(JSON.stringify(buildOpenApiDocument(app))) as OpenAPIObject;
      expect(liveDocument).toEqual(document);
    } finally {
      await app.close();
    }
  });

  it('CA-3, CA-4: records quota and rate_limited degradations for Gemini, Deezer, and iTunes', async () => {
    const geminiQuotaApp = await createProductionApp({
      llmProvider: {
        generateStructured: vi.fn(() =>
          Promise.reject(
            new DomainException(
              'LLM_QUOTA_EXCEEDED',
              'Gemini quota exceeded',
              HttpStatus.TOO_MANY_REQUESTS,
            ),
          ),
        ),
      },
    });

    try {
      await request(geminiQuotaApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-quota-gemini')
        .send({ prompt: 'PROMPT_QUOTA_GEMINI ambient' })
        .expect(429);

      const snapshot = geminiQuotaApp.get(PipelineMetricsRegistry).snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'error', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'plan_and_propose',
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
            stage: 'plan_and_propose',
            provider: 'gemini',
            reason: 'quota',
            count: 1,
          }),
        ]),
      );
    } finally {
      await geminiQuotaApp.close();
    }

    const okSeed: MockTrackSeed = {
      id: 9301,
      artist: 'RateLimitOkArtist',
      title: 'RateLimitOkTitle',
      durationSec: 200,
      deezerPreview: null,
    };
    const deezerLimitedSeed: MockTrackSeed = {
      id: 9302,
      artist: 'RateLimitDeezerArtist',
      title: 'RateLimitDeezerTitle',
      durationSec: 200,
    };

    const deezerFetch: FetchLike = (input) => {
      const url = input instanceof URL ? input : new URL(input);
      const q = url.searchParams.get('q') ?? '';
      if (q.includes('RateLimitDeezerArtist')) {
        return Promise.resolve(new Response('Too Many Requests', { status: 429 }));
      }
      return Promise.resolve(
        createJsonResponse({ data: [createRawDeezerTrack(okSeed)], total: 1 }),
      );
    };

    const itunesFetch: FetchLike = () =>
      Promise.resolve(new Response('Too Many Requests', { status: 429 }));

    const catalogRateLimitedApp = await createProductionApp({
      llmProvider: {
        generateStructured: vi.fn(() =>
          Promise.resolve(
            buildPlanOutput([okSeed, deezerLimitedSeed], {
              constraints: { targetTrackCount: 1 },
            }) as never,
          ),
        ),
      },
      deezerFetch,
      itunesFetch,
    });

    try {
      await request(catalogRateLimitedApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-quota-catalog')
        .send({ prompt: 'PROMPT_RATE_LIMITED_CATALOG' })
        .expect(200);

      const snapshot = catalogRateLimitedApp.get(PipelineMetricsRegistry).snapshot();
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'rate_limited',
            count: 1,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'rate_limited',
            count: 1,
          }),
        ]),
      );
    } finally {
      await catalogRateLimitedApp.close();
    }
  });

  it('CA-3, CA-4: records not_found and no_match degradations in Deezer and iTunes without leaking sensitive labels', async () => {
    const deezerNotFoundSeed: MockTrackSeed = {
      id: 9401,
      artist: 'DeezerNotFoundArtist',
      title: 'DeezerNotFoundTitle',
    };
    const deezerNoMatchSeed: MockTrackSeed = {
      id: 9402,
      artist: 'DeezerNoMatchArtist',
      title: 'DeezerNoMatchTitle',
    };
    const itunesNotFoundSeed: MockTrackSeed = {
      id: 9403,
      isrc: 'USOBS2694033',
      artist: 'ItunesNotFoundArtist',
      title: 'ItunesNotFoundTitle',
      deezerPreview: null,
    };
    const itunesNoMatchSeed: MockTrackSeed = {
      id: 9404,
      isrc: 'USOBS2694044',
      artist: 'ItunesNoMatchArtist',
      title: 'ItunesNoMatchTitle',
      deezerPreview: null,
    };
    const unrelatedSeed: MockTrackSeed = {
      id: 9499,
      artist: 'Completely Different Band',
      title: 'Unrelated Symphony',
    };

    const deezerFetch: FetchLike = (input) => {
      const url = input instanceof URL ? input : new URL(input);
      const q = url.searchParams.get('q') ?? '';
      if (q.includes('DeezerNotFoundArtist')) {
        return Promise.resolve(createJsonResponse({ data: [], total: 0 }));
      }
      if (q.includes('DeezerNoMatchArtist')) {
        return Promise.resolve(
          createJsonResponse({ data: [createRawDeezerTrack(unrelatedSeed)], total: 1 }),
        );
      }
      if (q.includes('ItunesNotFoundArtist')) {
        return Promise.resolve(
          createJsonResponse({ data: [createRawDeezerTrack(itunesNotFoundSeed)], total: 1 }),
        );
      }
      return Promise.resolve(
        createJsonResponse({ data: [createRawDeezerTrack(itunesNoMatchSeed)], total: 1 }),
      );
    };

    const itunesFetch: FetchLike = (input) => {
      const url = input instanceof URL ? input : new URL(input);
      const term = url.searchParams.get('term') ?? '';
      if (term.includes('ItunesNotFoundArtist')) {
        return Promise.resolve(createJsonResponse({ resultCount: 0, results: [] }));
      }
      return Promise.resolve(
        createJsonResponse({ resultCount: 1, results: [createRawItunesTrack(unrelatedSeed)] }),
      );
    };

    const allSeeds = [deezerNotFoundSeed, deezerNoMatchSeed, itunesNotFoundSeed, itunesNoMatchSeed];
    const app = await createProductionApp({
      llmProvider: {
        generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
          if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
            return Promise.resolve(
              buildPlanOutput(allSeeds, { constraints: { targetTrackCount: 2 } }) as never,
            );
          }
          return Promise.resolve(buildFillGapsOutput([]) as never);
        }),
      },
      deezerFetch,
      itunesFetch,
    });

    try {
      await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-no-match-1')
        .send({ prompt: 'PROMPT_NO_MATCH_MARKER' })
        .expect(200);

      const snapshot = app.get(PipelineMetricsRegistry).snapshot();
      expect(snapshot.degradations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'not_found',
            count: 1,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'deezer',
            reason: 'no_match',
            count: 1,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'not_found',
            count: 1,
          }),
          expect.objectContaining({
            stage: 'resolve_catalog',
            provider: 'itunes',
            reason: 'no_match',
            count: 1,
          }),
        ]),
      );

      const serialized = JSON.stringify(snapshot);
      for (const forbidden of [
        'PROMPT_NO_MATCH_MARKER',
        'DeezerNotFoundArtist',
        'DeezerNoMatchArtist',
        'ItunesNotFoundArtist',
        'ItunesNoMatchArtist',
        'trace-no-match-1',
        'USOBS2694033',
        'USOBS2694044',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      await app.close();
    }
  });

  it('CA-3, CA-4: records timeout and budget_exhausted degradations across Gemini and fill_gaps', async () => {
    const timeoutApp = await createProductionApp({
      llmProvider: {
        generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) =>
          hangUntilAborted(req.signal),
        ),
      },
      envOverrides: {
        REQUEST_TIMEOUT_MS: '1000',
      },
    });

    try {
      await request(timeoutApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-timeout-1')
        .send({ prompt: 'PROMPT_TIMEOUT_MARKER slow request' })
        .expect(504);

      const snapshot = timeoutApp.get(PipelineMetricsRegistry).snapshot();
      expect(snapshot.stages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ stage: 'plan_and_propose', outcome: 'error', count: 1 }),
        ]),
      );
      expect(snapshot.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: 'plan_and_propose',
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
            stage: 'plan_and_propose',
            provider: 'gemini',
            reason: 'timeout',
            count: 1,
          }),
        ]),
      );
    } finally {
      await timeoutApp.close();
    }

    const seed: MockTrackSeed = {
      id: 9501,
      artist: 'BudgetSkipArtist',
      title: 'BudgetSkipTitle',
      durationSec: 200,
    };
    const catalog = createCatalogHandlers([seed]);
    const budgetApp = await createProductionApp({
      llmProvider: {
        generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
          if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
            return Promise.resolve(
              buildPlanOutput([seed], { constraints: { targetTrackCount: 4 } }) as never,
            );
          }
          throw new Error(
            `fill_gaps should be skipped under tight budget: ${String(req.schemaName)}`,
          );
        }),
      },
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
      envOverrides: {
        REQUEST_TIMEOUT_MS: '1500',
      },
    });

    try {
      const response = await request(budgetApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-budget-skip-1')
        .send({ prompt: 'PROMPT_BUDGET_SKIP_MARKER 4 songs' })
        .expect(200);

      expect((response.body as AssembledPlaylist).metrics.retryOutcome).toBe('skipped_budget');

      const snapshot = budgetApp.get(PipelineMetricsRegistry).snapshot();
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
    } finally {
      await budgetApp.close();
    }
  });
});
