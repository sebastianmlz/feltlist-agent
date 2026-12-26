import { Global, type INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { describe, expect, it, vi } from 'vitest';
import {
  LLM_PROVIDER_TOKEN,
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
  const { envOverrides = {}, llmProvider, deezerFetch, itunesFetch, itunesNow = Date.now } = options;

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
  it(
    'CA-1: returns 504 REQUEST_TIMEOUT and aborts LLM signal when Gemini exceeds REQUEST_TIMEOUT_MS',
    async () => {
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
    },
    10_000,
  );

  it(
    'CA-1: returns 504 REQUEST_TIMEOUT and aborts in-flight Deezer fetches when Deezer exceeds REQUEST_TIMEOUT_MS',
    async () => {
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
    },
    10_000,
  );

  it(
    'CA-2: degrades gracefully to 200 OK with previewSource "none" when partial Deezer searches and iTunes fallback time out',
    async () => {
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
    },
    10_000,
  );

  it(
    'CA-3: enforces shared global CATALOG_CONCURRENCY=3 across 3 simultaneous POST /playlists/generate requests',
    async () => {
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
    },
    10_000,
  );
});
