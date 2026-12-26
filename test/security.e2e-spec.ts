import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistGraphRunner, type AssembledPlaylist, type PlaylistGraphStateType } from '@/agent';
import { AppModule } from '@/app.module';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { REQUEST_ID_HEADER } from '@/common';
import { APP_ENV_TOKEN, parseEnv } from '@/config';

function createAssembledPlaylist(): AssembledPlaylist {
  return {
    title: 'Late Night Lofi Study',
    moodSummary: 'Warm, mellow lofi beats for focused study sessions.',
    coverCollageUrls: ['https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg'],
    totalDurationSec: 195,
    trackCount: 1,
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
  });
});
