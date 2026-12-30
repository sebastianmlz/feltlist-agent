import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HttpStatus, type INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  ReferenceObject,
  SchemaObject,
} from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FULFILLMENT_REASONS,
  PLAYLIST_FULFILLMENT_STATUSES,
  PlaylistGraphRunner,
  RETRY_OUTCOMES,
  type AssembledPlaylist,
  type PlaylistGraphStateType,
} from '@/agent';
import { AppModule } from '@/app.module';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { AppShutdownService, DomainException, REQUEST_ID_HEADER } from '@/common';
import { APP_ENV_TOKEN, parseEnv } from '@/config';
import { GenerationLimiterService } from '@/playlists';
import { buildOpenApiDocument } from '@/swagger';

function createAssembledPlaylist(): AssembledPlaylist {
  return {
    title: 'Late Night Lofi Study',
    moodSummary: 'Warm, mellow lofi beats for focused study sessions.',
    coverCollageUrls: [
      'https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg',
      'https://e-cdns-images.dzcdn.net/images/cover/2/250x250.jpg',
    ],
    totalDurationSec: 390,
    trackCount: 2,
    fulfillment: {
      status: 'partial',
      reason: 'insufficient_duration',
      missingTracks: 0,
      missingDurationSec: 1410,
      durationDeltaSec: -1410,
      durationWithinTolerance: false,
    },
    constraintsApplied: {
      targetDurationSec: 1800,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['lofi', 'chill', 'study'],
    },
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    metrics: {
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'not_needed',
      resolvedCount: 2,
      fallbackUsedCount: 0,
      latencyMs: 1120,
    },
    tracks: [
      {
        isrc: 'USRC17607839',
        deezerTrackId: '101',
        title: 'Midnight Desk',
        artist: 'Loft Tape',
        album: 'Quiet Hours',
        durationSec: 195,
        explicit: false,
        popularityRank: 410000,
        coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg',
        previewUrl: 'https://cdns-preview.dzcdn.net/stream/1.mp3',
        previewSource: 'deezer',
        externalUrl: 'https://www.deezer.com/track/101',
        reason: 'Relaxed beat for studying.',
      },
      {
        isrc: null,
        deezerTrackId: '102',
        title: 'Rain On Glass',
        artist: 'Paper Clouds',
        album: 'Soft Focus',
        durationSec: 195,
        explicit: false,
        popularityRank: 280000,
        coverUrl: null,
        previewUrl: null,
        previewSource: 'none',
        externalUrl: 'https://www.deezer.com/track/102',
      },
    ],
  };
}

function createGraphState(
  prompt: string,
  finalPlaylist: AssembledPlaylist | null,
): PlaylistGraphStateType {
  return {
    prompt,
    title: finalPlaylist?.title ?? '',
    moodSummary: finalPlaylist?.moodSummary ?? '',
    constraints: finalPlaylist?.constraintsApplied ?? null,
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: finalPlaylist?.tracks ?? [],
    unresolvedProposals: [],
    attribution: finalPlaylist?.attribution ?? {
      providers: [],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: finalPlaylist?.tracks ?? [],
    rejectedTracks: [],
    gapReport: null,
    retryCount: 0,
    retryOutcome: finalPlaylist?.metrics.retryOutcome ?? 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1000,
    },
    finalPlaylist,
  };
}

function isSchemaObject(
  schema: SchemaObject | ReferenceObject | undefined,
): schema is SchemaObject {
  return schema !== undefined && !('$ref' in schema);
}

describe('AppController (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(parseEnv({ ...process.env, RATE_LIMIT_MAX: '100' }))
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  beforeEach(() => {
    runMock.mockReset();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET / returns service metadata and generates x-request-id header', async () => {
    const response = await request(app.getHttpServer()).get('/').expect(200);
    expect(response.body).toEqual({
      service: 'feltlist-agent',
      status: 'ok',
    });
    expect(response.headers[REQUEST_ID_HEADER]).toBeTruthy();
  });

  it('propagates valid incoming x-request-id header and returns unified 404 envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/does-not-exist')
      .set(REQUEST_ID_HEADER, 'trace-abc-123')
      .expect(404);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-abc-123');
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Cannot GET /does-not-exist',
        requestId: 'trace-abc-123',
      },
    });
  });

  it('GET /health returns typed health payload', async () => {
    const response = await request(app.getHttpServer()).get('/health').expect(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      version: expect.stringMatching(/^\d+\.\d+\.\d+/) as unknown,
    });
    expect(typeof (response.body as { uptimeSec: unknown }).uptimeSec).toBe('number');
  });

  it('CA-2: GET /health/ready returns 200 ready payload in normal operation without external network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during health probe');
    });

    try {
      const response = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(response.body).toMatchObject({
        status: 'ready',
        version: expect.stringMatching(/^\d+\.\d+\.\d+/) as unknown,
      });
      expect(typeof (response.body as { uptimeSec: unknown }).uptimeSec).toBe('number');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('CA-1: POST /playlists/generate trims prompt, invokes PlaylistGraphRunner and returns 200 with v1.0.0 payload', async () => {
    const playlist = createAssembledPlaylist();
    runMock.mockResolvedValue(createGraphState('chill lofi for studying', playlist));

    const response = await request(app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: '  chill lofi for studying  ' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBeTruthy();
    expect(response.body).toEqual(playlist);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith(
      'chill lofi for studying',
      expect.objectContaining({
        signal: expect.any(AbortSignal) as AbortSignal,
        deadlineAtMs: expect.any(Number) as number,
      }),
    );
  });

  it('CA-4: POST /playlists/generate exposes metrics.retryOutcome in 200 response', async () => {
    const base = createAssembledPlaylist();
    const playlist: AssembledPlaylist = {
      ...base,
      metrics: {
        ...base.metrics,
        llmCalls: 1,
        retryCount: 0,
        retryOutcome: 'skipped_budget',
      },
    };
    runMock.mockResolvedValue(createGraphState('chill lofi for studying', playlist));

    const response = await request(app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill lofi for studying' })
      .expect(200);

    expect(
      (
        response.body as {
          metrics?: { llmCalls: number; retryCount: number; retryOutcome: string };
        }
      ).metrics,
    ).toMatchObject({
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'skipped_budget',
    });
  });

  it('CA-1 & CA-2: POST /playlists/generate exposes fulfillment for complete, partial, and combined duration_outside_tolerance responses', async () => {
    const base = createAssembledPlaylist();
    const cases: Array<{ label: string; playlist: AssembledPlaylist }> = [
      {
        label: 'complete',
        playlist: {
          ...base,
          totalDurationSec: 1800,
          fulfillment: {
            status: 'complete',
            reason: null,
            missingTracks: 0,
            missingDurationSec: 0,
            durationDeltaSec: 0,
            durationWithinTolerance: true,
          },
        },
      },
      {
        label: 'partial insufficient_tracks',
        playlist: {
          ...base,
          constraintsApplied: {
            targetTrackCount: 3,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['lofi'],
          },
          fulfillment: {
            status: 'partial',
            reason: 'insufficient_tracks',
            missingTracks: 1,
            missingDurationSec: 0,
            durationDeltaSec: null,
            durationWithinTolerance: null,
          },
        },
      },
      {
        label: 'combined duration_outside_tolerance',
        playlist: {
          ...base,
          constraintsApplied: {
            targetTrackCount: 2,
            targetDurationSec: 600,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['lofi'],
          },
          totalDurationSec: 390,
          fulfillment: {
            status: 'partial',
            reason: 'duration_outside_tolerance',
            missingTracks: 0,
            missingDurationSec: 210,
            durationDeltaSec: -210,
            durationWithinTolerance: false,
          },
        },
      },
    ];

    for (const { playlist } of cases) {
      runMock.mockResolvedValueOnce(createGraphState('chill lofi for studying', playlist));
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .send({ prompt: 'chill lofi for studying' })
        .expect(200);

      expect((response.body as { fulfillment?: unknown }).fulfillment).toEqual(
        playlist.fulfillment,
      );
    }
  });

  it.each([
    { label: 'empty body', payload: {} },
    { label: 'empty prompt', payload: { prompt: '' } },
    { label: 'whitespace-only prompt', payload: { prompt: '   ' } },
    { label: 'prompt shorter than 3 chars after trim', payload: { prompt: '  ab  ' } },
    { label: 'prompt longer than 1000 chars', payload: { prompt: 'a'.repeat(1001) } },
    { label: 'non-string prompt', payload: { prompt: 123 } },
    { label: 'null prompt', payload: { prompt: null } },
    { label: 'unexpected extra property', payload: { prompt: 'chill lofi', extra: true } },
  ])(
    'CA-2: POST /playlists/generate returns 400 VALIDATION_ERROR for invalid payload ($label)',
    async ({ payload }) => {
      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-validation-1')
        .send(payload)
        .expect(400);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-validation-1');
      expect(response.body).toMatchObject({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          requestId: 'trace-validation-1',
        },
      });
      const details = (response.body as { error?: { details?: unknown } }).error?.details;
      expect(Array.isArray(details)).toBe(true);
      expect((details as unknown[]).length).toBeGreaterThan(0);
      expect(runMock).not.toHaveBeenCalled();
    },
  );

  it('CA-2: POST /playlists/generate returns 400 VALIDATION_ERROR for non-object JSON body ([])', async () => {
    const response = await request(app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'trace-non-object-1')
      .send([])
      .expect(400);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-non-object-1');
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        requestId: 'trace-non-object-1',
      },
    });
    expect(runMock).not.toHaveBeenCalled();
  });

  it('CA-2: POST /playlists/generate returns 400 VALIDATION_ERROR for malformed JSON body', async () => {
    const response = await request(app.getHttpServer())
      .post('/playlists/generate')
      .set('Content-Type', 'application/json')
      .send('{"prompt": "chill lofi"')
      .expect(400);

    const requestId = response.headers[REQUEST_ID_HEADER];
    expect(typeof requestId).toBe('string');
    expect(requestId).toBeTruthy();
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        requestId,
      },
    });
    expect(runMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: '422 INSUFFICIENT_TRACKS',
      status: HttpStatus.UNPROCESSABLE_ENTITY,
      code: 'INSUFFICIENT_TRACKS' as const,
      message: 'No valid tracks could be assembled',
      details: { found: 0 },
    },
    {
      label: '429 LLM_QUOTA_EXCEEDED',
      status: HttpStatus.TOO_MANY_REQUESTS,
      code: 'LLM_QUOTA_EXCEEDED' as const,
      message: 'Gemini quota exceeded',
      details: undefined,
    },
    {
      label: '503 LLM_UNAVAILABLE',
      status: HttpStatus.SERVICE_UNAVAILABLE,
      code: 'LLM_UNAVAILABLE' as const,
      message: 'Gemini service unavailable',
      details: undefined,
    },
  ])(
    'CA-4: POST /playlists/generate propagates DomainException ($label) with unified error envelope',
    async ({ status, code, message, details }) => {
      runMock.mockRejectedValue(new DomainException(code, message, status, details));

      const response = await request(app.getHttpServer())
        .post('/playlists/generate')
        .set(REQUEST_ID_HEADER, 'trace-domain-1')
        .send({ prompt: 'chill lofi for studying' })
        .expect(status);

      expect(response.headers[REQUEST_ID_HEADER]).toBe('trace-domain-1');
      expect(response.body).toEqual({
        error: {
          code,
          message,
          requestId: 'trace-domain-1',
          ...(details !== undefined ? { details } : {}),
        },
      });
    },
  );

  it('CA-3: OpenAPI document and exported openapi/openapi.json document POST /playlists/generate contract', () => {
    const liveDocument = JSON.parse(JSON.stringify(buildOpenApiDocument(app))) as OpenAPIObject;
    const exportedPath = resolve(process.cwd(), 'openapi', 'openapi.json');
    const exportedDocument = JSON.parse(readFileSync(exportedPath, 'utf8')) as OpenAPIObject;

    expect(liveDocument.tags).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'playlists' })]),
    );

    const generatePost = liveDocument.paths['/playlists/generate']?.post;
    expect(generatePost).toBeDefined();
    expect(generatePost?.tags).toContain('playlists');

    const requestBody = generatePost?.requestBody;
    expect(requestBody && 'content' in requestBody).toBe(true);
    if (requestBody && 'content' in requestBody) {
      expect(requestBody.content['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/GeneratePlaylistRequestDto',
      });
    }

    const okResponse = generatePost?.responses['200'];
    expect(okResponse && 'content' in okResponse).toBe(true);
    if (okResponse && 'content' in okResponse) {
      expect(okResponse.content?.['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/GeneratePlaylistResponseDto',
      });
    }

    for (const errorStatus of ['400', '422', '429', '500', '503', '504']) {
      const errorResponse = generatePost?.responses[errorStatus];
      expect(errorResponse && 'content' in errorResponse).toBe(true);
      if (errorResponse && 'content' in errorResponse) {
        expect(errorResponse.content?.['application/json']?.schema).toEqual({
          $ref: '#/components/schemas/ErrorEnvelopeDto',
        });
      }
    }

    const trackSchema = liveDocument.components?.schemas?.PlaylistTrackDto;
    expect(isSchemaObject(trackSchema)).toBe(true);
    if (isSchemaObject(trackSchema)) {
      for (const nullableField of ['isrc', 'coverUrl', 'previewUrl']) {
        const property = trackSchema.properties?.[nullableField];
        expect(isSchemaObject(property)).toBe(true);
        if (isSchemaObject(property)) {
          expect(property.type).toBe('string');
          expect(property.nullable).toBe(true);
        }
      }
    }

    const metricsSchema = liveDocument.components?.schemas?.PlaylistMetricsDto;
    expect(isSchemaObject(metricsSchema)).toBe(true);
    if (isSchemaObject(metricsSchema)) {
      const retryCountProperty = metricsSchema.properties?.retryCount;
      expect(isSchemaObject(retryCountProperty)).toBe(true);
      if (isSchemaObject(retryCountProperty)) {
        expect(retryCountProperty.type).toBe('number');
        expect(typeof retryCountProperty.description).toBe('string');
        expect((retryCountProperty.description ?? '').length).toBeGreaterThan(0);
      }

      const retryOutcomeProperty = metricsSchema.properties?.retryOutcome;
      expect(isSchemaObject(retryOutcomeProperty)).toBe(true);
      if (isSchemaObject(retryOutcomeProperty)) {
        expect(retryOutcomeProperty.type).toBe('string');
        expect(retryOutcomeProperty.enum).toEqual([...RETRY_OUTCOMES]);
        expect(retryOutcomeProperty.example).toBe('not_needed');
      }
      expect(metricsSchema.required).toContain('retryOutcome');
    }

    const responseSchema = liveDocument.components?.schemas?.GeneratePlaylistResponseDto;
    expect(isSchemaObject(responseSchema)).toBe(true);
    if (isSchemaObject(responseSchema)) {
      expect(responseSchema.properties?.fulfillment).toEqual({
        $ref: '#/components/schemas/PlaylistFulfillmentDto',
      });
      expect(responseSchema.required).toContain('fulfillment');
    }

    const fulfillmentSchema = liveDocument.components?.schemas?.PlaylistFulfillmentDto;
    expect(isSchemaObject(fulfillmentSchema)).toBe(true);
    if (isSchemaObject(fulfillmentSchema)) {
      const statusProperty = fulfillmentSchema.properties?.status;
      expect(isSchemaObject(statusProperty)).toBe(true);
      if (isSchemaObject(statusProperty)) {
        expect(statusProperty.enum).toEqual([...PLAYLIST_FULFILLMENT_STATUSES]);
      }

      const reasonProperty = fulfillmentSchema.properties?.reason;
      expect(isSchemaObject(reasonProperty)).toBe(true);
      if (isSchemaObject(reasonProperty)) {
        expect(reasonProperty.nullable).toBe(true);
        expect(reasonProperty.enum).toEqual([...FULFILLMENT_REASONS]);
      }

      for (const requiredField of [
        'status',
        'reason',
        'missingTracks',
        'missingDurationSec',
        'durationDeltaSec',
        'durationWithinTolerance',
      ]) {
        expect(fulfillmentSchema.required).toContain(requiredField);
      }
    }

    expect(exportedDocument).toEqual(liveDocument);
  });

  it('CA-5: OpenAPI document and exported openapi/openapi.json document 429 causes, 500, Retry-After, X-Request-Id, and polymorphic ErrorDetailDto.details', () => {
    const liveDocument = JSON.parse(JSON.stringify(buildOpenApiDocument(app))) as OpenAPIObject;
    const exportedPath = resolve(process.cwd(), 'openapi', 'openapi.json');
    const exportedDocument = JSON.parse(readFileSync(exportedPath, 'utf8')) as OpenAPIObject;

    const generatePost = exportedDocument.paths['/playlists/generate']?.post;
    expect(generatePost).toBeDefined();

    expect(generatePost?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          in: 'header',
          name: 'X-Request-Id',
          required: false,
        }),
      ]),
    );

    for (const status of ['200', '400', '422', '429', '500', '503', '504'] as const) {
      const response = generatePost?.responses[status];
      expect(response && 'headers' in response, `response ${status} should define headers`).toBe(
        true,
      );
      if (response && 'headers' in response) {
        expect(
          response.headers?.['X-Request-Id'],
          `response ${status} should document X-Request-Id header`,
        ).toBeDefined();
      }
      if (response && 'content' in response) {
        const examples = response.content?.['application/json']?.examples;
        expect(
          Object.keys(examples ?? {}).length,
          `response ${status} should include concrete examples`,
        ).toBeGreaterThan(0);
      }
    }

    const tooManyRequests = generatePost?.responses['429'];
    expect(tooManyRequests && 'content' in tooManyRequests).toBe(true);
    if (tooManyRequests && 'content' in tooManyRequests) {
      expect(tooManyRequests.description).toContain('RATE_LIMITED');
      expect(tooManyRequests.description).toContain('LLM_QUOTA_EXCEEDED');
      expect(tooManyRequests.headers?.['Retry-After']).toBeDefined();

      const examples = tooManyRequests.content?.['application/json']?.examples;
      expect(examples?.rateLimited).toMatchObject({
        value: { error: { code: 'RATE_LIMITED' } },
      });
      expect(examples?.llmQuotaExceeded).toMatchObject({
        value: { error: { code: 'LLM_QUOTA_EXCEEDED' } },
      });
    }

    const internalError = generatePost?.responses['500'];
    expect(internalError && 'content' in internalError).toBe(true);
    if (internalError && 'content' in internalError) {
      expect(internalError.content?.['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/ErrorEnvelopeDto',
      });
      expect(internalError.content?.['application/json']?.examples?.internalError).toMatchObject({
        value: { error: { code: 'INTERNAL_ERROR' } },
      });
    }

    const errorDetailSchema = exportedDocument.components?.schemas?.ErrorDetailDto;
    expect(isSchemaObject(errorDetailSchema)).toBe(true);
    if (isSchemaObject(errorDetailSchema)) {
      const detailsProperty = errorDetailSchema.properties?.details;
      expect(isSchemaObject(detailsProperty)).toBe(true);
      if (isSchemaObject(detailsProperty)) {
        expect(detailsProperty.oneOf).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'object' }),
            expect.objectContaining({
              type: 'array',
              items: expect.objectContaining({ type: 'string' }) as unknown,
            }),
          ]),
        );
      }
    }

    expect(exportedDocument).toEqual(liveDocument);
  });

  it('CA-2: OpenAPI document and exported openapi/openapi.json document GET /health/ready (200/503) and SERVICE_UNAVAILABLE', () => {
    const liveDocument = JSON.parse(JSON.stringify(buildOpenApiDocument(app))) as OpenAPIObject;
    const exportedPath = resolve(process.cwd(), 'openapi', 'openapi.json');
    const exportedDocument = JSON.parse(readFileSync(exportedPath, 'utf8')) as OpenAPIObject;

    const readinessGet = exportedDocument.paths['/health/ready']?.get;
    expect(readinessGet).toBeDefined();
    expect(readinessGet?.tags).toContain('health');

    const readyOk = readinessGet?.responses['200'];
    expect(readyOk && 'content' in readyOk).toBe(true);
    if (readyOk && 'content' in readyOk) {
      expect(readyOk.content?.['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/ReadinessResponseDto',
      });
    }

    const readyUnavailable = readinessGet?.responses['503'];
    expect(readyUnavailable && 'content' in readyUnavailable).toBe(true);
    if (readyUnavailable && 'content' in readyUnavailable) {
      expect(readyUnavailable.content?.['application/json']?.schema).toEqual({
        $ref: '#/components/schemas/ErrorEnvelopeDto',
      });
    }

    const readinessSchema = exportedDocument.components?.schemas?.ReadinessResponseDto;
    expect(isSchemaObject(readinessSchema)).toBe(true);
    if (isSchemaObject(readinessSchema)) {
      const statusProperty = readinessSchema.properties?.status;
      expect(isSchemaObject(statusProperty)).toBe(true);
      if (isSchemaObject(statusProperty)) {
        expect(statusProperty.enum).toEqual(['ready']);
      }
      expect(readinessSchema.required).toEqual(
        expect.arrayContaining(['status', 'version', 'uptimeSec']),
      );
    }

    const generateUnavailable =
      exportedDocument.paths['/playlists/generate']?.post?.responses['503'];
    expect(generateUnavailable && 'content' in generateUnavailable).toBe(true);
    if (generateUnavailable && 'content' in generateUnavailable) {
      expect(
        generateUnavailable.content?.['application/json']?.examples?.serviceShuttingDown,
      ).toMatchObject({
        value: { error: { code: 'SERVICE_UNAVAILABLE' } },
      });
    }

    const errorDetailSchema = exportedDocument.components?.schemas?.ErrorDetailDto;
    expect(isSchemaObject(errorDetailSchema)).toBe(true);
    if (isSchemaObject(errorDetailSchema)) {
      const codeProperty = errorDetailSchema.properties?.code;
      expect(isSchemaObject(codeProperty)).toBe(true);
      if (isSchemaObject(codeProperty)) {
        expect(codeProperty.enum).toContain('SERVICE_UNAVAILABLE');
      }
    }

    expect(exportedDocument).toEqual(liveDocument);
  });

  it('CA-2 & CA-3: app.close() drains an in-flight generation cleanly, flips /health/ready to 503 while keeping /health 200, and rejects new generations with 503 SERVICE_UNAVAILABLE', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during shutdown drain E2E test');
    });

    const playlist = createAssembledPlaylist();
    let resolveStarted!: () => void;
    const startedPromise = new Promise<void>((resolveStart) => {
      resolveStarted = resolveStart;
    });
    let releaseFirstGeneration!: () => void;
    const gatePromise = new Promise<void>((resolveGate) => {
      releaseFirstGeneration = resolveGate;
    });

    const isolatedRunMock = vi.fn<PlaylistGraphRunner['run']>(async (prompt) => {
      resolveStarted();
      await gatePromise;
      return createGraphState(prompt, playlist);
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          RATE_LIMIT_MAX: '100',
          SHUTDOWN_DRAIN_TIMEOUT_MS: '1000',
          REQUEST_TIMEOUT_MS: '15000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: isolatedRunMock })
      .compile();

    const isolatedApp: INestApplication<App> = moduleRef.createNestApplication();
    await isolatedApp.listen(0);

    const limiter = isolatedApp.get(GenerationLimiterService);
    const shutdown = isolatedApp.get(AppShutdownService);
    let closePromise: Promise<void> | undefined;

    try {
      const firstRequestPromise = request(isolatedApp.getHttpServer())
        .post('/playlists/generate')
        .set('Connection', 'close')
        .set(REQUEST_ID_HEADER, 'trace-drain-first')
        .send({ prompt: 'chill lofi for studying' })
        .then((response) => response);

      await startedPromise;
      expect(limiter.inFlight).toBe(1);
      expect(shutdown.inFlight).toBe(1);

      closePromise = isolatedApp.close();
      await vi.waitFor(() => {
        expect(shutdown.isShuttingDown).toBe(true);
      });
      expect(shutdown.isReady).toBe(false);

      const healthResponse = await request(isolatedApp.getHttpServer())
        .get('/health')
        .set('Connection', 'close')
        .expect(200);
      expect(healthResponse.body).toMatchObject({ status: 'ok' });

      const readinessResponse = await request(isolatedApp.getHttpServer())
        .get('/health/ready')
        .set('Connection', 'close')
        .set(REQUEST_ID_HEADER, 'trace-ready-503')
        .expect(503);
      expect(readinessResponse.headers[REQUEST_ID_HEADER]).toBe('trace-ready-503');
      expect(readinessResponse.body).toEqual({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service is shutting down',
          requestId: 'trace-ready-503',
        },
      });

      const rejectedSecondResponse = await request(isolatedApp.getHttpServer())
        .post('/playlists/generate')
        .set('Connection', 'close')
        .set(REQUEST_ID_HEADER, 'trace-drain-second')
        .send({ prompt: 'another playlist while shutting down' })
        .expect(503);
      expect(rejectedSecondResponse.headers[REQUEST_ID_HEADER]).toBe('trace-drain-second');
      expect(rejectedSecondResponse.body).toMatchObject({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          requestId: 'trace-drain-second',
        },
      });
      expect(isolatedRunMock).toHaveBeenCalledTimes(1);

      releaseFirstGeneration();

      const [firstResponse] = await Promise.all([firstRequestPromise, closePromise]);
      expect(firstResponse.status).toBe(200);
      expect(firstResponse.headers[REQUEST_ID_HEADER]).toBe('trace-drain-first');
      expect(firstResponse.body).toEqual(playlist);
      expect(limiter.inFlight).toBe(0);
      expect(shutdown.inFlight).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      releaseFirstGeneration();
      await (closePromise ?? isolatedApp.close());
      fetchSpy.mockRestore();
    }
  });

  it('CA-3: app.close() cancels an in-flight generation exceeding SHUTDOWN_DRAIN_TIMEOUT_MS, returns 503 SERVICE_UNAVAILABLE, and releases GenerationLimiterService', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during shutdown timeout E2E test');
    });

    let resolveStarted!: () => void;
    const startedPromise = new Promise<void>((resolveStart) => {
      resolveStarted = resolveStart;
    });
    let observedSignal: AbortSignal | undefined;

    const isolatedRunMock = vi.fn<PlaylistGraphRunner['run']>((_prompt, options) => {
      observedSignal = options?.signal;
      resolveStarted();
      return new Promise<PlaylistGraphStateType>(() => {
        // Simula una generación colgada que nunca resuelve por sí sola.
      });
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          RATE_LIMIT_MAX: '100',
          SHUTDOWN_DRAIN_TIMEOUT_MS: '120',
          REQUEST_TIMEOUT_MS: '15000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: isolatedRunMock })
      .compile();

    const isolatedApp: INestApplication<App> = moduleRef.createNestApplication();
    await isolatedApp.listen(0);

    const limiter = isolatedApp.get(GenerationLimiterService);
    const shutdown = isolatedApp.get(AppShutdownService);
    let closePromise: Promise<void> | undefined;

    try {
      const firstRequestPromise = request(isolatedApp.getHttpServer())
        .post('/playlists/generate')
        .set('Connection', 'close')
        .set(REQUEST_ID_HEADER, 'trace-drain-timeout')
        .send({ prompt: 'hung generation during shutdown' })
        .then((response) => response);

      await startedPromise;
      expect(limiter.inFlight).toBe(1);
      expect(shutdown.inFlight).toBe(1);

      const closeStartedAt = Date.now();
      closePromise = isolatedApp.close();

      const [firstResponse] = await Promise.all([firstRequestPromise, closePromise]);
      const closeElapsedMs = Date.now() - closeStartedAt;

      expect(observedSignal?.aborted).toBe(true);
      expect(firstResponse.status).toBe(503);
      expect(firstResponse.headers[REQUEST_ID_HEADER]).toBe('trace-drain-timeout');
      expect(firstResponse.body).toMatchObject({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          requestId: 'trace-drain-timeout',
        },
      });
      expect(limiter.inFlight).toBe(0);
      expect(shutdown.inFlight).toBe(0);
      expect(closeElapsedMs).toBeLessThan(2000);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await (closePromise ?? isolatedApp.close());
      fetchSpy.mockRestore();
    }
  });
});
