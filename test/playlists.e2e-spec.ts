import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import {
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  type AssembledPlaylist,
  type RawPlanAndProposeOutput,
} from '@/agent';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { REQUEST_ID_HEADER } from '@/common';
import {
  createCatalogHandlers,
  createTrackSeeds,
  type MockTrackSeed,
} from './support/playlists-e2e.fixtures';
import {
  createPlaylistsE2eHarness,
  type PlaylistsE2eHarness,
} from './support/playlists-e2e.harness';

function buildDefaultPlanOutput(seeds: readonly MockTrackSeed[]): RawPlanAndProposeOutput {
  return {
    title: 'Late Night Focus Flow',
    moodSummary: 'Warm atmospheric electronic and mellow indie tracks for deep focus.',
    constraints: {
      targetDurationSec: null,
      targetTrackCount: null,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill', 'electronic'],
      seedArtists: null,
      excludedArtists: null,
    },
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fits the late night focus mood (#${index + 1})`,
    })),
  };
}

describe('POST /playlists/generate (e2e offline flows)', () => {
  let harness: PlaylistsE2eHarness;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeAll(async () => {
    harness = await createPlaylistsE2eHarness();
  });

  beforeEach(() => {
    harness.reset();
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline E2E test');
    });
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await harness.close();
  });

  it('CA-1: generates a default 10-15 track playlist in 1 LLM call with Deezer-only attribution', async () => {
    const seeds = createTrackSeeds(18, {
      startId: 1001,
      prefix: 'Default',
      durationSec: (index) => 180 + (index % 5) * 15,
    });
    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds);

    harness.setDeezerHandler(catalog.deezerFetch);
    harness.setItunesHandler(catalog.itunesFetch);
    harness.setLlmHandler((invocation) => {
      if (invocation.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return planOutput;
      }
      throw new Error(`Unexpected LLM schema invocation: ${String(invocation.schemaName)}`);
    });

    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca1-default')
      .send({ prompt: 'warm atmospheric electronic music for late night focus' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca1-default');

    const body = response.body as AssembledPlaylist;
    expect(body.title).toBe(planOutput.title);
    expect(body.moodSummary).toBe(planOutput.moodSummary);
    expect(body.trackCount).toBeGreaterThanOrEqual(DEFAULT_MIN_TRACKS);
    expect(body.trackCount).toBeLessThanOrEqual(DEFAULT_MAX_TRACKS);
    expect(body.tracks).toHaveLength(body.trackCount);

    const expectedTotalDuration = body.tracks.reduce((sum, track) => sum + track.durationSec, 0);
    expect(body.totalDurationSec).toBe(expectedTotalDuration);

    expect(body.coverCollageUrls.length).toBeGreaterThan(0);
    expect(body.coverCollageUrls.length).toBeLessThanOrEqual(4);
    expect(new Set(body.coverCollageUrls).size).toBe(body.coverCollageUrls.length);

    expect(body.constraintsApplied).toEqual({
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill', 'electronic'],
    });
    expect(body.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect(body.attribution.itunes).toBeUndefined();

    expect(body.metrics.llmCalls).toBe(1);
    expect(body.metrics.retryCount).toBe(0);
    expect(body.metrics.fallbackUsedCount).toBe(0);
    expect(body.metrics.resolvedCount).toBe(seeds.length);
    expect(body.metrics.latencyMs).toBeGreaterThanOrEqual(0);

    for (const track of body.tracks) {
      expect(track.previewSource).toBe('deezer');
      expect(track.previewUrl).toBeTruthy();
      expect(track.coverUrl).toBeTruthy();
      expect(track.deezerTrackId).toBeTruthy();
      expect(track.externalUrl).toContain('deezer.com/track/');
    }

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.llmInvocations[0]?.schemaName).toBe(PLAN_AND_PROPOSE_SCHEMA_NAME);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-8: produces deterministic results across repeated runs with isolated state and zero real network calls', async () => {
    const seeds = createTrackSeeds(18, {
      startId: 2001,
      prefix: 'Deterministic',
      durationSec: (index) => 195 + (index % 4) * 10,
    });
    const planOutput = buildDefaultPlanOutput(seeds);

    const configureScenario = () => {
      const catalog = createCatalogHandlers(seeds);
      harness.setDeezerHandler(catalog.deezerFetch);
      harness.setItunesHandler(catalog.itunesFetch);
      harness.setLlmHandler((invocation) => {
        if (invocation.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
          return planOutput;
        }
        throw new Error(`Unexpected LLM schema invocation: ${String(invocation.schemaName)}`);
      });
    };

    configureScenario();
    const firstResponse = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill instrumental beats for afternoon reading' })
      .expect(200);

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.deezerRequests).toHaveLength(seeds.length);

    harness.reset();
    expect(harness.llmInvocations).toHaveLength(0);
    expect(harness.deezerRequests).toHaveLength(0);
    expect(harness.itunesRequests).toHaveLength(0);

    configureScenario();
    const secondResponse = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .send({ prompt: 'chill instrumental beats for afternoon reading' })
      .expect(200);

    const first = firstResponse.body as AssembledPlaylist;
    const second = secondResponse.body as AssembledPlaylist;

    expect({ ...second, metrics: { ...second.metrics, latencyMs: 0 } }).toEqual({
      ...first,
      metrics: { ...first.metrics, latencyMs: 0 },
    });
    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
