import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import type { ResolvedCatalogTrack } from '@/catalog';
import {
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  type ParsedConstraints,
  type PopularityBalance,
} from '../schemas';
import { selectTracksByDurationAndPopularity } from './duration-popularity-fit';

export const DEFAULT_BENCH_SEED = 20260405;
export const DEFAULT_BENCH_ITERATIONS = 5;
export const DEFAULT_BENCH_WARMUP = 1;
export const DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50;
export const COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200;

const DEFAULT_PROBE_INTERVAL_MS = 5;
const MIN_POPULARITY_RANK = 10_000;
const MAX_POPULARITY_RANK = 990_000;
const BYTES_PER_MIB = 1024 * 1024;

export interface FitBenchmarkScenario {
  readonly id: string;
  readonly description: string;
  readonly trackCount: number;
  readonly minTrackDurationSec: number;
  readonly maxTrackDurationSec: number;
  readonly constraints: ParsedConstraints;
}

export interface FitBenchmarkScenarioResult {
  readonly scenarioId: string;
  readonly description: string;
  readonly trackCount: number;
  readonly targetTrackCount: number | null;
  readonly targetDurationSec: number | null;
  readonly popularityBalance: PopularityBalance;
  readonly iterations: number;
  readonly selectedTrackCount: number;
  readonly totalDurationSec: number;
  readonly satisfied: boolean;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly heapUsedDeltaBytes: number;
  readonly peakHeapUsedBytes: number;
  readonly rssDeltaBytes: number;
  readonly peakRssBytes: number;
  readonly concurrentTimerDelayP95Ms: number;
  readonly concurrentTimerDelayMaxMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
}

export interface FitBenchmarkReport {
  readonly seed: number;
  readonly nodeVersion: string;
  readonly timestamp: string;
  readonly budgetMs: number;
  readonly allWithinBudget: boolean;
  readonly scenarios: readonly FitBenchmarkScenarioResult[];
}

export interface FitBenchmarkRunOptions {
  readonly seed?: number;
  readonly iterations?: number;
  readonly warmup?: number;
  readonly budgetMs?: number;
  readonly scenarioId?: string;
  readonly scenarios?: readonly FitBenchmarkScenario[];
  readonly probeIntervalMs?: number;
}

export interface ConcurrentHealthProbeResult {
  readonly statusCode: number;
  readonly latencyMs: number;
}

export const FIT_BENCHMARK_SCENARIOS: readonly FitBenchmarkScenario[] = [
  {
    id: 'typical_duration_only',
    description: 'Typical duration-only fit (45 tracks, 3600s, balanced)',
    trackCount: 45,
    minTrackDurationSec: 150,
    maxTrackDurationSec: 360,
    constraints: {
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'ambient'],
      targetDurationSec: 3_600,
    },
  },
  {
    id: 'typical_combined',
    description: 'Typical combined fit (30 tracks, 15 target tracks, 3600s, balanced)',
    trackCount: 30,
    minTrackDurationSec: 150,
    maxTrackDurationSec: 360,
    constraints: {
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['indie', 'upbeat'],
      targetTrackCount: 15,
      targetDurationSec: 3_600,
    },
  },
  {
    id: 'max_duration_only',
    description: 'Maximum duration-only fit (150 tracks, 14400s, balanced)',
    trackCount: 150,
    minTrackDurationSec: 150,
    maxTrackDurationSec: 360,
    constraints: {
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['roadtrip', 'focus'],
      targetDurationSec: MAX_TARGET_DURATION_SEC,
    },
  },
  {
    id: 'max_combined_balanced',
    description: 'Maximum combined fit (150 tracks, 50 target tracks, 14400s, balanced, 150-360s)',
    trackCount: 150,
    minTrackDurationSec: 150,
    maxTrackDurationSec: 360,
    constraints: {
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['workout', 'electronic'],
      targetTrackCount: MAX_TARGET_TRACK_COUNT,
      targetDurationSec: MAX_TARGET_DURATION_SEC,
    },
  },
  {
    id: 'max_combined_varied_hits',
    description:
      'Maximum combined fit with varied durations (150 tracks, 50 target tracks, 14400s, hits, 120-420s)',
    trackCount: 150,
    minTrackDurationSec: 120,
    maxTrackDurationSec: 420,
    constraints: {
      allowExplicit: true,
      popularityBalance: 'hits',
      moodTags: ['party', 'pop'],
      targetTrackCount: MAX_TARGET_TRACK_COUNT,
      targetDurationSec: MAX_TARGET_DURATION_SEC,
    },
  },
];

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomIntInclusive(nextRandom: () => number, min: number, max: number): number {
  return min + Math.floor(nextRandom() * (max - min + 1));
}

export function createSeededTrackPool(
  count: number,
  options?: {
    seed?: number;
    minDurationSec?: number;
    maxDurationSec?: number;
  },
): ResolvedCatalogTrack[] {
  const safeCount = Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
  if (safeCount === 0) return [];

  const seed = options?.seed ?? DEFAULT_BENCH_SEED;
  const minDurationSec = Math.max(1, Math.round(options?.minDurationSec ?? 150));
  const maxDurationSec = Math.max(minDurationSec, Math.round(options?.maxDurationSec ?? 360));
  const nextRandom = createMulberry32(seed);
  const tracks: ResolvedCatalogTrack[] = [];

  for (let index = 0; index < safeCount; index++) {
    const durationSec = randomIntInclusive(nextRandom, minDurationSec, maxDurationSec);
    const popularityRank = randomIntInclusive(nextRandom, MIN_POPULARITY_RANK, MAX_POPULARITY_RANK);
    const idNumber = 1_000_000 + index;
    const isrcSerial = String(26_000_000 + index).padStart(8, '0');
    tracks.push({
      isrc: `USFL${isrcSerial}`,
      deezerTrackId: String(idNumber),
      title: `Benchmark Track ${index + 1}`,
      artist: `Benchmark Artist ${(index % 30) + 1}`,
      album: `Benchmark Album ${(index % 15) + 1}`,
      durationSec,
      explicit: false,
      popularityRank,
      coverUrl: `https://cdn.example.invalid/covers/${idNumber}.jpg`,
      previewUrl: `https://cdn.example.invalid/previews/${idNumber}.mp3`,
      previewSource: 'deezer',
      externalUrl: `https://www.deezer.com/track/${idNumber}`,
    });
  }

  return tracks;
}

export function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, percentile));
  if (clamped === 0) return sortedValues[0] ?? 0;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(clamped * sortedValues.length) - 1),
  );
  return sortedValues[index] ?? 0;
}

interface MeasuredIteration<T> {
  readonly result: T;
  readonly durationMs: number;
  readonly timerDelayMs: number;
  readonly heapUsedDeltaBytes: number;
  readonly peakHeapUsedBytes: number;
  readonly rssDeltaBytes: number;
  readonly peakRssBytes: number;
}

function measureIterationWithTimerDelay<T>(
  probeIntervalMs: number,
  work: () => T,
): Promise<MeasuredIteration<T>> {
  return new Promise((resolve, reject) => {
    const expectedFiredAt = performance.now() + probeIntervalMs;
    let timerDelayMs: number | undefined;
    let workOutcome: Omit<MeasuredIteration<T>, 'timerDelayMs'> | undefined;

    const finishIfReady = () => {
      if (timerDelayMs !== undefined && workOutcome !== undefined) {
        resolve({ ...workOutcome, timerDelayMs });
      }
    };

    const timer = setTimeout(() => {
      timerDelayMs = Math.max(0, performance.now() - expectedFiredAt);
      finishIfReady();
    }, probeIntervalMs);

    setImmediate(() => {
      try {
        const beforeMemory = process.memoryUsage();
        const startMs = performance.now();
        const result = work();
        const durationMs = Math.max(0, performance.now() - startMs);
        const afterMemory = process.memoryUsage();
        workOutcome = {
          result,
          durationMs,
          heapUsedDeltaBytes: Math.max(0, afterMemory.heapUsed - beforeMemory.heapUsed),
          peakHeapUsedBytes: Math.max(beforeMemory.heapUsed, afterMemory.heapUsed),
          rssDeltaBytes: Math.max(0, afterMemory.rss - beforeMemory.rss),
          peakRssBytes: Math.max(beforeMemory.rss, afterMemory.rss),
        };
        finishIfReady();
      } catch (error) {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

function resolveScenarios(
  scenarios: readonly FitBenchmarkScenario[],
  scenarioId?: string,
): readonly FitBenchmarkScenario[] {
  if (scenarioId === undefined) return scenarios;
  const matched = scenarios.filter((scenario) => scenario.id === scenarioId);
  if (matched.length === 0) {
    throw new Error(`Unknown fit benchmark scenario: "${scenarioId}"`);
  }
  return matched;
}

export async function runFitBenchmark(
  options?: FitBenchmarkRunOptions,
): Promise<FitBenchmarkReport> {
  const seed = options?.seed ?? DEFAULT_BENCH_SEED;
  const iterations = Math.max(1, Math.trunc(options?.iterations ?? DEFAULT_BENCH_ITERATIONS));
  const warmup = Math.max(0, Math.trunc(options?.warmup ?? DEFAULT_BENCH_WARMUP));
  const budgetMs = options?.budgetMs ?? DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS;
  const probeIntervalMs = Math.max(1, options?.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS);
  const selectedScenarios = resolveScenarios(
    options?.scenarios ?? FIT_BENCHMARK_SCENARIOS,
    options?.scenarioId,
  );

  const results: FitBenchmarkScenarioResult[] = [];

  for (const scenario of selectedScenarios) {
    const pool = createSeededTrackPool(scenario.trackCount, {
      seed,
      minDurationSec: scenario.minTrackDurationSec,
      maxDurationSec: scenario.maxTrackDurationSec,
    });

    for (let i = 0; i < warmup; i++) {
      selectTracksByDurationAndPopularity(pool, scenario.constraints);
    }

    const durationsMs: number[] = [];
    const timerDelaysMs: number[] = [];
    let heapUsedDeltaBytes = 0;
    let peakHeapUsedBytes = 0;
    let rssDeltaBytes = 0;
    let peakRssBytes = 0;
    let selectedTrackCount = 0;
    let totalDurationSec = 0;
    let satisfied = false;

    for (let i = 0; i < iterations; i++) {
      const sample = await measureIterationWithTimerDelay(probeIntervalMs, () =>
        selectTracksByDurationAndPopularity(pool, scenario.constraints),
      );
      durationsMs.push(sample.durationMs);
      timerDelaysMs.push(sample.timerDelayMs);
      heapUsedDeltaBytes = Math.max(heapUsedDeltaBytes, sample.heapUsedDeltaBytes);
      peakHeapUsedBytes = Math.max(peakHeapUsedBytes, sample.peakHeapUsedBytes);
      rssDeltaBytes = Math.max(rssDeltaBytes, sample.rssDeltaBytes);
      peakRssBytes = Math.max(peakRssBytes, sample.peakRssBytes);

      selectedTrackCount = sample.result.selectedTracks.length;
      totalDurationSec = sample.result.selectedTracks.reduce(
        (sum, track) => sum + track.durationSec,
        0,
      );
      satisfied = sample.result.gapReport.satisfied;
    }

    const sortedDurations = [...durationsMs].sort((a, b) => a - b);
    const sortedDelays = [...timerDelaysMs].sort((a, b) => a - b);
    const minMs = sortedDurations[0] ?? 0;
    const p50Ms = computePercentile(sortedDurations, 0.5);
    const p95Ms = computePercentile(sortedDurations, 0.95);
    const maxMs = sortedDurations[sortedDurations.length - 1] ?? 0;
    const concurrentTimerDelayP95Ms = computePercentile(sortedDelays, 0.95);
    const concurrentTimerDelayMaxMs = sortedDelays[sortedDelays.length - 1] ?? 0;
    const withinBudget = concurrentTimerDelayMaxMs <= budgetMs && p95Ms <= budgetMs;

    results.push({
      scenarioId: scenario.id,
      description: scenario.description,
      trackCount: scenario.trackCount,
      targetTrackCount: scenario.constraints.targetTrackCount ?? null,
      targetDurationSec: scenario.constraints.targetDurationSec ?? null,
      popularityBalance: scenario.constraints.popularityBalance,
      iterations,
      selectedTrackCount,
      totalDurationSec,
      satisfied,
      minMs,
      p50Ms,
      p95Ms,
      maxMs,
      heapUsedDeltaBytes,
      peakHeapUsedBytes,
      rssDeltaBytes,
      peakRssBytes,
      concurrentTimerDelayP95Ms,
      concurrentTimerDelayMaxMs,
      budgetMs,
      withinBudget,
    });
  }

  return {
    seed,
    nodeVersion: process.version,
    timestamp: new Date().toISOString(),
    budgetMs,
    allWithinBudget: results.every((result) => result.withinBudget),
    scenarios: results,
  };
}

export function measureConcurrentHealthDelay(
  healthUrl: string,
  work: () => void,
): Promise<ConcurrentHealthProbeResult> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(healthUrl);
    const getter = parsedUrl.protocol === 'https:' ? httpsGet : httpGet;
    const startMs = performance.now();

    let settled = false;
    let workDone = false;
    let probeResult: ConcurrentHealthProbeResult | undefined;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const finishIfReady = () => {
      if (settled || !workDone || !probeResult) return;
      settled = true;
      resolve(probeResult);
    };

    const req = getter(parsedUrl, (response) => {
      response.resume();
      response.on('error', fail);
      response.on('end', () => {
        probeResult = {
          statusCode: response.statusCode ?? 0,
          latencyMs: Math.max(0, performance.now() - startMs),
        };
        finishIfReady();
      });
    });

    req.on('error', fail);

    setImmediate(() => {
      try {
        work();
        workDone = true;
        finishIfReady();
      } catch (error) {
        req.destroy();
        fail(error);
      }
    });
  });
}

function formatMiB(bytes: number): string {
  return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB`;
}

export function formatFitBenchmarkReport(report: FitBenchmarkReport): string {
  const overallStatus = report.allWithinBudget ? 'PASS (within budget)' : 'FAIL (exceeded budget)';
  const lines: string[] = [
    `Duration & Popularity Fit Benchmark | ${overallStatus}`,
    `Seed: ${report.seed} | Node: ${report.nodeVersion} | Budget: ${report.budgetMs} ms | Timestamp: ${report.timestamp}`,
  ];

  for (const scenario of report.scenarios) {
    const status = scenario.withinBudget ? 'PASS' : 'FAIL';
    const targetTracks = scenario.targetTrackCount ?? 'auto';
    const targetDuration = scenario.targetDurationSec ?? 'none';
    lines.push(
      [
        `[${status}] ${scenario.scenarioId}`,
        `pool=${scenario.trackCount} targetTracks=${targetTracks} targetDurationSec=${targetDuration} balance=${scenario.popularityBalance}`,
        `selected=${scenario.selectedTrackCount} totalSec=${scenario.totalDurationSec} satisfied=${scenario.satisfied}`,
        `latency(ms): min=${scenario.minMs.toFixed(2)} p50=${scenario.p50Ms.toFixed(2)} p95=${scenario.p95Ms.toFixed(2)} max=${scenario.maxMs.toFixed(2)}`,
        `eventLoopDelay(ms): p95=${scenario.concurrentTimerDelayP95Ms.toFixed(2)} max=${scenario.concurrentTimerDelayMaxMs.toFixed(2)} (budget=${scenario.budgetMs} ms)`,
        `memory: heapDelta=${formatMiB(scenario.heapUsedDeltaBytes)} peakHeap=${formatMiB(scenario.peakHeapUsedBytes)} rssDelta=${formatMiB(scenario.rssDeltaBytes)} peakRss=${formatMiB(scenario.peakRssBytes)}`,
      ].join(' | '),
    );
  }

  return lines.join('\n');
}
