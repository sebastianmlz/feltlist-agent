import { get as httpGet } from 'node:http';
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
  FILL_GAPS_SCHEMA_NAME,
  MAX_PROPOSED_TRACKS,
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  computeDurationBounds,
  selectTracksByDurationAndPopularity,
  type AssembledPlaylist,
  type ParsedConstraints,
  type RawFillGapsOutput,
  type RawPlanAndProposeOutput,
} from '@/agent';
import {
  COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS,
  DEFAULT_BENCH_SEED,
  createSeededTrackPool,
  measureConcurrentHealthDelay,
  type ConcurrentHealthProbeResult,
} from '@/agent/nodes/duration-popularity-fit.bench';
import { createCatalogHandlers, type MockTrackSeed } from './support/playlists-e2e.fixtures';
import {
  createPlaylistsE2eHarness,
  type PlaylistsE2eHarness,
} from './support/playlists-e2e.harness';

const MAX_POOL_SIZE = 150;
const PASS_ONE_TRACK_COUNT = MAX_TARGET_TRACK_COUNT - 1;
const PASS_TWO_FILL_GAPS_COUNT = MAX_PROPOSED_TRACKS;
const TWO_PASS_TOTAL_RESOLVED_COUNT = PASS_ONE_TRACK_COUNT + PASS_TWO_FILL_GAPS_COUNT;
const VARIED_MIN_DURATION_SEC = 120;
const VARIED_MAX_DURATION_SEC = 420;
const HEALTH_PROBE_INTERVAL_MS = 2;
const MAX_HEALTH_PROBES = 50;

function toMockTrackSeeds(
  count: number,
  options: { startId: number; prefix: string; seedOffset?: number },
): MockTrackSeed[] {
  const pool = createSeededTrackPool(count, {
    seed: DEFAULT_BENCH_SEED + (options.seedOffset ?? 0),
    minDurationSec: VARIED_MIN_DURATION_SEC,
    maxDurationSec: VARIED_MAX_DURATION_SEC,
  });

  return pool.map((track, index) => {
    const label = String(index + 1).padStart(2, '0');
    return {
      id: options.startId + index,
      artist: `${options.prefix} Artist ${label}`,
      title: `${options.prefix} Song ${label}`,
      album: `${options.prefix} Album ${label}`,
      durationSec: track.durationSec,
      rank: track.popularityRank,
      explicit: false,
      reason: `Matches ${options.prefix.toLowerCase()} mood (#${index + 1})`,
    };
  });
}

function buildPlanOutput(
  seeds: readonly MockTrackSeed[],
  targetTrackCount: number,
  targetDurationSec: number,
): RawPlanAndProposeOutput {
  return {
    title: 'Four Hour Combined Focus Mix',
    moodSummary: 'Long-form balanced mix verifying combined fit event loop budget.',
    constraints: {
      targetDurationSec,
      targetTrackCount,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'workout', 'electronic'],
      seedArtists: null,
      excludedArtists: null,
    },
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fits long combined playlist (#${index + 1})`,
    })),
  };
}

function buildFillGapsOutput(seeds: readonly MockTrackSeed[]): RawFillGapsOutput {
  return {
    proposedTracks: seeds.map((seed, index) => ({
      artist: seed.artist,
      title: seed.title,
      reason: seed.reason ?? `Fills gap for long combined playlist (#${index + 1})`,
    })),
  };
}

function probeHealth(healthUrl: string): Promise<ConcurrentHealthProbeResult> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(healthUrl);
    const startMs = performance.now();
    const req = httpGet(parsedUrl, { agent: false }, (response) => {
      response.resume();
      response.on('error', reject);
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode ?? 0,
          latencyMs: Math.max(0, performance.now() - startMs),
        });
      });
    });
    req.on('error', reject);
  });
}

async function waitMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('Combined fit event loop budget (e2e offline)', () => {
  let harness: PlaylistsE2eHarness;
  let healthUrl: string;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeAll(async () => {
    harness = await createPlaylistsE2eHarness();
    await harness.app.listen(0, '127.0.0.1');
    healthUrl = new URL('/health', await harness.app.getUrl()).toString();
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

  it('CA-1/CA-2/CA-4: responds 200 on GET /health within CI guard during max combined fit (150 tracks, 50 target, 14400s)', async () => {
    const pool = createSeededTrackPool(MAX_POOL_SIZE, {
      seed: DEFAULT_BENCH_SEED,
      minDurationSec: VARIED_MIN_DURATION_SEC,
      maxDurationSec: VARIED_MAX_DURATION_SEC,
    });
    const constraints: ParsedConstraints = {
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['workout', 'focus'],
      targetTrackCount: MAX_TARGET_TRACK_COUNT,
      targetDurationSec: MAX_TARGET_DURATION_SEC,
    };
    const bounds = computeDurationBounds(MAX_TARGET_DURATION_SEC);

    let selection: ReturnType<typeof selectTracksByDurationAndPopularity> | undefined;
    const probe = await measureConcurrentHealthDelay(healthUrl, () => {
      selection = selectTracksByDurationAndPopularity(pool, constraints);
    });

    expect(probe.statusCode).toBe(200);
    expect(probe.latencyMs).toBeLessThanOrEqual(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS);

    expect(selection).toBeDefined();
    const selectedTracks = selection!.selectedTracks;
    expect(selectedTracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
    expect(selection!.gapReport).toEqual({
      satisfied: true,
      missingTracks: 0,
      missingDurationSec: 0,
    });

    const totalDurationSec = selectedTracks.reduce((sum, track) => sum + track.durationSec, 0);
    expect(totalDurationSec).toBeGreaterThanOrEqual(bounds.minDurationSec);
    expect(totalDurationSec).toBeLessThanOrEqual(bounds.maxDurationSec);

    const poolIndexByIsrc = new Map(pool.map((track, index) => [track.isrc, index]));
    let previousIndex = -1;
    for (const track of selectedTracks) {
      const currentIndex = poolIndexByIsrc.get(track.isrc);
      expect(currentIndex).toBeDefined();
      expect(currentIndex!).toBeGreaterThan(previousIndex);
      previousIndex = currentIndex!;
    }
  });

  it('CA-2/CA-4/CA-5: keeps concurrent GET /health within CI guard during a 2-pass POST /playlists/generate (49 + 75 = 124 tracks -> 50 tracks / 14400s)', async () => {
    const passOneSeeds = toMockTrackSeeds(PASS_ONE_TRACK_COUNT, {
      startId: 2000,
      prefix: 'PassOne',
      seedOffset: 1,
    });
    const fillGapSeeds = toMockTrackSeeds(PASS_TWO_FILL_GAPS_COUNT, {
      startId: 3000,
      prefix: 'FillGap',
      seedOffset: 2,
    });
    const allSeeds = [...passOneSeeds, ...fillGapSeeds];
    const catalog = createCatalogHandlers(allSeeds);
    const bounds = computeDurationBounds(MAX_TARGET_DURATION_SEC);

    harness.setDeezerHandler(catalog.deezerFetch);
    harness.setItunesHandler(catalog.itunesFetch);
    harness.setLlmHandler((invocation) => {
      if (invocation.schemaName === PLAN_AND_PROPOSE_SCHEMA_NAME) {
        return buildPlanOutput(passOneSeeds, MAX_TARGET_TRACK_COUNT, MAX_TARGET_DURATION_SEC);
      }
      if (invocation.schemaName === FILL_GAPS_SCHEMA_NAME) {
        return buildFillGapsOutput(fillGapSeeds);
      }
      throw new Error(`Unexpected LLM schema invocation: ${String(invocation.schemaName)}`);
    });

    let generationSettled = false;
    const generatePromise = request(harness.app.getHttpServer())
      .post('/playlists/generate')
      .send({
        prompt: 'Build a balanced 4-hour playlist with exactly 50 songs for deep focus.',
      })
      .then((response) => response)
      .finally(() => {
        generationSettled = true;
      });

    const healthProbes: ConcurrentHealthProbeResult[] = [];
    const probeLoop = (async () => {
      while (healthProbes.length < MAX_HEALTH_PROBES) {
        healthProbes.push(await probeHealth(healthUrl));
        if (generationSettled) break;
        await waitMs(HEALTH_PROBE_INTERVAL_MS);
      }
    })();

    const [generateResponse] = await Promise.all([generatePromise, probeLoop]);

    expect(generateResponse.status).toBe(200);
    expect(healthProbes.length).toBeGreaterThanOrEqual(1);
    for (const probe of healthProbes) {
      expect(probe.statusCode).toBe(200);
      expect(probe.latencyMs).toBeLessThanOrEqual(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS);
    }

    expect(harness.llmInvocations.map((invocation) => invocation.schemaName)).toEqual([
      PLAN_AND_PROPOSE_SCHEMA_NAME,
      FILL_GAPS_SCHEMA_NAME,
    ]);
    expect(harness.deezerRequests).toHaveLength(TWO_PASS_TOTAL_RESOLVED_COUNT);
    expect(harness.itunesRequests).toHaveLength(0);

    const body = generateResponse.body as AssembledPlaylist;
    expect(body.trackCount).toBe(MAX_TARGET_TRACK_COUNT);
    expect(body.tracks).toHaveLength(MAX_TARGET_TRACK_COUNT);
    expect(body.totalDurationSec).toBeGreaterThanOrEqual(bounds.minDurationSec);
    expect(body.totalDurationSec).toBeLessThanOrEqual(bounds.maxDurationSec);
    expect(body.fulfillment).toMatchObject({
      status: 'complete',
      reason: null,
      missingTracks: 0,
      missingDurationSec: 0,
      durationWithinTolerance: true,
    });
    expect(body.metrics).toMatchObject({
      llmCalls: 2,
      retryCount: 1,
      retryOutcome: 'succeeded',
      resolvedCount: TWO_PASS_TOTAL_RESOLVED_COUNT,
    });
  }, 15_000);
});
