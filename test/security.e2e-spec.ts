import { All, Controller, HttpCode, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistGraphRunner, type AssembledPlaylist, type PlaylistGraphStateType } from '@/agent';
import { AppModule } from '@/app.module';
import { configureApp } from '@/app.setup';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { REQUEST_ID_HEADER } from '@/common';
import { APP_ENV_TOKEN, AppConfigService, parseEnv } from '@/config';

function parseHeaderList(value: string | string[] | undefined): string[] {
  if (!value) {
    return [];
  }
  const raw = Array.isArray(value) ? value.join(',') : value;
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function createAssembledPlaylist(): AssembledPlaylist {
  return {
    title: 'Late Night Lofi Study',
    moodSummary: 'Warm, mellow lofi beats for focused study sessions.',
    coverCollageUrls: ['https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg'],
    totalDurationSec: 195,
    trackCount: 1,
    fulfillment: {
      status: 'partial',
      reason: 'insufficient_duration',
      missingTracks: 0,
      missingDurationSec: 1605,
      durationDeltaSec: -1605,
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
      resolvedCount: 1,
      fallbackUsedCount: 0,
      latencyMs: 120,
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
    ],
  };
}

function createGraphState(
  prompt: string,
  finalPlaylist: AssembledPlaylist,
): PlaylistGraphStateType {
  return {
    prompt,
    title: finalPlaylist.title,
    moodSummary: finalPlaylist.moodSummary,
    constraints: finalPlaylist.constraintsApplied,
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: finalPlaylist.tracks,
    unresolvedProposals: [],
    attribution: finalPlaylist.attribution,
    validatedTracks: finalPlaylist.tracks,
    rejectedTracks: [],
    gapReport: null,
    retryCount: 0,
    retryOutcome: finalPlaylist.metrics.retryOutcome,
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1000,
    },
    finalPlaylist,
  };
}

describe('Security - Rate Limiting (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeEach(async () => {
    runMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          RATE_LIMIT_MAX: '2',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('CA-1: allows up to RATE_LIMIT_MAX requests to POST /playlists/generate and returns 429 RATE_LIMITED with x-request-id on the next request', async () => {
    const playlist = createAssembledPlaylist();
    runMock.mockResolvedValue(createGraphState('chill lofi beats', playlist));

    await request(app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill lofi beats' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill lofi beats' })
      .expect(200);

    const limitedResponse = await request(app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'trace-rate-limit-1')
      .send({ prompt: 'chill lofi beats' })
      .expect(429);

    expect(limitedResponse.headers[REQUEST_ID_HEADER]).toBe('trace-rate-limit-1');
    expect(limitedResponse.body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: expect.any(String) as unknown,
        requestId: 'trace-rate-limit-1',
      },
    });
    expect(runMock).toHaveBeenCalledTimes(2);
  });

  it('CA-1: allows up to RATE_LIMIT_MAX requests to GET / and returns 429 RATE_LIMITED on request N + 1', async () => {
    await request(app.getHttpServer()).get('/').expect(200);
    await request(app.getHttpServer()).get('/').expect(200);

    const limitedResponse = await request(app.getHttpServer()).get('/').expect(429);
    const requestId = limitedResponse.headers[REQUEST_ID_HEADER];

    expect(typeof requestId).toBe('string');
    expect(requestId).toBeTruthy();
    expect(limitedResponse.body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: expect.any(String) as unknown,
        requestId,
      },
    });
  });

  it('CA-1: exempts GET /health from rate limiting even after the IP exhausts its quota', async () => {
    await request(app.getHttpServer()).get('/').expect(200);
    await request(app.getHttpServer()).get('/').expect(200);

    const limitedResponse = await request(app.getHttpServer()).get('/').expect(429);
    expect(limitedResponse.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });

    const firstHealth = await request(app.getHttpServer()).get('/health').expect(200);
    expect(firstHealth.body).toMatchObject({ status: 'ok' });

    const secondHealth = await request(app.getHttpServer()).get('/health').expect(200);
    expect(secondHealth.body).toMatchObject({ status: 'ok' });

    const thirdHealth = await request(app.getHttpServer()).get('/health').expect(200);
    expect(thirdHealth.body).toMatchObject({ status: 'ok' });
  });
});

describe('Security - CORS (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeEach(async () => {
    runMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          CORS_ORIGINS: 'https://feltlist.app, https://preview.feltlist.app',
          RATE_LIMIT_MAX: '20',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app, app.get(AppConfigService));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('CA-2: echoes exact allowed Origin and exposes x-request-id and Retry-After for each origin in CORS_ORIGINS', async () => {
    const primaryResponse = await request(app.getHttpServer())
      .get('/')
      .set('Origin', 'https://feltlist.app')
      .expect(200);

    expect(primaryResponse.headers['access-control-allow-origin']).toBe('https://feltlist.app');
    expect(primaryResponse.headers['access-control-allow-credentials']).toBeUndefined();
    expect(parseHeaderList(primaryResponse.headers['access-control-expose-headers'])).toEqual(
      expect.arrayContaining([REQUEST_ID_HEADER.toLowerCase(), 'retry-after']),
    );

    const previewResponse = await request(app.getHttpServer())
      .get('/')
      .set('Origin', 'https://preview.feltlist.app')
      .expect(200);

    expect(previewResponse.headers['access-control-allow-origin']).toBe(
      'https://preview.feltlist.app',
    );
    expect(previewResponse.headers['access-control-allow-credentials']).toBeUndefined();
    expect(parseHeaderList(previewResponse.headers['access-control-expose-headers'])).toEqual(
      expect.arrayContaining([REQUEST_ID_HEADER.toLowerCase(), 'retry-after']),
    );
  });

  it('CA-2: handles preflight OPTIONS /playlists/generate with 204 and allowed methods/headers for allowed origins', async () => {
    const preflightResponse = await request(app.getHttpServer())
      .options('/playlists/generate')
      .set('Origin', 'https://feltlist.app')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', `Content-Type, ${REQUEST_ID_HEADER}`)
      .expect(204);

    expect(preflightResponse.headers['access-control-allow-origin']).toBe('https://feltlist.app');
    expect(preflightResponse.headers['access-control-allow-credentials']).toBeUndefined();
    expect(parseHeaderList(preflightResponse.headers['access-control-allow-methods'])).toEqual(
      expect.arrayContaining(['get', 'post', 'options']),
    );
    expect(parseHeaderList(preflightResponse.headers['access-control-allow-headers'])).toEqual(
      expect.arrayContaining(['content-type', 'accept', REQUEST_ID_HEADER.toLowerCase()]),
    );
  });

  it('CA-2: omits Access-Control-Allow-Origin for disallowed origins including deceptive prefixes and wrong schemes', async () => {
    const disallowedOrigins = [
      'https://evil.example',
      'https://feltlist.app.evil.com',
      'http://feltlist.app',
    ];

    for (const origin of disallowedOrigins) {
      const response = await request(app.getHttpServer()).get('/').set('Origin', origin);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('CA-2: omits Access-Control-Allow-Origin on preflight OPTIONS from a disallowed origin', async () => {
    const preflightResponse = await request(app.getHttpServer())
      .options('/playlists/generate')
      .set('Origin', 'https://feltlist.app.evil.com')
      .set('Access-Control-Request-Method', 'POST');

    expect(preflightResponse.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('CA-2: processes requests without an Origin header normally without CORS errors', async () => {
    const playlist = createAssembledPlaylist();
    runMock.mockResolvedValue(createGraphState('chill lofi beats', playlist));

    const rootResponse = await request(app.getHttpServer()).get('/').expect(200);
    expect(rootResponse.headers['access-control-allow-origin']).toBeUndefined();

    const generateResponse = await request(app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill lofi beats' })
      .expect(200);
    expect(generateResponse.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('Security - IP isolation in production (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeEach(async () => {
    runMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          NODE_ENV: 'production',
          GEMINI_API_KEY: 'test-key',
          LANGSMITH_TRACING: 'false',
          CORS_ORIGINS: 'https://feltlist.app',
          RATE_LIMIT_MAX: '2',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app, app.get(AppConfigService));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('CA-3: isolates rate-limit quotas per client IP via X-Forwarded-For when NODE_ENV is production', async () => {
    await request(app.getHttpServer()).get('/').set('X-Forwarded-For', '203.0.113.10').expect(200);
    await request(app.getHttpServer()).get('/').set('X-Forwarded-For', '203.0.113.10').expect(200);

    const limitedClientA = await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '203.0.113.10')
      .expect(429);
    expect(limitedClientA.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });

    await request(app.getHttpServer()).get('/').set('X-Forwarded-For', '203.0.113.20').expect(200);
    await request(app.getHttpServer()).get('/').set('X-Forwarded-For', '203.0.113.20').expect(200);
  });
});

@Controller('__test__/throttle-probe')
class ThrottleProbeController {
  @All()
  @HttpCode(200)
  handle(): { ok: true } {
    return { ok: true };
  }
}

describe('Security - OPTIONS throttling exemption (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();

  afterEach(() => {
    runMock.mockReset();
  });

  it('CA-1: skips OPTIONS requests in ThrottlerGuard without consuming handler quota or returning 429', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ThrottleProbeController],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          RATE_LIMIT_MAX: '2',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    const app: INestApplication<App> = moduleRef.createNestApplication();
    await app.init();

    try {
      await request(app.getHttpServer()).options('/__test__/throttle-probe').expect(200);
      await request(app.getHttpServer()).options('/__test__/throttle-probe').expect(200);
      await request(app.getHttpServer()).options('/__test__/throttle-probe').expect(200);

      await request(app.getHttpServer()).get('/__test__/throttle-probe').expect(200);
      await request(app.getHttpServer()).get('/__test__/throttle-probe').expect(200);
      const limitedGet = await request(app.getHttpServer())
        .get('/__test__/throttle-probe')
        .expect(429);
      expect(limitedGet.body).toMatchObject({
        error: {
          code: 'RATE_LIMITED',
        },
      });

      await request(app.getHttpServer()).options('/__test__/throttle-probe').expect(200);
    } finally {
      await app.close();
    }
  });

  it('CA-2: allows CORS preflight OPTIONS /playlists/generate with 204 before and after exhausting quota', async () => {
    const playlist = createAssembledPlaylist();
    runMock.mockResolvedValue(createGraphState('chill lofi beats', playlist));

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          CORS_ORIGINS: 'https://feltlist.app',
          RATE_LIMIT_MAX: '2',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    const app: INestApplication<App> = moduleRef.createNestApplication();
    configureApp(app, app.get(AppConfigService));
    await app.init();

    try {
      const preflightBefore = await request(app.getHttpServer())
        .options('/playlists/generate')
        .set('Origin', 'https://feltlist.app')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', `Content-Type, ${REQUEST_ID_HEADER}`)
        .expect(204);
      expect(preflightBefore.headers['access-control-allow-origin']).toBe('https://feltlist.app');

      await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('Origin', 'https://feltlist.app')
        .send({ prompt: 'chill lofi beats' })
        .expect(200);
      await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('Origin', 'https://feltlist.app')
        .send({ prompt: 'chill lofi beats' })
        .expect(200);
      await request(app.getHttpServer())
        .post('/playlists/generate')
        .set('Origin', 'https://feltlist.app')
        .send({ prompt: 'chill lofi beats' })
        .expect(429);

      const preflightAfter = await request(app.getHttpServer())
        .options('/playlists/generate')
        .set('Origin', 'https://feltlist.app')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', `Content-Type, ${REQUEST_ID_HEADER}`)
        .expect(204);
      expect(preflightAfter.headers['access-control-allow-origin']).toBe('https://feltlist.app');
    } finally {
      await app.close();
    }
  });
});

describe('Security - TRUST_PROXY_HOPS=2 (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeEach(async () => {
    runMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          NODE_ENV: 'production',
          GEMINI_API_KEY: 'test-key',
          LANGSMITH_TRACING: 'false',
          CORS_ORIGINS: 'https://feltlist.app',
          RATE_LIMIT_MAX: '2',
          RATE_LIMIT_TTL_MS: '60000',
          TRUST_PROXY_HOPS: '2',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app, app.get(AppConfigService));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('CA-3: respects the 2nd hop from the right of X-Forwarded-For and ignores spoofed leftmost IPs', async () => {
    await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.1, 203.0.113.10, 198.51.100.1')
      .expect(200);
    await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.2, 203.0.113.10, 198.51.100.1')
      .expect(200);

    const limitedClientA = await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.3, 203.0.113.10, 198.51.100.1')
      .expect(429);
    expect(limitedClientA.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });

    await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.1, 203.0.113.20, 198.51.100.1')
      .expect(200);
    await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.9, 203.0.113.20, 198.51.100.1')
      .expect(200);

    const limitedClientB = await request(app.getHttpServer())
      .get('/')
      .set('X-Forwarded-For', '192.0.2.10, 203.0.113.20, 198.51.100.1')
      .expect(429);
    expect(limitedClientB.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
      },
    });
  });
});

describe('Security - Canonicalized CORS_ORIGINS (e2e)', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let app: INestApplication<App>;

  beforeEach(async () => {
    runMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          ...process.env,
          CORS_ORIGINS:
            'HTTPS://FeltList.App:443/, http://preview.feltlist.app:80/, http://LocalHost:3000/',
          RATE_LIMIT_MAX: '20',
          RATE_LIMIT_TTL_MS: '60000',
        }),
      )
      .overrideProvider(PlaylistGraphRunner)
      .useValue({ run: runMock })
      .compile();

    app = moduleRef.createNestApplication();
    configureApp(app, app.get(AppConfigService));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('CA-4: responds 204 with canonical Access-Control-Allow-Origin for preflight OPTIONS when CORS_ORIGINS has uppercase, default ports, or trailing slash', async () => {
    const allowedOrigins = [
      'https://feltlist.app',
      'http://preview.feltlist.app',
      'http://localhost:3000',
    ];

    for (const origin of allowedOrigins) {
      const preflightResponse = await request(app.getHttpServer())
        .options('/playlists/generate')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', `Content-Type, ${REQUEST_ID_HEADER}`)
        .expect(204);

      expect(preflightResponse.headers['access-control-allow-origin']).toBe(origin);
      expect(preflightResponse.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('CA-4: omits Access-Control-Allow-Origin on preflight OPTIONS for unlisted origins and raw Origin headers with trailing slash', async () => {
    const rejectedOrigins = ['https://evil.example', 'https://feltlist.app/'];

    for (const origin of rejectedOrigins) {
      const preflightResponse = await request(app.getHttpServer())
        .options('/playlists/generate')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST');

      expect(preflightResponse.headers['access-control-allow-origin']).toBeUndefined();
    }
  });
});
