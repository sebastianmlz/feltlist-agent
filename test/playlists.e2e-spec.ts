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
  DURATION_TOLERANCE_RATIO,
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

function buildDefaultPlanOutput(
  seeds: readonly MockTrackSeed[],
  overrides?: {
    title?: string;
    moodSummary?: string;
    constraints?: Partial<RawPlanAndProposeOutput['constraints']>;
  },
): RawPlanAndProposeOutput {
  return {
    title: overrides?.title ?? 'Late Night Focus Flow',
    moodSummary:
      overrides?.moodSummary ??
      'Warm atmospheric electronic and mellow indie tracks for deep focus.',
    constraints: {
      targetDurationSec: null,
      targetTrackCount: null,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'chill', 'electronic'],
      seedArtists: null,
      excludedArtists: null,
      ...overrides?.constraints,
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

  it('CA-2: fits a 30-minute target duration within +/-5% in 1 LLM call', async () => {
    const targetDurationSec = 1800;
    const minDurationSec = Math.ceil(targetDurationSec * (1 - DURATION_TOLERANCE_RATIO));
    const maxDurationSec = Math.floor(targetDurationSec * (1 + DURATION_TOLERANCE_RATIO));
    const durations = [240, 260, 210, 230, 195, 250, 220, 245, 200, 235, 215, 255];
    const seeds = createTrackSeeds(durations.length, {
      startId: 3001,
      prefix: 'Duration',
      durationSec: (index) => durations[index] ?? 210,
    });
    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: '30-Minute Synthwave Run',
      moodSummary: 'Driving retro synth tracks paced for a 30-minute run.',
      constraints: {
        targetDurationSec,
        moodTags: ['running', 'synthwave', 'energetic'],
      },
    });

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
      .set(REQUEST_ID_HEADER, 'e2e-ca2-duration')
      .send({ prompt: '30 minute upbeat synthwave run playlist' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca2-duration');

    const body = response.body as AssembledPlaylist;
    expect(body.constraintsApplied.targetDurationSec).toBe(targetDurationSec);
    expect(body.totalDurationSec).toBeGreaterThanOrEqual(minDurationSec);
    expect(body.totalDurationSec).toBeLessThanOrEqual(maxDurationSec);
    expect(body.trackCount).toBe(body.tracks.length);
    expect(body.trackCount).toBeLessThan(seeds.length);

    const expectedTotalDuration = body.tracks.reduce((sum, track) => sum + track.durationSec, 0);
    expect(body.totalDurationSec).toBe(expectedTotalDuration);

    expect(body.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect(body.attribution.itunes).toBeUndefined();
    expect(body.metrics.llmCalls).toBe(1);
    expect(body.metrics.retryCount).toBe(0);
    expect(body.metrics.fallbackUsedCount).toBe(0);
    expect(body.metrics.resolvedCount).toBe(seeds.length);

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.llmInvocations[0]?.schemaName).toBe(PLAN_AND_PROPOSE_SCHEMA_NAME);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-3: returns exactly 8 tracks when targetTrackCount is 8 from a larger pool', async () => {
    const targetTrackCount = 8;
    const seeds = createTrackSeeds(12, {
      startId: 4001,
      prefix: 'ExactCount',
      durationSec: (index) => 190 + (index % 4) * 15,
    });
    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Sunday Morning 8',
      moodSummary: 'Eight mellow indie tracks for slow Sunday coffee.',
      constraints: {
        targetTrackCount,
        moodTags: ['indie', 'morning', 'mellow'],
      },
    });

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
      .set(REQUEST_ID_HEADER, 'e2e-ca3-exact-count')
      .send({ prompt: '8 mellow indie songs for Sunday morning coffee' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca3-exact-count');

    const body = response.body as AssembledPlaylist;
    expect(body.constraintsApplied.targetTrackCount).toBe(targetTrackCount);
    expect(body.trackCount).toBe(targetTrackCount);
    expect(body.tracks).toHaveLength(targetTrackCount);
    expect(new Set(body.tracks.map((track) => track.deezerTrackId)).size).toBe(targetTrackCount);

    const expectedTotalDuration = body.tracks.reduce((sum, track) => sum + track.durationSec, 0);
    expect(body.totalDurationSec).toBe(expectedTotalDuration);

    expect(body.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect(body.attribution.itunes).toBeUndefined();
    expect(body.metrics.llmCalls).toBe(1);
    expect(body.metrics.retryCount).toBe(0);
    expect(body.metrics.fallbackUsedCount).toBe(0);
    expect(body.metrics.resolvedCount).toBe(seeds.length);

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.llmInvocations[0]?.schemaName).toBe(PLAN_AND_PROPOSE_SCHEMA_NAME);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-4: strictly filters out explicit tracks when allowExplicit is false', async () => {
    const explicitIndices = [0, 2, 4, 7];
    const seeds = createTrackSeeds(16, {
      startId: 5001,
      prefix: 'CleanFilter',
      durationSec: (index) => 200 + (index % 3) * 15,
      explicitIndices,
    });
    const explicitTrackIds = new Set(
      seeds.filter((seed) => seed.explicit).map((seed) => String(seed.id)),
    );
    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Clean Road Trip Mix',
      moodSummary: 'Upbeat pop favorites with zero explicit lyrics.',
      constraints: {
        allowExplicit: false,
        moodTags: ['roadtrip', 'pop', 'clean'],
      },
    });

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
      .set(REQUEST_ID_HEADER, 'e2e-ca4-clean')
      .send({ prompt: 'family road trip pop hits, no explicit lyrics' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca4-clean');

    const body = response.body as AssembledPlaylist;
    expect(body.constraintsApplied.allowExplicit).toBe(false);
    expect(body.trackCount).toBe(seeds.length - explicitIndices.length);
    expect(body.trackCount).toBeGreaterThanOrEqual(DEFAULT_MIN_TRACKS);
    expect(body.trackCount).toBeLessThanOrEqual(DEFAULT_MAX_TRACKS);
    expect(body.tracks).toHaveLength(body.trackCount);

    for (const track of body.tracks) {
      expect(track.explicit).toBe(false);
      expect(explicitTrackIds.has(track.deezerTrackId)).toBe(false);
    }

    const expectedTotalDuration = body.tracks.reduce((sum, track) => sum + track.durationSec, 0);
    expect(body.totalDurationSec).toBe(expectedTotalDuration);

    expect(body.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect(body.attribution.itunes).toBeUndefined();
    expect(body.metrics.llmCalls).toBe(1);
    expect(body.metrics.retryCount).toBe(0);
    expect(body.metrics.fallbackUsedCount).toBe(0);
    expect(body.metrics.resolvedCount).toBe(seeds.length);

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
