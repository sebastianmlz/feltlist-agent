import { HttpStatus } from '@nestjs/common';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { DEEZER_ATTRIBUTION, type ResolvedCatalogTrack } from '@/catalog';
import { DomainException } from '@/common/errors';
import type { PlaylistGraphRunOptions } from '@/agent/playlist.graph';
import type { ParsedConstraints, ProposedTrack } from '@/agent/schemas';
import type { AssembledPlaylist, PlaylistGraphStateType } from '@/agent/state';
import { EVAL_DATASET_VERSION } from './dataset';
import {
  EVALUATOR_NAMES,
  type EvalCaseResult,
  type EvalRunReport,
  type EvaluatorName,
  type PlaylistEvalCase,
} from './eval.types';
import {
  DEFAULT_EVAL_DELAY_MS,
  createLangSmithTracer,
  runPlaylistEvalSuite,
  type EvalGraphExecutor,
  type EvalTracerFactory,
  type EvalTracerFactoryInput,
  type EvalTracingConfig,
  type RunPlaylistEvalSuiteOptions,
} from './eval-runner';
import {
  compareEvalReports,
  evalReportSchema,
  formatComparisonReport,
  parseEvalReport,
  type CaseComparison,
  type EvalComparisonReport,
  type EvaluatorDelta,
} from './eval-compare';

function createTrack(
  index: number,
  overrides: Partial<ResolvedCatalogTrack> = {},
): ResolvedCatalogTrack {
  const padded = String(index).padStart(4, '0');
  return {
    isrc: `ZZTST250${padded}`,
    deezerTrackId: `${100000 + index}`,
    title: `Synthetic Track ${index}`,
    artist: `Synthetic Artist ${index}`,
    album: `Synthetic Album ${index}`,
    durationSec: 180,
    explicit: false,
    popularityRank: 500_000 - index * 1000,
    coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/synth-${padded}/500x500.jpg`,
    previewUrl: `https://cdns-preview-d.dzcdn.net/stream/c-synth-${padded}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${100000 + index}`,
    reason: 'Matches synthetic mood criteria.',
    ...overrides,
  };
}

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['focus'],
    ...overrides,
  };
}

function createProposedTracks(count: number): ProposedTrack[] {
  return Array.from({ length: count }, (_, idx) => ({
    artist: `Synthetic Artist ${idx + 1}`,
    title: `Synthetic Track ${idx + 1}`,
    reason: 'Fits prompt.',
  }));
}

function createPlaylist(overrides: Partial<AssembledPlaylist> = {}): AssembledPlaylist {
  const tracks = overrides.tracks ?? Array.from({ length: 10 }, (_, i) => createTrack(i + 1));
  return {
    title: 'Synthetic Playlist',
    moodSummary: 'Calm synthetic mood.',
    coverCollageUrls: [],
    totalDurationSec:
      overrides.totalDurationSec ?? tracks.reduce((sum, track) => sum + track.durationSec, 0),
    trackCount: overrides.trackCount ?? tracks.length,
    fulfillment: overrides.fulfillment ?? {
      status: 'complete',
      reason: null,
      missingTracks: 0,
      missingDurationSec: 0,
      durationDeltaSec: null,
      durationWithinTolerance: null,
    },
    constraintsApplied: overrides.constraintsApplied ?? createConstraints(),
    attribution: overrides.attribution ?? {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    metrics: overrides.metrics ?? {
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'not_needed',
      resolvedCount: tracks.length,
      fallbackUsedCount: 0,
      latencyMs: 120,
    },
    tracks,
  };
}

function createGraphState(overrides: Partial<PlaylistGraphStateType> = {}): PlaylistGraphStateType {
  const tracks =
    overrides.resolvedTracks ?? Array.from({ length: 10 }, (_, i) => createTrack(i + 1));
  const proposedTracks = overrides.proposedTracks ?? createProposedTracks(tracks.length);
  const finalPlaylist =
    overrides.finalPlaylist === undefined
      ? createPlaylist({
          tracks,
          metrics: {
            llmCalls: overrides.metrics?.llmCalls ?? 1,
            retryCount: overrides.retryCount ?? 0,
            retryOutcome: overrides.retryOutcome ?? 'not_needed',
            resolvedCount: tracks.length,
            fallbackUsedCount: overrides.metrics?.fallbackUsedCount ?? 0,
            latencyMs: 120,
          },
        })
      : overrides.finalPlaylist;

  return {
    prompt: 'Synthetic prompt',
    title: 'Synthetic Playlist',
    moodSummary: 'Calm synthetic mood.',
    constraints: createConstraints(),
    pendingProposals: [],
    proposedTracks,
    resolvedTracks: tracks,
    unresolvedProposals: [],
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: tracks,
    rejectedTracks: [],
    gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1,
    },
    finalPlaylist,
    ...overrides,
  };
}

function createEvalCase(id: string, overrides: Partial<PlaylistEvalCase> = {}): PlaylistEvalCase {
  return {
    id,
    description: `Description for ${id}`,
    prompt: `Synthetic prompt for ${id}`,
    language: 'en',
    moodTags: ['focus'],
    expected: { targetTrackCount: 10 },
    ...overrides,
  };
}

function createCaseResult(
  caseId: string,
  scoreMap: Record<EvaluatorName, number>,
  status: 'ok' | 'error' = 'ok',
): EvalCaseResult {
  const scores = {
    constraintCompliance: {
      score: scoreMap.constraintCompliance,
      passed: scoreMap.constraintCompliance === 1,
      details: `${scoreMap.constraintCompliance}`,
    },
    resolutionRate: {
      score: scoreMap.resolutionRate,
      passed: scoreMap.resolutionRate >= 0.7,
      details: `${scoreMap.resolutionRate}`,
    },
    noDuplicates: {
      score: scoreMap.noDuplicates,
      passed: scoreMap.noDuplicates === 1,
      details: `${scoreMap.noDuplicates}`,
    },
    previewCoverage: {
      score: scoreMap.previewCoverage,
      passed: scoreMap.previewCoverage >= 0.8,
      details: `${scoreMap.previewCoverage}`,
    },
    llmBudget: {
      score: scoreMap.llmBudget,
      passed: scoreMap.llmBudget >= 0.5,
      details: `${scoreMap.llmBudget}`,
    },
  };
  const overallScore =
    Math.round(
      (EVALUATOR_NAMES.reduce((sum, name) => sum + scoreMap[name], 0) / EVALUATOR_NAMES.length) *
        10_000,
    ) / 10_000;

  return {
    caseId,
    prompt: `Prompt for ${caseId}`,
    language: 'en',
    status,
    ...(status === 'error' ? { errorCode: 'INSUFFICIENT_TRACKS', errorMessage: 'No tracks' } : {}),
    latencyMs: 100,
    metrics: {
      llmCalls: status === 'ok' ? 1 : 0,
      retryCount: 0,
      proposedCount: status === 'ok' ? 10 : 0,
      resolvedCount: status === 'ok' ? 10 : 0,
      trackCount: status === 'ok' ? 10 : 0,
      totalDurationSec: status === 'ok' ? 1800 : 0,
      fallbackUsedCount: 0,
    },
    scores,
    overallScore,
  };
}

function createReport(
  cases: EvalCaseResult[],
  overrides: Partial<EvalRunReport> = {},
): EvalRunReport {
  const meanOf = (values: number[]) =>
    values.length === 0
      ? 0
      : Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 10_000) / 10_000;

  const averageScores = {
    constraintCompliance: meanOf(cases.map((c) => c.scores.constraintCompliance.score)),
    resolutionRate: meanOf(cases.map((c) => c.scores.resolutionRate.score)),
    noDuplicates: meanOf(cases.map((c) => c.scores.noDuplicates.score)),
    previewCoverage: meanOf(cases.map((c) => c.scores.previewCoverage.score)),
    llmBudget: meanOf(cases.map((c) => c.scores.llmBudget.score)),
  };

  return {
    schemaVersion: 1,
    runId: 'run-baseline',
    timestamp: '2026-01-01T10:00:00.000Z',
    datasetVersion: EVAL_DATASET_VERSION,
    model: 'gemini-2.5-flash',
    tag: 'baseline',
    tracingEnabled: false,
    caseCount: cases.length,
    successCount: cases.filter((c) => c.status === 'ok').length,
    errorCount: cases.filter((c) => c.status === 'error').length,
    totalLlmCalls: cases.reduce((sum, c) => sum + c.metrics.llmCalls, 0),
    averageScores,
    overallScore: meanOf(cases.map((c) => c.overallScore)),
    cases,
    ...overrides,
  };
}

describe('eval-runner', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-runner.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: exports expected runner and comparator types and default delay constant', () => {
    expect(DEFAULT_EVAL_DELAY_MS).toBe(15_000);
    expectTypeOf<EvalGraphExecutor>().toEqualTypeOf<{
      run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>;
    }>();
    expectTypeOf<EvalTracingConfig>().toEqualTypeOf<{
      enabled: boolean;
      projectName: string;
    }>();
    expectTypeOf<EvalTracerFactoryInput>().toEqualTypeOf<{
      projectName: string;
      tags: string[];
      metadata: Record<string, unknown>;
    }>();
    expectTypeOf<EvalTracerFactory>().toEqualTypeOf<
      (input: EvalTracerFactoryInput) => NonNullable<PlaylistGraphRunOptions['callbacks']>
    >();
    expectTypeOf<RunPlaylistEvalSuiteOptions>().toExtend<{
      model: string;
      delayMs?: number;
      tag?: string;
    }>();
    expectTypeOf<EvaluatorDelta>().toEqualTypeOf<{
      baseline: number;
      candidate: number;
      delta: number;
    }>();
    expectTypeOf<CaseComparison>().toExtend<{
      caseId: string;
      baselineStatus: 'ok' | 'error';
      candidateStatus: 'ok' | 'error';
    }>();
    expectTypeOf<EvalComparisonReport>().toExtend<{
      onlyInBaseline: string[];
      onlyInCandidate: string[];
    }>();
  });

  it('CA-1 & CA-3: runs cases sequentially without tracing, sleeps between cases, and aggregates scores', async () => {
    const cases = [
      createEvalCase('case-a', { expected: { targetTrackCount: 10 } }),
      createEvalCase('case-b', { expected: { targetTrackCount: 8 } }),
      createEvalCase('case-c', { expected: { targetTrackCount: 5 } }),
    ];

    const events: string[] = [];
    let tick = 1_000;
    const sleep = vi.fn(async (ms: number) => {
      events.push(`sleep:${ms}`);
      await Promise.resolve();
    });
    const createTracer = vi.fn<EvalTracerFactory>(() => []);
    const flushCallbacks = vi.fn(() => Promise.resolve());

    const run = vi.fn<EvalGraphExecutor['run']>(async (prompt) => {
      const id = prompt.replace('Synthetic prompt for ', '');
      events.push(`start:${id}`);
      await Promise.resolve();
      events.push(`end:${id}`);
      if (id === 'case-b') {
        const tracks = Array.from({ length: 8 }, (_, i) => createTrack(i + 1));
        return createGraphState({
          proposedTracks: createProposedTracks(10),
          resolvedTracks: tracks,
          retryCount: 1,
          retryOutcome: 'succeeded',
          metrics: { llmCalls: 2, fallbackUsedCount: 1, startedAtMs: 1 },
          finalPlaylist: createPlaylist({
            tracks,
            metrics: {
              llmCalls: 2,
              retryCount: 1,
              retryOutcome: 'succeeded',
              resolvedCount: 8,
              fallbackUsedCount: 1,
              latencyMs: 50,
            },
          }),
        });
      }
      const count = id === 'case-c' ? 5 : 10;
      const tracks = Array.from({ length: count }, (_, i) => createTrack(i + 1));
      return createGraphState({
        proposedTracks: createProposedTracks(count),
        resolvedTracks: tracks,
        metrics: { llmCalls: 1, fallbackUsedCount: 0, startedAtMs: 1 },
      });
    });

    const report = await runPlaylistEvalSuite(
      { run },
      {
        cases,
        model: 'gemini-2.5-flash',
        tag: 'local-check',
        runId: 'run-123',
        delayMs: 250,
        tracing: { enabled: false, projectName: 'feltlist-agent-evals' },
        createTracer,
        flushCallbacks,
        sleep,
        now: () => {
          tick += 100;
          return tick;
        },
      },
    );

    expect(events).toEqual([
      'start:case-a',
      'end:case-a',
      'sleep:250',
      'start:case-b',
      'end:case-b',
      'sleep:250',
      'start:case-c',
      'end:case-c',
    ]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(250);
    expect(createTracer).not.toHaveBeenCalled();
    expect(flushCallbacks).not.toHaveBeenCalled();
    expect(run).toHaveBeenNthCalledWith(1, 'Synthetic prompt for case-a');
    expect(run).toHaveBeenNthCalledWith(2, 'Synthetic prompt for case-b');
    expect(run).toHaveBeenNthCalledWith(3, 'Synthetic prompt for case-c');

    expect(report.schemaVersion).toBe(1);
    expect(report.runId).toBe('run-123');
    expect(report.datasetVersion).toBe(EVAL_DATASET_VERSION);
    expect(report.model).toBe('gemini-2.5-flash');
    expect(report.tag).toBe('local-check');
    expect(report.tracingEnabled).toBe(false);
    expect(report.langsmithProject).toBeUndefined();
    expect(report.caseCount).toBe(3);
    expect(report.successCount).toBe(3);
    expect(report.errorCount).toBe(0);
    expect(report.totalLlmCalls).toBe(4);
    expect(Number.isNaN(Date.parse(report.timestamp))).toBe(false);
    expect(report.cases[1]?.metrics).toMatchObject({
      llmCalls: 2,
      retryCount: 1,
      proposedCount: 10,
      resolvedCount: 8,
      trackCount: 8,
      fallbackUsedCount: 1,
    });
    expect(report.averageScores).toEqual({
      constraintCompliance: 1,
      resolutionRate: 0.9333,
      noDuplicates: 1,
      previewCoverage: 1,
      llmBudget: 0.8333,
    });
    expect(report.overallScore).toBe(0.9533);
  });

  it('CA-1: defaults delayMs to DEFAULT_EVAL_DELAY_MS and filters cases with caseId and limit', async () => {
    const cases = [createEvalCase('one'), createEvalCase('two'), createEvalCase('three')];
    const sleep = vi.fn(() => Promise.resolve());
    const run = vi.fn<EvalGraphExecutor['run']>(() => Promise.resolve(createGraphState()));

    const limitedReport = await runPlaylistEvalSuite(
      { run },
      { cases, limit: 2, model: 'gemini-2.5-flash', sleep },
    );
    expect(limitedReport.cases.map((c) => c.caseId)).toEqual(['one', 'two']);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(DEFAULT_EVAL_DELAY_MS);

    sleep.mockClear();
    run.mockClear();

    const singleReport = await runPlaylistEvalSuite(
      { run },
      { cases, caseId: 'three', model: 'gemini-2.5-flash', sleep },
    );
    expect(singleReport.cases.map((c) => c.caseId)).toEqual(['three']);
    expect(sleep).not.toHaveBeenCalled();

    await expect(
      runPlaylistEvalSuite({ run }, { cases, caseId: 'missing', model: 'gemini-2.5-flash', sleep }),
    ).rejects.toThrow(/missing/);
  });

  it('CA-2 & CA-3: attaches LangSmith tracer callbacks, tags, metadata, runName and flushes when tracing is enabled', async () => {
    const cases = [createEvalCase('focus-en'), createEvalCase('rock-es', { language: 'es' })];
    const fakeCallback = BaseCallbackHandler.fromMethods({});
    const createTracer = vi.fn<EvalTracerFactory>(() => [fakeCallback]);
    const flushCallbacks = vi.fn(() => Promise.resolve());
    const run = vi.fn<EvalGraphExecutor['run']>(() => Promise.resolve(createGraphState()));

    const report = await runPlaylistEvalSuite(
      { run },
      {
        cases,
        model: 'gemini-2.5-pro',
        tag: 'prompt-v2',
        runId: 'eval-run-42',
        delayMs: 0,
        tracing: { enabled: true, projectName: 'feltlist-agent-evals' },
        createTracer,
        flushCallbacks,
        sleep: () => Promise.resolve(),
      },
    );

    expect(report.tracingEnabled).toBe(true);
    expect(report.langsmithProject).toBe('feltlist-agent-evals');
    expect(createTracer).toHaveBeenCalledTimes(2);
    expect(createTracer).toHaveBeenNthCalledWith(1, {
      projectName: 'feltlist-agent-evals',
      tags: ['feltlist-eval', 'focus-en', 'gemini-2.5-pro', 'prompt-v2'],
      metadata: {
        evalRunId: 'eval-run-42',
        caseId: 'focus-en',
        model: 'gemini-2.5-pro',
        tag: 'prompt-v2',
        datasetVersion: EVAL_DATASET_VERSION,
        synthetic: true,
      },
    });
    expect(run).toHaveBeenNthCalledWith(1, 'Synthetic prompt for focus-en', {
      callbacks: [fakeCallback],
      tags: ['feltlist-eval', 'focus-en', 'gemini-2.5-pro', 'prompt-v2'],
      metadata: {
        evalRunId: 'eval-run-42',
        caseId: 'focus-en',
        model: 'gemini-2.5-pro',
        tag: 'prompt-v2',
        datasetVersion: EVAL_DATASET_VERSION,
        synthetic: true,
      },
      runName: 'eval:focus-en',
    });
    expect(flushCallbacks).toHaveBeenCalledTimes(1);
  });

  it('CA-2 & CA-3: tolerates flushCallbacks rejection without losing the local eval report', async () => {
    const cases = [createEvalCase('focus-en')];
    const createTracer = vi.fn<EvalTracerFactory>(() => [BaseCallbackHandler.fromMethods({})]);
    const flushCallbacks = vi.fn(() => Promise.reject(new Error('LangSmith flush timed out')));
    const run = vi.fn<EvalGraphExecutor['run']>(() => Promise.resolve(createGraphState()));

    const report = await runPlaylistEvalSuite(
      { run },
      {
        cases,
        model: 'gemini-2.5-flash',
        delayMs: 0,
        tracing: { enabled: true, projectName: 'feltlist-agent-evals' },
        createTracer,
        flushCallbacks,
        sleep: () => Promise.resolve(),
      },
    );

    expect(flushCallbacks).toHaveBeenCalledTimes(1);
    expect(report.caseCount).toBe(1);
    expect(report.successCount).toBe(1);
    expect(report.errorCount).toBe(0);
  });

  it('CA-1 & CA-4: isolates per-case DomainException and network errors with score 0 and continues', async () => {
    const cases = [
      createEvalCase('insufficient'),
      createEvalCase('network-fail'),
      createEvalCase('healthy'),
    ];
    const run = vi.fn<EvalGraphExecutor['run']>((prompt) => {
      if (prompt.includes('insufficient')) {
        return Promise.reject(
          new DomainException(
            'INSUFFICIENT_TRACKS',
            'Could not assemble a playlist',
            HttpStatus.UNPROCESSABLE_ENTITY,
          ),
        );
      }
      if (prompt.includes('network-fail')) {
        return Promise.reject(new TypeError('socket hang up'));
      }
      return Promise.resolve(createGraphState());
    });

    const report = await runPlaylistEvalSuite(
      { run },
      {
        cases,
        model: 'gemini-2.5-flash',
        delayMs: 0,
        sleep: () => Promise.resolve(),
      },
    );

    expect(run).toHaveBeenCalledTimes(3);
    expect(report.caseCount).toBe(3);
    expect(report.successCount).toBe(1);
    expect(report.errorCount).toBe(2);
    expect(report.totalLlmCalls).toBe(1);

    const [insufficient, networkFail, healthy] = report.cases;
    expect(insufficient).toMatchObject({
      caseId: 'insufficient',
      status: 'error',
      errorCode: 'INSUFFICIENT_TRACKS',
      errorMessage: 'Could not assemble a playlist',
      overallScore: 0,
    });
    for (const name of EVALUATOR_NAMES) {
      expect(insufficient?.scores[name].score).toBe(0);
      expect(insufficient?.scores[name].passed).toBe(false);
    }

    expect(networkFail).toMatchObject({
      caseId: 'network-fail',
      status: 'error',
      errorCode: 'TypeError',
      errorMessage: 'socket hang up',
      overallScore: 0,
    });

    expect(healthy).toMatchObject({
      caseId: 'healthy',
      status: 'ok',
      overallScore: 1,
    });
    expect(healthy?.errorCode).toBeUndefined();
    expect(healthy?.errorMessage).toBeUndefined();
  });

  it('CA-3: createLangSmithTracer builds a LangChainTracer callback array offline', () => {
    const callbacks = createLangSmithTracer({
      projectName: 'feltlist-agent-evals',
      tags: ['feltlist-eval', 'case-1'],
      metadata: { evalRunId: 'run-1', synthetic: true },
    });

    expect(Array.isArray(callbacks)).toBe(true);
    expect(callbacks).toHaveLength(1);
    const tracer = (callbacks as unknown[])[0];
    expect(tracer).toBeInstanceOf(LangChainTracer);
    expect((tracer as LangChainTracer).projectName).toBe('feltlist-agent-evals');
  });
});

describe('eval-compare', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-runner.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-2 & CA-4: parseEvalReport validates valid reports and rejects corrupted or invalid schemas', () => {
    const valid = createReport([
      createCaseResult('case-1', {
        constraintCompliance: 1,
        resolutionRate: 0.9,
        noDuplicates: 1,
        previewCoverage: 0.8,
        llmBudget: 1,
      }),
    ]);

    expect(evalReportSchema.safeParse(valid).success).toBe(true);
    expect(parseEvalReport(valid)).toEqual(valid);

    expect(() => parseEvalReport(null)).toThrow();
    expect(() => parseEvalReport({})).toThrow();
    expect(() => parseEvalReport({ ...valid, schemaVersion: 2 })).toThrow();
    expect(() => parseEvalReport({ ...valid, cases: 'not-an-array' })).toThrow();
  });

  it('CA-2 & CA-4: compares matching reports with positive, negative, and zero deltas', () => {
    const baseline = createReport(
      [
        createCaseResult('case-1', {
          constraintCompliance: 0.5,
          resolutionRate: 0.8,
          noDuplicates: 1,
          previewCoverage: 0.9,
          llmBudget: 0.5,
        }),
        createCaseResult('case-2', {
          constraintCompliance: 1,
          resolutionRate: 0.7,
          noDuplicates: 1,
          previewCoverage: 0.8,
          llmBudget: 1,
        }),
      ],
      { runId: 'run-base', model: 'gemini-2.5-flash', tag: 'prompt-v1' },
    );

    const candidate = createReport(
      [
        createCaseResult('case-1', {
          constraintCompliance: 1,
          resolutionRate: 0.8,
          noDuplicates: 1,
          previewCoverage: 0.6,
          llmBudget: 1,
        }),
        createCaseResult('case-2', {
          constraintCompliance: 1,
          resolutionRate: 0.9,
          noDuplicates: 1,
          previewCoverage: 0.8,
          llmBudget: 1,
        }),
      ],
      {
        runId: 'run-cand',
        timestamp: '2026-01-02T10:00:00.000Z',
        model: 'gemini-2.5-pro',
        tag: 'prompt-v2',
      },
    );

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.baseline).toEqual({
      runId: 'run-base',
      timestamp: '2026-01-01T10:00:00.000Z',
      model: 'gemini-2.5-flash',
      tag: 'prompt-v1',
      datasetVersion: EVAL_DATASET_VERSION,
    });
    expect(comparison.candidate).toEqual({
      runId: 'run-cand',
      timestamp: '2026-01-02T10:00:00.000Z',
      model: 'gemini-2.5-pro',
      tag: 'prompt-v2',
      datasetVersion: EVAL_DATASET_VERSION,
    });
    expect(comparison.onlyInBaseline).toEqual([]);
    expect(comparison.onlyInCandidate).toEqual([]);
    expect(comparison.evaluators.constraintCompliance).toEqual({
      baseline: 0.75,
      candidate: 1,
      delta: 0.25,
    });
    expect(comparison.evaluators.resolutionRate).toEqual({
      baseline: 0.75,
      candidate: 0.85,
      delta: 0.1,
    });
    expect(comparison.evaluators.noDuplicates).toEqual({
      baseline: 1,
      candidate: 1,
      delta: 0,
    });
    expect(comparison.evaluators.previewCoverage).toEqual({
      baseline: 0.85,
      candidate: 0.7,
      delta: -0.15,
    });
    expect(comparison.evaluators.llmBudget).toEqual({
      baseline: 0.75,
      candidate: 1,
      delta: 0.25,
    });
    expect(comparison.overall).toEqual({
      baseline: 0.82,
      candidate: 0.91,
      delta: 0.09,
    });
    expect(comparison.cases).toHaveLength(2);
    expect(comparison.cases[0]).toMatchObject({
      caseId: 'case-1',
      baselineStatus: 'ok',
      candidateStatus: 'ok',
      overall: { baseline: 0.74, candidate: 0.88, delta: 0.14 },
    });
  });

  it('CA-2 & CA-4: handles partial case overlap by computing deltas on common cases and listing exclusive IDs', () => {
    const baseline = createReport([
      createCaseResult('common-1', {
        constraintCompliance: 0.5,
        resolutionRate: 0.5,
        noDuplicates: 1,
        previewCoverage: 1,
        llmBudget: 0.5,
      }),
      createCaseResult('only-base', {
        constraintCompliance: 1,
        resolutionRate: 1,
        noDuplicates: 1,
        previewCoverage: 1,
        llmBudget: 1,
      }),
    ]);

    const candidate = createReport(
      [
        createCaseResult('common-1', {
          constraintCompliance: 1,
          resolutionRate: 1,
          noDuplicates: 1,
          previewCoverage: 1,
          llmBudget: 1,
        }),
        createCaseResult(
          'only-cand',
          {
            constraintCompliance: 0,
            resolutionRate: 0,
            noDuplicates: 0,
            previewCoverage: 0,
            llmBudget: 0,
          },
          'error',
        ),
      ],
      { runId: 'run-cand', model: 'gemini-2.5-pro', tag: 'cand' },
    );

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.onlyInBaseline).toEqual(['only-base']);
    expect(comparison.onlyInCandidate).toEqual(['only-cand']);
    expect(comparison.cases.map((c) => c.caseId)).toEqual(['common-1']);
    expect(comparison.evaluators.constraintCompliance).toEqual({
      baseline: 0.5,
      candidate: 1,
      delta: 0.5,
    });
    expect(comparison.overall).toEqual({
      baseline: 0.7,
      candidate: 1,
      delta: 0.3,
    });

    const formatted = formatComparisonReport(comparison);
    expect(formatted).toContain('gemini-2.5-flash');
    expect(formatted).toContain('gemini-2.5-pro');
    expect(formatted).toContain('baseline');
    expect(formatted).toContain('cand');
    expect(formatted).toContain(EVAL_DATASET_VERSION);
    expect(formatted).toContain('2026-01-01T10:00:00.000Z');
    for (const name of EVALUATOR_NAMES) {
      expect(formatted).toContain(name);
    }
    expect(formatted).toContain('common-1');
    expect(formatted).toContain('only-base');
    expect(formatted).toContain('only-cand');
  });
});
