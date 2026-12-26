import { Global, HttpStatus, type INestApplication, Module } from '@nestjs/common';
import type {
  OpenAPIObject,
  ReferenceObject,
  SchemaObject,
} from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  FILL_GAPS_SCHEMA_NAME,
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
import { DomainException, REQUEST_ID_HEADER, type ErrorEnvelope } from '@/common';
import { APP_ENV_TOKEN, AppConfigService, parseEnv } from '@/config';
import {
  assertMatchesOpenApiResponse,
  loadExportedOpenApiDocument,
  validateAgainstOpenApiSchema,
} from './support/openapi-validator';
import {
  createCatalogHandlers,
  createTrackSeeds,
  type MockTrackSeed,
} from './support/playlists-e2e.fixtures';

interface ContractAppOptions {
  llmProvider: LlmProvider;
  deezerFetch?: FetchLike;
  itunesFetch?: FetchLike;
  itunesNow?: NowLike;
  envOverrides?: Record<string, string | undefined>;
}

const emptyDeezerFetch: FetchLike = () =>
  Promise.resolve(
    new Response(JSON.stringify({ data: [], total: 0 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

const emptyItunesFetch: FetchLike = () =>
  Promise.resolve(
    new Response(JSON.stringify({ resultCount: 0, results: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

function buildPlanOutput(
  seeds: readonly MockTrackSeed[],
  overrides?: {
    title?: string;
    moodSummary?: string;
    constraints?: Partial<PlanAndProposeOutput['constraints']>;
  },
): PlanAndProposeOutput {
  return {
    title: overrides?.title ?? 'Contract Validation Playlist',
    moodSummary: overrides?.moodSummary ?? 'Verified tracks for OpenAPI contract e2e testing.',
    constraints: {
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill'],
      ...overrides?.constraints,
    },
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fits the requested vibe (#${index + 1})`,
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

async function createContractApp(options: ContractAppOptions): Promise<INestApplication<App>> {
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
  class OfflineContractCatalogModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [OfflineContractCatalogModule, AppModule],
  })
    .overrideProvider(APP_ENV_TOKEN)
    .useValue(
      parseEnv({
        NODE_ENV: 'test',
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

function getResponseSchema(
  document: OpenAPIObject,
  status: number,
): SchemaObject | ReferenceObject {
  const response = document.paths['/playlists/generate']?.post?.responses[String(status)];
  if (!response || !('content' in response)) {
    throw new Error(`Missing response content for status ${status} in openapi/openapi.json`);
  }
  const schema = response.content?.['application/json']?.schema;
  if (!schema) {
    throw new Error(`Missing JSON schema for status ${status} in openapi/openapi.json`);
  }
  return schema;
}

describe('OpenAPI Contract Validation (e2e)', () => {
  let document: OpenAPIObject;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    document = loadExportedOpenApiDocument();
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline OpenAPI contract test');
    });
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1 & CA-6: validates 200 OK complete playlist with Deezer preview, iTunes fallback, and nullable no-preview track', async () => {
    const seeds: MockTrackSeed[] = [
      {
        id: 2001,
        artist: 'Deezer Artist',
        title: 'Deezer Preview Song',
        durationSec: 200,
      },
      {
        id: 2002,
        artist: 'Itunes Fallback Artist',
        title: 'Itunes Preview Song',
        durationSec: 210,
        deezerPreview: null,
      },
      {
        id: 2003,
        artist: 'No Preview Artist',
        title: 'Silent Nullable Song',
        durationSec: 190,
        isrc: null,
        deezerPreview: null,
        deezerCover: null,
        itunesPreview: null,
        itunesArtwork: null,
      },
    ];
    const catalog = createCatalogHandlers(seeds);
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return Promise.resolve(
            buildPlanOutput(seeds, {
              constraints: { targetTrackCount: 3 },
            }) as never,
          );
        }
        throw new Error(`Unexpected schema: ${String(req.schemaName)}`);
      }),
    };

    const app = await createContractApp({
      llmProvider,
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-200-complete')
        .send({ prompt: '3 chill instrumental tracks' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-contract-200-complete');
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: response.body as unknown,
      });

      const body = response.body as AssembledPlaylist;
      expect(body.fulfillment).toMatchObject({
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
      });
      expect(body.metrics.retryOutcome).toBe('not_needed');
      expect(body.tracks.map((track) => track.previewSource)).toEqual(
        expect.arrayContaining(['deezer', 'itunes', 'none']),
      );
      const silentTrack = body.tracks.find((track) => track.previewSource === 'none');
      expect(silentTrack).toMatchObject({
        isrc: null,
        coverUrl: null,
        previewUrl: null,
        previewSource: 'none',
      });
    } finally {
      await app.close();
    }
  });

  it('CA-1, CA-4 & CA-6: validates 200 OK partial playlist after fill_gaps retry (retryOutcome: succeeded)', async () => {
    const pass1Seeds = createTrackSeeds(2, { startId: 2100, prefix: 'PassOne', durationSec: 200 });
    const pass2Seeds = createTrackSeeds(1, { startId: 2200, prefix: 'PassTwo', durationSec: 200 });
    const catalog = createCatalogHandlers([...pass1Seeds, ...pass2Seeds]);

    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return Promise.resolve(
            buildPlanOutput(pass1Seeds, {
              constraints: { targetTrackCount: 5 },
            }) as never,
          );
        }
        if (req.schemaName === FILL_GAPS_SCHEMA_NAME) {
          return Promise.resolve(buildFillGapsOutput(pass2Seeds) as never);
        }
        throw new Error(`Unexpected schema: ${String(req.schemaName)}`);
      }),
    };

    const app = await createContractApp({
      llmProvider,
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: '5 rare underground ambient songs' })
        .expect(200);

      expect(response.headers[REQUEST_ID_HEADER]).toBeTruthy();
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: response.body as unknown,
      });

      const body = response.body as AssembledPlaylist;
      expect(body.fulfillment).toEqual({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 2,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      });
      expect(body.metrics).toMatchObject({
        llmCalls: 2,
        retryCount: 1,
        retryOutcome: 'succeeded',
      });
    } finally {
      await app.close();
    }
  });

  it('CA-1, CA-4 & CA-6: validates 200 OK partial playlist when retry is skipped due to insufficient budget', async () => {
    const pass1Seeds = createTrackSeeds(2, { startId: 2300, prefix: 'Budget', durationSec: 200 });
    const catalog = createCatalogHandlers(pass1Seeds);
    const generateStructured = vi.fn((req: LlmStructuredRequest<unknown>) => {
      if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return Promise.resolve(
          buildPlanOutput(pass1Seeds, {
            constraints: { targetTrackCount: 5 },
          }) as never,
        );
      }
      throw new Error(`fill_gaps should have been skipped, got ${String(req.schemaName)}`);
    });

    const app = await createContractApp({
      llmProvider: { generateStructured },
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
      envOverrides: {
        // Below MIN_REMAINING_BUDGET_MS (2000ms), so fill_gaps skips with 0 retry calls.
        REQUEST_TIMEOUT_MS: '1500',
      },
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: '5 fast chill beats' })
        .expect(200);

      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: response.body as unknown,
      });

      const body = response.body as AssembledPlaylist;
      expect(generateStructured).toHaveBeenCalledTimes(1);
      expect(body.fulfillment).toMatchObject({
        status: 'partial',
        reason: 'insufficient_tracks',
        missingTracks: 3,
      });
      expect(body.metrics).toMatchObject({
        llmCalls: 1,
        retryCount: 0,
        retryOutcome: 'skipped_budget',
      });
    } finally {
      await app.close();
    }
  });

  it('CA-2 & CA-6: validates 200 OK combined mode when targetTrackCount is met but duration is outside ±5% tolerance', async () => {
    const seeds = createTrackSeeds(3, { startId: 2400, prefix: 'Combined', durationSec: 180 });
    const catalog = createCatalogHandlers(seeds);
    const generateStructured = vi.fn((req: LlmStructuredRequest<unknown>) => {
      if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return Promise.resolve(
          buildPlanOutput(seeds, {
            constraints: {
              targetTrackCount: 3,
              targetDurationSec: 900,
            },
          }) as never,
        );
      }
      throw new Error(`Combined mode with exact count should not retry: ${String(req.schemaName)}`);
    });

    const app = await createContractApp({
      llmProvider: { generateStructured },
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
    });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: '3 upbeat songs totaling 15 minutes' })
        .expect(200);

      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: response.body as unknown,
      });

      const body = response.body as AssembledPlaylist;
      expect(generateStructured).toHaveBeenCalledTimes(1);
      expect(body.fulfillment).toEqual({
        status: 'partial',
        reason: 'duration_outside_tolerance',
        missingTracks: 0,
        missingDurationSec: 360,
        durationDeltaSec: -360,
        durationWithinTolerance: false,
      });
      expect(body.metrics).toMatchObject({
        llmCalls: 1,
        retryCount: 0,
        retryOutcome: 'not_needed',
      });
    } finally {
      await app.close();
    }
  });

  it('CA-3 & CA-6: validates Unicode prompt boundaries (999, 1000 pass; 1001 and <3 return 400 with 0 LLM calls)', async () => {
    const seeds = createTrackSeeds(3, { startId: 2500, prefix: 'Unicode', durationSec: 200 });
    const catalog = createCatalogHandlers(seeds);
    const generateStructured = vi.fn(() =>
      Promise.resolve(
        buildPlanOutput(seeds, {
          constraints: { targetTrackCount: 3 },
        }) as never,
      ),
    );

    const app = await createContractApp({
      llmProvider: { generateStructured },
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
    });

    try {
      // 500 astral emojis (1000 UTF-16 units) + 200 accented + 299 ASCII = 999 Unicode code points
      const prompt999 = `  ${'😀'.repeat(500)}${'é'.repeat(200)}${'a'.repeat(299)}  `;
      // 501 astral emojis (1002 UTF-16 units) + 200 accented + 299 ASCII = 1000 Unicode code points
      const prompt1000 = `  ${'😀'.repeat(501)}${'é'.repeat(200)}${'a'.repeat(299)}  `;
      // 1001 Unicode code points
      const prompt1001 = `  ${'😀'.repeat(501)}${'é'.repeat(200)}${'a'.repeat(300)}  `;
      // 2 Unicode code points (4 UTF-16 units)
      const promptTooShort = '  😀😀  ';

      expect(Array.from(prompt999.trim()).length).toBe(999);
      expect(Array.from(prompt1000.trim()).length).toBe(1000);
      expect(prompt1000.trim().length).toBeGreaterThan(1000);
      expect(Array.from(prompt1001.trim()).length).toBe(1001);

      const res999 = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: prompt999 })
        .expect(200);
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: res999.body as unknown,
      });

      const res1000 = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: prompt1000 })
        .expect(200);
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 200,
        body: res1000.body as unknown,
      });

      expect(generateStructured).toHaveBeenCalledTimes(2);
      generateStructured.mockClear();

      for (const invalidPrompt of [prompt1001, promptTooShort]) {
        const invalidRes = await request(app.getHttpServer())
          .post('/playlists/generate')
          .set(REQUEST_ID_HEADER, 'trace-unicode-400')
          .send({ prompt: invalidPrompt })
          .expect(400);

        expect(invalidRes.headers[REQUEST_ID_HEADER]).toBe('trace-unicode-400');
        assertMatchesOpenApiResponse(document, {
          path: '/playlists/generate',
          method: 'post',
          status: 400,
          body: invalidRes.body as unknown,
        });

        const envelope = invalidRes.body as ErrorEnvelope;
        expect(envelope.error.code).toBe('VALIDATION_ERROR');
        expect(Array.isArray(envelope.error.details)).toBe(true);
      }

      expect(generateStructured).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('CA-1 & CA-6: validates 422 INSUFFICIENT_TRACKS when no valid tracks can be resolved', async () => {
    const unresolvedSeeds = createTrackSeeds(3, { startId: 2600, prefix: 'Missing' });
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn((req: LlmStructuredRequest<unknown>) => {
        if (req.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return Promise.resolve(
            buildPlanOutput(unresolvedSeeds, {
              constraints: { targetTrackCount: 3 },
            }) as never,
          );
        }
        return Promise.resolve(buildFillGapsOutput(unresolvedSeeds) as never);
      }),
    };

    const app = await createContractApp({ llmProvider });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-422')
        .send({ prompt: 'songs that do not exist in catalog' })
        .expect(422);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-contract-422');
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 422,
        body: response.body as unknown,
      });

      const envelope = response.body as ErrorEnvelope;
      expect(envelope.error.code).toBe('INSUFFICIENT_TRACKS');
      expect(envelope.error.details).toMatchObject({
        resolvedCount: 0,
        retryCount: 1,
      });
    } finally {
      await app.close();
    }
  });

  it('CA-5 & CA-6: validates 429 RATE_LIMITED with Retry-After and contrasts with exported OpenAPI example', async () => {
    const seeds = createTrackSeeds(2, { startId: 2700, prefix: 'RateLimit' });
    const catalog = createCatalogHandlers(seeds);
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() =>
        Promise.resolve(buildPlanOutput(seeds, { constraints: { targetTrackCount: 2 } }) as never),
      ),
    };

    const app = await createContractApp({
      llmProvider,
      deezerFetch: catalog.deezerFetch,
      itunesFetch: catalog.itunesFetch,
      envOverrides: {
        RATE_LIMIT_MAX: '1',
        RATE_LIMIT_TTL_MS: '60000',
      },
    });

    try {
      await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: '2 energetic workout tracks' })
        .expect(200);

      const limitedRes = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-429-rate')
        .send({ prompt: '2 energetic workout tracks' })
        .expect(429);

      expect(limitedRes.headers[REQUEST_ID_HEADER]).toBe('trace-contract-429-rate');
      expect(limitedRes.headers['retry-after']).toBeDefined();
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 429,
        body: limitedRes.body as unknown,
      });

      const responseDoc = document.paths['/playlists/generate']?.post?.responses['429'];
      const rateLimitedExample =
        responseDoc && 'content' in responseDoc
          ? (
              responseDoc.content?.['application/json']?.examples?.rateLimited as
                { value?: ErrorEnvelope } | undefined
            )?.value
          : undefined;
      expect(rateLimitedExample?.error.code).toBe('RATE_LIMITED');
      expect((limitedRes.body as ErrorEnvelope).error.code).toBe(rateLimitedExample?.error.code);
    } finally {
      await app.close();
    }
  });

  it('CA-5 & CA-6: validates 429 LLM_QUOTA_EXCEEDED without Retry-After and contrasts with exported OpenAPI example', async () => {
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() =>
        Promise.reject(
          new DomainException(
            'LLM_QUOTA_EXCEEDED',
            'Gemini quota exceeded',
            HttpStatus.TOO_MANY_REQUESTS,
          ),
        ),
      ),
    };

    const app = await createContractApp({ llmProvider });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-429-quota')
        .send({ prompt: 'ambient music for coding' })
        .expect(429);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-contract-429-quota');
      expect(response.headers['retry-after']).toBeUndefined();
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 429,
        body: response.body as unknown,
      });

      const responseDoc = document.paths['/playlists/generate']?.post?.responses['429'];
      const quotaExample =
        responseDoc && 'content' in responseDoc
          ? (
              responseDoc.content?.['application/json']?.examples?.llmQuotaExceeded as
                { value?: ErrorEnvelope } | undefined
            )?.value
          : undefined;
      expect(quotaExample?.error.code).toBe('LLM_QUOTA_EXCEEDED');
      expect((response.body as ErrorEnvelope).error.code).toBe(quotaExample?.error.code);
    } finally {
      await app.close();
    }
  });

  it('CA-5 & CA-6: validates 500 INTERNAL_ERROR for unexpected failures and contrasts with exported OpenAPI example', async () => {
    const llmProvider: LlmProvider = {
      generateStructured: vi.fn(() => Promise.reject(new Error('Unexpected internal failure'))),
    };

    const app = await createContractApp({ llmProvider });

    try {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-500')
        .send({ prompt: 'indie rock roadtrip' })
        .expect(500);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-contract-500');
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 500,
        body: response.body as unknown,
      });

      const responseDoc = document.paths['/playlists/generate']?.post?.responses['500'];
      const internalExample =
        responseDoc && 'content' in responseDoc
          ? (
              responseDoc.content?.['application/json']?.examples?.internalError as
                { value?: ErrorEnvelope } | undefined
            )?.value
          : undefined;
      expect(internalExample?.error.code).toBe('INTERNAL_ERROR');
      expect((response.body as ErrorEnvelope).error.code).toBe(internalExample?.error.code);
    } finally {
      await app.close();
    }
  });

  it('CA-6: validates 503 LLM_UNAVAILABLE and 504 REQUEST_TIMEOUT against openapi/openapi.json', async () => {
    const unavailableApp = await createContractApp({
      llmProvider: {
        generateStructured: vi.fn(() =>
          Promise.reject(
            new DomainException(
              'LLM_UNAVAILABLE',
              'Gemini service unavailable',
              HttpStatus.SERVICE_UNAVAILABLE,
            ),
          ),
        ),
      },
    });

    try {
      const res503 = await request(unavailableApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-503')
        .send({ prompt: 'jazz piano evening' })
        .expect(503);

      expect(res503.headers[REQUEST_ID_HEADER]).toBe('trace-contract-503');
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 503,
        body: res503.body as unknown,
      });
      expect((res503.body as ErrorEnvelope).error.code).toBe('LLM_UNAVAILABLE');
    } finally {
      await unavailableApp.close();
    }

    const timeoutApp = await createContractApp({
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
      const res504 = await request(timeoutApp.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-contract-504')
        .send({ prompt: 'slow timeout request' })
        .expect(504);

      expect(res504.headers[REQUEST_ID_HEADER]).toBe('trace-contract-504');
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 504,
        body: res504.body as unknown,
      });
      expect((res504.body as ErrorEnvelope).error.code).toBe('REQUEST_TIMEOUT');
    } finally {
      await timeoutApp.close();
    }
  });

  it('CA-5 & CA-6: validates every exported example in openapi/openapi.json for POST /playlists/generate', () => {
    const responses = document.paths['/playlists/generate']?.post?.responses;
    expect(responses).toBeDefined();

    for (const status of [200, 400, 422, 429, 500, 503, 504]) {
      const response = responses?.[String(status)];
      expect(response && 'content' in response, `status ${status} should define content`).toBe(
        true,
      );
      if (!response || !('content' in response)) continue;

      const examples = response.content?.['application/json']?.examples;
      const entries = Object.entries(examples ?? {});
      expect(entries.length, `status ${status} should define at least one example`).toBeGreaterThan(
        0,
      );

      for (const [exampleName, exampleObj] of entries) {
        expect(
          exampleObj && 'value' in exampleObj,
          `example ${status}.${exampleName} should define value`,
        ).toBe(true);
        if (exampleObj && 'value' in exampleObj) {
          assertMatchesOpenApiResponse(document, {
            path: '/playlists/generate',
            method: 'post',
            status,
            body: exampleObj.value,
          });
        }
      }
    }
  });

  it('CA-6: negative validator checks report exact JSONPath when required fields are missing or non-nullable fields are null', () => {
    const okSchema = getResponseSchema(document, 200);
    const errorSchema = getResponseSchema(document, 500);

    const validPlaylistSample = {
      title: 'Night Drive',
      moodSummary: 'Synthwave beats for late night drives.',
      coverCollageUrls: ['https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg'],
      totalDurationSec: 200,
      trackCount: 1,
      fulfillment: {
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      },
      constraintsApplied: {
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['synthwave'],
      },
      attribution: {
        providers: ['deezer'],
        deezer: { name: 'Deezer', url: 'https://www.deezer.com' },
      },
      metrics: {
        llmCalls: 1,
        retryCount: 0,
        retryOutcome: 'not_needed',
        resolvedCount: 1,
        fallbackUsedCount: 0,
        latencyMs: 500,
      },
      tracks: [
        {
          isrc: null,
          deezerTrackId: '101',
          title: 'Neon Highway',
          artist: 'Midnight Pulse',
          album: 'Outrun',
          durationSec: 200,
          explicit: false,
          popularityRank: 400000,
          coverUrl: null,
          previewUrl: null,
          previewSource: 'none',
          externalUrl: 'https://www.deezer.com/track/101',
        },
      ],
    };

    expect(validateAgainstOpenApiSchema(document, okSchema, validPlaylistSample)).toEqual([]);

    const missingTrackTitle = structuredClone(validPlaylistSample);
    delete (missingTrackTitle.tracks[0] as Record<string, unknown>).title;
    const trackTitleErrors = validateAgainstOpenApiSchema(document, okSchema, missingTrackTitle);
    expect(trackTitleErrors.some((err) => err.path === '$.tracks[0].title')).toBe(true);

    const missingFulfillmentStatus = structuredClone(validPlaylistSample);
    delete (missingFulfillmentStatus.fulfillment as Record<string, unknown>).status;
    const fulfillmentErrors = validateAgainstOpenApiSchema(
      document,
      okSchema,
      missingFulfillmentStatus,
    );
    expect(fulfillmentErrors.some((err) => err.path === '$.fulfillment.status')).toBe(true);

    const nullTitle = { ...structuredClone(validPlaylistSample), title: null };
    const nullTitleErrors = validateAgainstOpenApiSchema(document, okSchema, nullTitle);
    expect(nullTitleErrors.some((err) => err.path === '$.title')).toBe(true);

    const missingRequestId = {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    };
    const errorEnvelopeErrors = validateAgainstOpenApiSchema(
      document,
      errorSchema,
      missingRequestId,
    );
    expect(errorEnvelopeErrors.some((err) => err.path === '$.error.requestId')).toBe(true);
    expect(() =>
      assertMatchesOpenApiResponse(document, {
        path: '/playlists/generate',
        method: 'post',
        status: 500,
        body: missingRequestId,
      }),
    ).toThrow('$.error.requestId');
  });
});
