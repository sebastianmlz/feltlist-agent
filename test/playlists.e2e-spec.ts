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
  FILL_GAPS_SCHEMA_NAME,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  type AssembledPlaylist,
  type RawFillGapsOutput,
  type RawPlanAndProposeOutput,
} from '@/agent';
import { DEEZER_ATTRIBUTION, ITUNES_ATTRIBUTION } from '@/catalog';
import { REQUEST_ID_HEADER, type ErrorEnvelope } from '@/common';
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

function buildFillGapsOutput(seeds: readonly MockTrackSeed[]): RawFillGapsOutput {
  return {
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Complements the playlist mood (#${index + 1})`,
    })),
  };
}

// En esta suite se mockean solo las fronteras externas (Gemini, Deezer e iTunes).
// La extracción semántica de constraints (targetDurationSec, targetTrackCount, allowExplicit)
// pertenece a la frontera del LLM mockeada; el pipeline HTTP, el grafo LangGraph y
// validate_and_fit corren reales.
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

    const prompt = '30 minute upbeat synthwave run playlist';
    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca2-duration')
      .send({ prompt })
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
    const planUserMessage = harness.llmInvocations[0]?.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(planUserMessage).toContain(`<user_prompt>\n${prompt}\n</user_prompt>`);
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

    const prompt = '8 mellow indie songs for Sunday morning coffee';
    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca3-exact-count')
      .send({ prompt })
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
    const planUserMessage = harness.llmInvocations[0]?.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(planUserMessage).toContain(`<user_prompt>\n${prompt}\n</user_prompt>`);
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

    const prompt = 'family road trip pop hits, no explicit lyrics';
    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca4-clean')
      .send({ prompt })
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
    const planUserMessage = harness.llmInvocations[0]?.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(planUserMessage).toContain(`<user_prompt>\n${prompt}\n</user_prompt>`);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-5: falls back to iTunes for missing Deezer previews and preserves tracks with previewSource none when both lack previews', async () => {
    const seeds = createTrackSeeds(12, {
      startId: 6001,
      prefix: 'Fallback',
      durationSec: (index) => 195 + (index % 3) * 15,
      missingDeezerPreviewIndices: [0, 1],
      missingItunesPreviewIndices: [1],
    });
    const itunesFallbackSeed = seeds[0]!;
    const noPreviewSeed = seeds[1]!;
    // Simula preview vacío ("") en Deezer para la primera pista y null para la segunda.
    itunesFallbackSeed.deezerPreview = '';

    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Midnight Vinyl Crates',
      moodSummary: 'Rare deep cuts with fallback previews from iTunes.',
      constraints: {
        moodTags: ['vinyl', 'rare', 'chill'],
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
      .set(REQUEST_ID_HEADER, 'e2e-ca5-itunes-fallback')
      .send({ prompt: 'rare late night vinyl deep cuts with warm grooves' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca5-itunes-fallback');

    const body = response.body as AssembledPlaylist;
    expect(body.trackCount).toBe(seeds.length);
    expect(body.tracks).toHaveLength(seeds.length);

    const itunesTrack = body.tracks.find(
      (track) => track.deezerTrackId === String(itunesFallbackSeed.id),
    );
    expect(itunesTrack).toBeDefined();
    expect(itunesTrack?.previewSource).toBe('itunes');
    expect(itunesTrack?.previewUrl).toContain(`mzaf_${itunesFallbackSeed.id}`);
    expect(itunesTrack?.previewUrl?.endsWith('.m4a')).toBe(true);

    const noneTrack = body.tracks.find((track) => track.deezerTrackId === String(noPreviewSeed.id));
    expect(noneTrack).toBeDefined();
    expect(noneTrack?.previewSource).toBe('none');
    expect(noneTrack?.previewUrl).toBeNull();

    const deezerTracks = body.tracks.filter(
      (track) =>
        track.deezerTrackId !== String(itunesFallbackSeed.id) &&
        track.deezerTrackId !== String(noPreviewSeed.id),
    );
    expect(deezerTracks).toHaveLength(seeds.length - 2);
    for (const track of deezerTracks) {
      expect(track.previewSource).toBe('deezer');
      expect(track.previewUrl).toBeTruthy();
    }

    expect(body.metrics.llmCalls).toBe(1);
    expect(body.metrics.retryCount).toBe(0);
    expect(body.metrics.fallbackUsedCount).toBeGreaterThanOrEqual(1);
    expect(body.attribution).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(body.attribution.itunes?.notice).toBe('provided courtesy of iTunes');

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.deezerRequests).toHaveLength(seeds.length);
    expect(harness.itunesRequests).toHaveLength(2);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-6: runs fill_gaps once when the first pass leaves a gap, sends context blocks, and avoids duplicates', async () => {
    const targetTrackCount = 10;
    const foundFirstPass = createTrackSeeds(6, {
      startId: 7001,
      prefix: 'GapFound',
      durationSec: 210,
    });
    const missingFirstPass = createTrackSeeds(4, {
      startId: 7101,
      prefix: 'GapMissing',
      durationSec: 210,
    });
    const fillGapsCandidates = createTrackSeeds(6, {
      startId: 7201,
      prefix: 'GapRefill',
      durationSec: 205,
    });

    // Solo las pistas existentes en Deezer se indexan; missingFirstPass devolverá vacío.
    const catalog = createCatalogHandlers([...foundFirstPass, ...fillGapsCandidates]);
    const planOutput = buildDefaultPlanOutput([...foundFirstPass, ...missingFirstPass], {
      title: 'Recovered Deep Focus 10',
      moodSummary: 'Ten verified ambient tracks completed after a single retry.',
      constraints: {
        targetTrackCount,
        moodTags: ['ambient', 'focus'],
      },
    });
    // Incluye un duplicado intencional de la primera pasada para validar deduplicación.
    const fillGapsOutput = buildFillGapsOutput([foundFirstPass[0]!, ...fillGapsCandidates]);

    harness.setDeezerHandler(catalog.deezerFetch);
    harness.setItunesHandler(catalog.itunesFetch);
    harness.setLlmHandler((invocation) => {
      if (invocation.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return planOutput;
      }
      if (invocation.schemaName === FILL_GAPS_SCHEMA_NAME) {
        return fillGapsOutput;
      }
      throw new Error(`Unexpected LLM schema invocation: ${String(invocation.schemaName)}`);
    });

    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca6-fill-gaps')
      .send({ prompt: '10 ambient electronic tracks for deep coding focus' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca6-fill-gaps');

    const body = response.body as AssembledPlaylist;
    expect(body.constraintsApplied.targetTrackCount).toBe(targetTrackCount);
    expect(body.trackCount).toBe(targetTrackCount);
    expect(body.tracks).toHaveLength(targetTrackCount);

    const uniqueTrackIds = new Set(body.tracks.map((track) => track.deezerTrackId));
    expect(uniqueTrackIds.size).toBe(targetTrackCount);
    const nonNullIsrcs = body.tracks
      .map((track) => track.isrc)
      .filter((isrc): isrc is string => isrc !== null);
    expect(new Set(nonNullIsrcs).size).toBe(nonNullIsrcs.length);

    expect(body.metrics.llmCalls).toBe(2);
    expect(body.metrics.retryCount).toBe(1);

    expect(harness.llmInvocations).toHaveLength(2);
    expect(harness.llmInvocations[0]?.schemaName).toBe(PLAN_AND_PROPOSE_SCHEMA_NAME);
    expect(harness.llmInvocations[1]?.schemaName).toBe(FILL_GAPS_SCHEMA_NAME);

    const fillGapsUserMessage = harness.llmInvocations[1]?.messages.find(
      (message) => message.role === 'user',
    )?.content;
    expect(fillGapsUserMessage).toContain('<already_selected>');
    expect(fillGapsUserMessage).toContain('</already_selected>');
    expect(fillGapsUserMessage).toContain(
      `${foundFirstPass[0]!.artist} - ${foundFirstPass[0]!.title}`,
    );
    expect(fillGapsUserMessage).toContain('<failed_or_rejected>');
    expect(fillGapsUserMessage).toContain('</failed_or_rejected>');
    expect(fillGapsUserMessage).toContain(
      `${missingFirstPass[0]!.artist} - ${missingFirstPass[0]!.title}`,
    );
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-6: caps retries at 1 even when fill_gaps still leaves fewer tracks than requested', async () => {
    const targetTrackCount = 10;
    const foundFirstPass = createTrackSeeds(5, {
      startId: 7301,
      prefix: 'CapPassOne',
      durationSec: 200,
    });
    const missingFirstPass = createTrackSeeds(5, {
      startId: 7401,
      prefix: 'CapMissOne',
      durationSec: 200,
    });
    const foundSecondPass = createTrackSeeds(2, {
      startId: 7501,
      prefix: 'CapPassTwo',
      durationSec: 200,
    });
    const missingSecondPass = createTrackSeeds(4, {
      startId: 7601,
      prefix: 'CapMissTwo',
      durationSec: 200,
    });

    const catalog = createCatalogHandlers([...foundFirstPass, ...foundSecondPass]);
    const planOutput = buildDefaultPlanOutput([...foundFirstPass, ...missingFirstPass], {
      title: 'Partial Best Effort Mix',
      moodSummary: 'Best effort playlist assembled after hitting the strict retry cap.',
      constraints: {
        targetTrackCount,
        moodTags: ['indie', 'rare'],
      },
    });
    const fillGapsOutput = buildFillGapsOutput([...foundSecondPass, ...missingSecondPass]);

    harness.setDeezerHandler(catalog.deezerFetch);
    harness.setItunesHandler(catalog.itunesFetch);
    harness.setLlmHandler((invocation) => {
      if (invocation.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return planOutput;
      }
      if (invocation.schemaName === FILL_GAPS_SCHEMA_NAME) {
        return fillGapsOutput;
      }
      throw new Error(`Unexpected LLM schema invocation: ${String(invocation.schemaName)}`);
    });

    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca6-retry-cap')
      .send({ prompt: '10 ultra obscure indie b-sides from 1998' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca6-retry-cap');

    const body = response.body as AssembledPlaylist;
    expect(body.trackCount).toBe(foundFirstPass.length + foundSecondPass.length);
    expect(body.tracks).toHaveLength(body.trackCount);
    expect(body.metrics.llmCalls).toBe(2);
    expect(body.metrics.retryCount).toBe(1);
    expect(harness.llmInvocations).toHaveLength(2);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-7: maps Gemini 429 quota errors to the unified 429 LLM_QUOTA_EXCEEDED envelope with requestId', async () => {
    const quotaError = Object.assign(new Error('429 RESOURCE_EXHAUSTED'), {
      status: 429,
      headers: { 'retry-after': '30' },
    });

    harness.setLlmHandler(() => {
      throw quotaError;
    });

    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca7-gemini-429')
      .send({ prompt: 'late night jazz for rainy city drives' })
      .expect(429);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca7-gemini-429');

    const body = response.body as ErrorEnvelope;
    expect(body).toEqual({
      error: {
        code: 'LLM_QUOTA_EXCEEDED',
        message: 'LLM quota exceeded',
        requestId: 'e2e-ca7-gemini-429',
        details: { retryAfterSec: 30 },
      },
    });

    expect(harness.llmInvocations).toHaveLength(1);
    expect(harness.deezerRequests).toHaveLength(0);
    expect(harness.itunesRequests).toHaveLength(0);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-7: returns 400 VALIDATION_ERROR for invalid input without invoking LLM or catalog', async () => {
    const response = await request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .set(REQUEST_ID_HEADER, 'e2e-ca7-invalid-input')
      .send({ prompt: 'hi', extraField: 'not-allowed' })
      .expect(400);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca7-invalid-input');

    const body = response.body as ErrorEnvelope;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Validation failed');
    expect(body.error.requestId).toBe('e2e-ca7-invalid-input');
    expect(Array.isArray(body.error.details)).toBe(true);
    expect((body.error.details as unknown[]).length).toBeGreaterThan(0);

    expect(harness.llmInvocations).toHaveLength(0);
    expect(harness.deezerRequests).toHaveLength(0);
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

  it('CA-4 & CA-5: includes iTunes attribution when iTunes enriches only coverUrl, preserves metrics.fallbackUsedCount, and omits internal coverSource', async () => {
    const seeds = createTrackSeeds(12, {
      startId: 8001,
      prefix: 'CoverOnly',
      durationSec: 200,
    });
    const coverFallbackSeed = seeds[0]!;
    coverFallbackSeed.deezerCover = null;

    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Cover Fallback Mix',
      moodSummary: 'Deezer previews with one cover image enriched by iTunes.',
      constraints: {
        targetTrackCount: 12,
        moodTags: ['indie', 'focus'],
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
      .set(REQUEST_ID_HEADER, 'e2e-ca4-ca5-itunes-cover-only')
      .send({ prompt: '12 indie focus tracks with complete artwork' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca4-ca5-itunes-cover-only');

    const body = response.body as AssembledPlaylist;
    expect(body.trackCount).toBe(12);
    expect(body.tracks).toHaveLength(12);

    const enrichedTrack = body.tracks.find(
      (track) => track.deezerTrackId === String(coverFallbackSeed.id),
    );
    expect(enrichedTrack).toBeDefined();
    expect(enrichedTrack?.previewSource).toBe('deezer');
    expect(enrichedTrack?.previewUrl).toContain(`track-${coverFallbackSeed.id}.mp3`);
    expect(enrichedTrack?.coverUrl).toContain('mzstatic.com');

    for (const track of body.tracks) {
      expect('coverSource' in track).toBe(false);
    }

    expect(body.metrics.fallbackUsedCount).toBe(1);
    expect(body.attribution).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(body.attribution.itunes?.notice).toBe('provided courtesy of iTunes');

    expect(harness.itunesRequests).toHaveLength(1);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-4 & CA-5: includes iTunes attribution when iTunes enriches only previewUrl while Deezer provides coverUrl', async () => {
    const seeds = createTrackSeeds(12, {
      startId: 8101,
      prefix: 'PreviewOnly',
      durationSec: 200,
      missingDeezerPreviewIndices: [0],
    });
    const previewFallbackSeed = seeds[0]!;

    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Preview Fallback Mix',
      moodSummary: 'Deezer covers with one preview clip enriched by iTunes.',
      constraints: {
        targetTrackCount: 12,
        moodTags: ['electronic', 'focus'],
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
      .set(REQUEST_ID_HEADER, 'e2e-ca4-ca5-itunes-preview-only')
      .send({ prompt: '12 electronic focus tracks with audio previews' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca4-ca5-itunes-preview-only');

    const body = response.body as AssembledPlaylist;
    expect(body.trackCount).toBe(12);
    expect(body.tracks).toHaveLength(12);

    const enrichedTrack = body.tracks.find(
      (track) => track.deezerTrackId === String(previewFallbackSeed.id),
    );
    expect(enrichedTrack).toBeDefined();
    expect(enrichedTrack?.previewSource).toBe('itunes');
    expect(enrichedTrack?.previewUrl).toContain(`mzaf_${previewFallbackSeed.id}`);
    expect(enrichedTrack?.coverUrl).toContain('dzcdn.net');

    for (const track of body.tracks) {
      expect('coverSource' in track).toBe(false);
    }

    expect(body.metrics.fallbackUsedCount).toBe(1);
    expect(body.attribution).toEqual({
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: ITUNES_ATTRIBUTION,
    });
    expect(body.attribution.itunes?.notice).toBe('provided courtesy of iTunes');

    expect(harness.itunesRequests).toHaveLength(1);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('CA-5: omits iTunes from final attribution when iTunes only enriched discarded tracks while preserving metrics.fallbackUsedCount', async () => {
    const seeds = createTrackSeeds(12, {
      startId: 8201,
      prefix: 'DiscardedFallback',
      durationSec: 200,
      missingDeezerPreviewIndices: [0],
    });
    const discardedPreviewSeed = seeds[0]!;
    const discardedCoverSeed = seeds[1]!;
    discardedCoverSeed.deezerCover = null;

    const catalog = createCatalogHandlers(seeds);
    const planOutput = buildDefaultPlanOutput(seeds, {
      title: 'Deezer Survivors Only',
      moodSummary: 'Ten surviving Deezer tracks after discarding iTunes-enriched excluded artists.',
      constraints: {
        targetTrackCount: 10,
        excludedArtists: [discardedPreviewSeed.artist, discardedCoverSeed.artist],
        moodTags: ['ambient', 'calm'],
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
      .set(REQUEST_ID_HEADER, 'e2e-ca5-itunes-discarded')
      .send({ prompt: '10 calm ambient tracks excluding two specific artists' })
      .expect(200);

    expect(response.headers[REQUEST_ID_HEADER]).toBe('e2e-ca5-itunes-discarded');

    const body = response.body as AssembledPlaylist;
    expect(body.trackCount).toBe(10);
    expect(body.tracks).toHaveLength(10);

    const survivingIds = new Set(body.tracks.map((track) => track.deezerTrackId));
    expect(survivingIds.has(String(discardedPreviewSeed.id))).toBe(false);
    expect(survivingIds.has(String(discardedCoverSeed.id))).toBe(false);

    for (const track of body.tracks) {
      expect(track.previewSource).toBe('deezer');
      expect(track.coverUrl).toContain('dzcdn.net');
      expect('coverSource' in track).toBe(false);
    }

    expect(body.metrics.fallbackUsedCount).toBe(2);
    expect(body.attribution).toEqual({
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    });
    expect('itunes' in body.attribution).toBe(false);
    expect(body.attribution.itunes).toBeUndefined();

    expect(harness.itunesRequests).toHaveLength(2);
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
