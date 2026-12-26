import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ResolvedCatalogTrack } from '@/catalog';
import {
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  type ParsedConstraints,
} from '../schemas';
import {
  COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS,
  DEFAULT_BENCH_ITERATIONS,
  DEFAULT_BENCH_SEED,
  DEFAULT_BENCH_WARMUP,
  DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS,
  FIT_BENCHMARK_SCENARIOS,
  computePercentile,
  createSeededTrackPool,
  formatFitBenchmarkReport,
  measureConcurrentHealthDelay,
  runFitBenchmark,
  type ConcurrentHealthProbeResult,
  type FitBenchmarkReport,
  type FitBenchmarkScenario,
  type FitBenchmarkScenarioResult,
} from './duration-popularity-fit.bench';
import { parseFitBenchCliArgs, type FitBenchCliArgs } from './duration-popularity-fit.bench.cli';
import { selectTracksByDurationAndPopularity } from './duration-popularity-fit';

function createFastDurationScenario(): FitBenchmarkScenario {
  const constraints: ParsedConstraints = {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['focus', 'ambient'],
    targetDurationSec: 900,
  };
  return {
    id: 'fast_duration_only',
    description: 'Small offline duration-only scenario for unit tests',
    trackCount: 10,
    minTrackDurationSec: 180,
    maxTrackDurationSec: 260,
    constraints,
  };
}

function createFastCombinedScenario(): FitBenchmarkScenario {
  const constraints: ParsedConstraints = {
    allowExplicit: true,
    popularityBalance: 'hits',
    moodTags: ['energy', 'pop'],
    targetTrackCount: 4,
    targetDurationSec: 840,
  };
  return {
    id: 'fast_combined_hits',
    description: 'Small offline combined scenario for unit tests',
    trackCount: 12,
    minTrackDurationSec: 170,
    maxTrackDurationSec: 250,
    constraints,
  };
}

describe('duration-popularity-fit.bench', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('constants and FIT_BENCHMARK_SCENARIOS', () => {
    it('CA-1: exports the documented defaults and event loop budget constants', () => {
      expect(DEFAULT_BENCH_SEED).toBe(20260405);
      expect(DEFAULT_BENCH_ITERATIONS).toBe(5);
      expect(DEFAULT_BENCH_WARMUP).toBe(1);
      expect(DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS).toBe(50);
      expect(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS).toBe(200);
      expect(COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS).toBeGreaterThanOrEqual(
        DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS,
      );
    });

    it('CA-1: defines typical and maximum scenarios covering up to 150 tracks, 50 target tracks, and 14_400s', () => {
      const ids = FIT_BENCHMARK_SCENARIOS.map((scenario) => scenario.id);
      expect(new Set(ids).size).toBe(ids.length);

      const byId = new Map(FIT_BENCHMARK_SCENARIOS.map((scenario) => [scenario.id, scenario]));

      const typicalDuration = byId.get('typical_duration_only');
      expect(typicalDuration).toBeDefined();
      expect(typicalDuration?.trackCount).toBe(45);
      expect(typicalDuration?.constraints.targetTrackCount).toBeUndefined();
      expect(typicalDuration?.constraints.targetDurationSec).toBe(3_600);
      expect(typicalDuration?.constraints.popularityBalance).toBe('balanced');

      const typicalCombined = byId.get('typical_combined');
      expect(typicalCombined).toBeDefined();
      expect(typicalCombined?.trackCount).toBe(30);
      expect(typicalCombined?.constraints.targetTrackCount).toBe(15);
      expect(typicalCombined?.constraints.targetDurationSec).toBe(3_600);
      expect(typicalCombined?.constraints.popularityBalance).toBe('balanced');

      const maxDuration = byId.get('max_duration_only');
      expect(maxDuration).toBeDefined();
      expect(maxDuration?.trackCount).toBe(150);
      expect(maxDuration?.constraints.targetTrackCount).toBeUndefined();
      expect(maxDuration?.constraints.targetDurationSec).toBe(MAX_TARGET_DURATION_SEC);
      expect(maxDuration?.constraints.popularityBalance).toBe('balanced');

      const maxCombinedBalanced = byId.get('max_combined_balanced');
      expect(maxCombinedBalanced).toBeDefined();
      expect(maxCombinedBalanced?.trackCount).toBe(150);
      expect(maxCombinedBalanced?.constraints.targetTrackCount).toBe(MAX_TARGET_TRACK_COUNT);
      expect(maxCombinedBalanced?.constraints.targetDurationSec).toBe(MAX_TARGET_DURATION_SEC);
      expect(maxCombinedBalanced?.constraints.popularityBalance).toBe('balanced');
      expect(maxCombinedBalanced?.minTrackDurationSec).toBe(150);
      expect(maxCombinedBalanced?.maxTrackDurationSec).toBe(360);

      const maxCombinedVariedHits = byId.get('max_combined_varied_hits');
      expect(maxCombinedVariedHits).toBeDefined();
      expect(maxCombinedVariedHits?.trackCount).toBe(150);
      expect(maxCombinedVariedHits?.constraints.targetTrackCount).toBe(MAX_TARGET_TRACK_COUNT);
      expect(maxCombinedVariedHits?.constraints.targetDurationSec).toBe(MAX_TARGET_DURATION_SEC);
      expect(maxCombinedVariedHits?.constraints.popularityBalance).toBe('hits');
      expect(maxCombinedVariedHits?.minTrackDurationSec).toBe(120);
      expect(maxCombinedVariedHits?.maxTrackDurationSec).toBe(420);

      for (const scenario of FIT_BENCHMARK_SCENARIOS) {
        expect(scenario.minTrackDurationSec).toBeGreaterThan(0);
        expect(scenario.maxTrackDurationSec).toBeGreaterThan(scenario.minTrackDurationSec);
        expect(scenario.description.trim().length).toBeGreaterThan(0);
      }
    });
  });

  describe('createSeededTrackPool', () => {
    it('CA-1: generates identical pools for the same seed and distinct pools for different seeds', () => {
      const poolA = createSeededTrackPool(20, {
        seed: DEFAULT_BENCH_SEED,
        minDurationSec: 120,
        maxDurationSec: 420,
      });
      const poolB = createSeededTrackPool(20, {
        seed: DEFAULT_BENCH_SEED,
        minDurationSec: 120,
        maxDurationSec: 420,
      });
      const poolOtherSeed = createSeededTrackPool(20, {
        seed: DEFAULT_BENCH_SEED + 1,
        minDurationSec: 120,
        maxDurationSec: 420,
      });

      expectTypeOf(poolA).toEqualTypeOf<ResolvedCatalogTrack[]>();
      expect(poolA).toHaveLength(20);
      expect(poolA).toEqual(poolB);

      const durationsA = poolA.map((track) => track.durationSec);
      const durationsOther = poolOtherSeed.map((track) => track.durationSec);
      const ranksA = poolA.map((track) => track.popularityRank);
      const ranksOther = poolOtherSeed.map((track) => track.popularityRank);
      expect(durationsA).not.toEqual(durationsOther);
      expect(ranksA).not.toEqual(ranksOther);
    });

    it('CA-1: produces varied durations within bounds, varied popularity ranks, and unique identifiers', () => {
      const pool = createSeededTrackPool(150, {
        minDurationSec: 120,
        maxDurationSec: 420,
      });

      expect(pool).toHaveLength(150);
      expect(new Set(pool.map((track) => track.deezerTrackId)).size).toBe(150);
      expect(new Set(pool.map((track) => track.isrc)).size).toBe(150);
      expect(new Set(pool.map((track) => track.durationSec)).size).toBeGreaterThan(20);
      expect(new Set(pool.map((track) => track.popularityRank)).size).toBeGreaterThan(20);

      for (const track of pool) {
        expect(Number.isInteger(track.durationSec)).toBe(true);
        expect(track.durationSec).toBeGreaterThanOrEqual(120);
        expect(track.durationSec).toBeLessThanOrEqual(420);
        expect(Number.isFinite(track.popularityRank)).toBe(true);
        expect(track.popularityRank).toBeGreaterThan(0);
        expect(track.title.length).toBeGreaterThan(0);
        expect(track.artist.length).toBeGreaterThan(0);
        expect(track.externalUrl.length).toBeGreaterThan(0);
      }

      expect(createSeededTrackPool(0)).toEqual([]);
    });
  });

  describe('computePercentile', () => {
    it('CA-1: computes percentiles using ceil(p * n) - 1 on sorted values', () => {
      // Percentil en rango [0, 1], coherente con Math.ceil(0.95 * n) - 1 en design.md.
      expect(computePercentile([], 0.95)).toBe(0);
      expect(computePercentile([42], 0.5)).toBe(42);
      expect(computePercentile([42], 0.95)).toBe(42);

      const sample20 = Array.from({ length: 20 }, (_, index) => (index + 1) * 10);
      expect(computePercentile(sample20, 0)).toBe(10);
      expect(computePercentile(sample20, 0.5)).toBe(100);
      expect(computePercentile(sample20, 0.95)).toBe(190);
      expect(computePercentile(sample20, 1)).toBe(200);

      const sample5 = [2, 5, 7, 11, 20];
      expect(computePercentile(sample5, 0.5)).toBe(7);
      expect(computePercentile(sample5, 0.95)).toBe(20);
    });
  });

  describe('runFitBenchmark', () => {
    it('CA-1: runs completely offline with globalThis.fetch blocked and records latency, memory, timer delay, and budget compliance', async () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in offline fit benchmark tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const scenarios = [createFastDurationScenario(), createFastCombinedScenario()];
      const firstReport = await runFitBenchmark({
        seed: DEFAULT_BENCH_SEED,
        warmup: 1,
        iterations: 3,
        budgetMs: 5_000,
        probeIntervalMs: 5,
        scenarios,
      });
      const secondReport = await runFitBenchmark({
        seed: DEFAULT_BENCH_SEED,
        warmup: 1,
        iterations: 3,
        budgetMs: 5_000,
        probeIntervalMs: 5,
        scenarios,
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expectTypeOf(firstReport).toEqualTypeOf<FitBenchmarkReport>();
      expect(firstReport.seed).toBe(DEFAULT_BENCH_SEED);
      expect(firstReport.nodeVersion).toBe(process.version);
      expect(Number.isNaN(Date.parse(firstReport.timestamp))).toBe(false);
      expect(firstReport.budgetMs).toBe(5_000);
      expect(firstReport.scenarios).toHaveLength(2);
      expect(firstReport.allWithinBudget).toBe(true);

      firstReport.scenarios.forEach((result: FitBenchmarkScenarioResult, index) => {
        const scenario = scenarios[index];
        const repeated = secondReport.scenarios[index];
        expect(scenario).toBeDefined();
        expect(repeated).toBeDefined();
        if (!scenario || !repeated) return;

        expect(result.scenarioId).toBe(scenario.id);
        expect(result.description).toBe(scenario.description);
        expect(result.trackCount).toBe(scenario.trackCount);
        expect(result.targetTrackCount).toBe(scenario.constraints.targetTrackCount ?? null);
        expect(result.targetDurationSec).toBe(scenario.constraints.targetDurationSec ?? null);
        expect(result.popularityBalance).toBe(scenario.constraints.popularityBalance);
        expect(result.iterations).toBe(3);

        // Determinismo funcional entre ejecuciones con la misma semilla
        expect(result.selectedTrackCount).toBe(repeated.selectedTrackCount);
        expect(result.totalDurationSec).toBe(repeated.totalDurationSec);
        expect(result.satisfied).toBe(repeated.satisfied);
        expect(result.selectedTrackCount).toBeGreaterThan(0);
        expect(result.totalDurationSec).toBeGreaterThan(0);

        // Métricas de latencia
        expect(Number.isFinite(result.minMs)).toBe(true);
        expect(Number.isFinite(result.p50Ms)).toBe(true);
        expect(Number.isFinite(result.p95Ms)).toBe(true);
        expect(Number.isFinite(result.maxMs)).toBe(true);
        expect(result.minMs).toBeGreaterThanOrEqual(0);
        expect(result.minMs).toBeLessThanOrEqual(result.p50Ms);
        expect(result.p50Ms).toBeLessThanOrEqual(result.p95Ms);
        expect(result.p95Ms).toBeLessThanOrEqual(result.maxMs);

        // Métricas de memoria
        expect(Number.isFinite(result.heapUsedDeltaBytes)).toBe(true);
        expect(Number.isFinite(result.peakHeapUsedBytes)).toBe(true);
        expect(Number.isFinite(result.rssDeltaBytes)).toBe(true);
        expect(Number.isFinite(result.peakRssBytes)).toBe(true);
        expect(result.heapUsedDeltaBytes).toBeGreaterThanOrEqual(0);
        expect(result.rssDeltaBytes).toBeGreaterThanOrEqual(0);
        expect(result.peakHeapUsedBytes).toBeGreaterThan(0);
        expect(result.peakRssBytes).toBeGreaterThan(0);

        // Métricas de demora del event loop concurrente
        expect(Number.isFinite(result.concurrentTimerDelayP95Ms)).toBe(true);
        expect(Number.isFinite(result.concurrentTimerDelayMaxMs)).toBe(true);
        expect(result.concurrentTimerDelayP95Ms).toBeGreaterThanOrEqual(0);
        expect(result.concurrentTimerDelayMaxMs).toBeGreaterThanOrEqual(
          result.concurrentTimerDelayP95Ms,
        );

        // Evaluación contra presupuesto
        expect(result.budgetMs).toBe(5_000);
        expect(result.withinBudget).toBe(
          result.concurrentTimerDelayMaxMs <= result.budgetMs && result.p95Ms <= result.budgetMs,
        );
        expect(result.withinBudget).toBe(true);
      });
    });

    it('CA-1: marks scenarios and report as outside budget when budgetMs is exceeded', async () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in offline fit benchmark tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const report = await runFitBenchmark({
        seed: DEFAULT_BENCH_SEED,
        warmup: 0,
        iterations: 2,
        budgetMs: 0.000001,
        probeIntervalMs: 5,
        scenarios: [createFastCombinedScenario()],
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(report.scenarios).toHaveLength(1);
      expect(report.scenarios[0]?.withinBudget).toBe(false);
      expect(report.allWithinBudget).toBe(false);
    });

    it('CA-1: filters scenarios by scenarioId and rejects unknown scenarioId', async () => {
      const fetchMock = vi.fn(() => {
        throw new Error('Network calls are forbidden in offline fit benchmark tests');
      });
      vi.stubGlobal('fetch', fetchMock);

      const scenarios = [createFastDurationScenario(), createFastCombinedScenario()];
      const filtered = await runFitBenchmark({
        warmup: 0,
        iterations: 1,
        budgetMs: 5_000,
        scenarioId: 'fast_combined_hits',
        scenarios,
      });

      expect(filtered.scenarios.map((item) => item.scenarioId)).toEqual(['fast_combined_hits']);
      await expect(
        runFitBenchmark({
          warmup: 0,
          iterations: 1,
          scenarioId: 'does_not_exist',
          scenarios,
        }),
      ).rejects.toThrow(/does_not_exist|unknown|scenario/i);
    });
  });

  describe('measureConcurrentHealthDelay', () => {
    it('CA-1: measures local loopback HTTP health latency concurrently with synchronous fit work', async () => {
      const server = createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address() as AddressInfo;
        const pool = createSeededTrackPool(12, {
          seed: DEFAULT_BENCH_SEED,
          minDurationSec: 170,
          maxDurationSec: 250,
        });
        let selectedCount = 0;

        const probe = await measureConcurrentHealthDelay(
          `http://127.0.0.1:${address.port}/health`,
          () => {
            const result = selectTracksByDurationAndPopularity(pool, {
              allowExplicit: true,
              popularityBalance: 'balanced',
              moodTags: ['focus'],
              targetTrackCount: 4,
              targetDurationSec: 840,
            });
            selectedCount = result.selectedTracks.length;
          },
        );

        expectTypeOf(probe).toEqualTypeOf<ConcurrentHealthProbeResult>();
        expect(selectedCount).toBe(4);
        expect(probe.statusCode).toBe(200);
        expect(Number.isFinite(probe.latencyMs)).toBe(true);
        expect(probe.latencyMs).toBeGreaterThanOrEqual(0);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    });
  });

  describe('parseFitBenchCliArgs and formatFitBenchmarkReport', () => {
    it('CA-1: parses default and explicit valid CLI arguments', () => {
      const defaults = parseFitBenchCliArgs([]);
      expectTypeOf(defaults).toEqualTypeOf<FitBenchCliArgs>();
      expect(defaults).toEqual({
        scenarioId: undefined,
        iterations: DEFAULT_BENCH_ITERATIONS,
        warmup: DEFAULT_BENCH_WARMUP,
        budgetMs: DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS,
        seed: DEFAULT_BENCH_SEED,
        outPath: undefined,
      });

      const explicit = parseFitBenchCliArgs([
        '--scenario',
        'typical_combined',
        '--iterations',
        '7',
        '--warmup',
        '2',
        '--budget-ms',
        '75',
        '--seed',
        '42',
        '--out',
        '.benchmarks/fit-report.json',
      ]);
      expect(explicit).toEqual({
        scenarioId: 'typical_combined',
        iterations: 7,
        warmup: 2,
        budgetMs: 75,
        seed: 42,
        outPath: '.benchmarks/fit-report.json',
      });
    });

    it('CA-5: rejects invalid CLI arguments with clear errors', () => {
      const invalidInvocations: readonly string[][] = [
        ['--iterations', '0'],
        ['--iterations', '-2'],
        ['--iterations', '2.5'],
        ['--iterations', 'abc'],
        ['--warmup', '0'],
        ['--warmup', '-1'],
        ['--warmup', '1.5'],
        ['--warmup', 'nope'],
        ['--budget-ms', '0'],
        ['--budget-ms', '-10'],
        ['--budget-ms', 'NaN'],
        ['--budget-ms', 'Infinity'],
        ['--out', ''],
        ['--out', '   '],
        ['--scenario', ''],
        ['--scenario', '   '],
        ['--seed', 'abc'],
        ['--seed', '1.5'],
        ['--unknown', 'value'],
      ];

      for (const argv of invalidInvocations) {
        expect(() => parseFitBenchCliArgs(argv)).toThrow(Error);
      }
    });

    it('CA-1: formats a readable summary including latency, memory, event loop delay, and budget outcome', () => {
      const passingScenario: FitBenchmarkScenarioResult = {
        scenarioId: 'fast_combined_hits',
        description: 'Small offline combined scenario',
        trackCount: 12,
        targetTrackCount: 4,
        targetDurationSec: 840,
        popularityBalance: 'hits',
        iterations: 3,
        selectedTrackCount: 4,
        totalDurationSec: 842,
        satisfied: true,
        minMs: 0.25,
        p50Ms: 0.4,
        p95Ms: 0.85,
        maxMs: 0.9,
        heapUsedDeltaBytes: 128_000,
        peakHeapUsedBytes: 42_000_000,
        rssDeltaBytes: 256_000,
        peakRssBytes: 84_000_000,
        concurrentTimerDelayP95Ms: 1.2,
        concurrentTimerDelayMaxMs: 1.5,
        budgetMs: 50,
        withinBudget: true,
      };
      const passingReport: FitBenchmarkReport = {
        seed: DEFAULT_BENCH_SEED,
        nodeVersion: process.version,
        timestamp: '2026-12-26T19:00:00.000Z',
        budgetMs: 50,
        allWithinBudget: true,
        scenarios: [passingScenario],
      };
      const failingReport: FitBenchmarkReport = {
        ...passingReport,
        allWithinBudget: false,
        scenarios: [
          {
            ...passingScenario,
            concurrentTimerDelayMaxMs: 125.4,
            withinBudget: false,
          },
        ],
      };

      const passingOutput = formatFitBenchmarkReport(passingReport);
      const failingOutput = formatFitBenchmarkReport(failingReport);

      expect(passingOutput).toContain('fast_combined_hits');
      expect(passingOutput).toContain('0.85');
      expect(passingOutput).toContain('50');
      expect(passingOutput).toMatch(/heap/i);
      expect(passingOutput).toMatch(/rss/i);
      expect(passingOutput).toContain('1.5');
      expect(passingOutput).toMatch(/pass|ok|within/i);

      expect(failingOutput).toContain('fast_combined_hits');
      expect(failingOutput).toContain('125.4');
      expect(failingOutput).toMatch(/fail|exceed|over/i);
      expect(passingOutput).not.toBe(failingOutput);
    });
  });
});
