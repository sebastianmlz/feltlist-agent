import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { EVAL_DATASET_VERSION } from './dataset';
import {
  EVALUATOR_NAMES,
  type CaseEvaluatorScores,
  type EvalCaseResult,
  type EvalLanguage,
  type EvalRunReport,
  type EvaluatorName,
  type EvaluatorScore,
  type EvaluatorSummaryScores,
  type PlaylistEvalCase,
  type PlaylistEvalExpected,
} from './eval.types';
import { DEFAULT_EVAL_DELAY_MS } from './eval-runner';
import { formatEvalSummary, parseEvalCliArgs, resolveEvalExitCode } from './eval-playlists.cli';
import { parseCompareCliArgs, readHumanReviewReport } from './eval-compare.cli';
import {
  DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD,
  MOOD_RELEVANCE_RUBRIC_VERSION,
} from './mood-rubric';
import { HUMAN_RUBRIC_DIMENSIONS } from './mood-rubric.types';
import * as evalsBarrel from './index';
import type {
  CaseComparison,
  CompareHumanReviewsOptions,
  EvalComparisonReport,
  EvalGraphExecutor,
  EvalTracerFactory,
  EvalTracerFactoryInput,
  EvalTracingConfig,
  EvaluatorDelta,
  HumanCaseComparison,
  HumanCaseReview,
  HumanCaseSummary,
  HumanComparisonWarning,
  HumanComparisonWarningCode,
  HumanDimensionAverages,
  HumanDimensionDisagreement,
  HumanDimensionScores,
  HumanReviewComparisonReport,
  HumanReviewReport,
  HumanReviewSummary,
  HumanRubricDimension,
  HumanRubricRating,
  MoodRelevanceRubricDefinition,
  RubricDimensionDefinition,
  RubricLevelAnchor,
  RunPlaylistEvalSuiteOptions,
  SideBySideEvalComparisonReport,
  SummarizeHumanReviewOptions,
  SyntheticRubricExample,
} from './index';

function createSampleReport(overrides: Partial<EvalRunReport> = {}): EvalRunReport {
  const okCase: EvalCaseResult = {
    caseId: 'duration-30min-focus-en',
    prompt: 'Give me 30 minutes of calm instrumental music to help me focus while studying.',
    language: 'en',
    status: 'ok',
    latencyMs: 320,
    metrics: {
      llmCalls: 1,
      retryCount: 0,
      proposedCount: 10,
      resolvedCount: 10,
      trackCount: 10,
      totalDurationSec: 1800,
      fallbackUsedCount: 1,
    },
    scores: {
      constraintCompliance: { score: 1, passed: true, details: '1/1' },
      resolutionRate: { score: 1, passed: true, details: '10/10' },
      noDuplicates: { score: 1, passed: true, details: '10/10' },
      previewCoverage: { score: 0.9, passed: true, details: '9/10' },
      llmBudget: { score: 1, passed: true, details: '1 call (optimal)' },
    },
    overallScore: 0.98,
  };

  const errorCase: EvalCaseResult = {
    caseId: 'count-8-rock-es',
    prompt: 'Quiero exactamente 8 canciones de rock para empezar el día con energía.',
    language: 'es',
    status: 'error',
    errorCode: 'LLM_RATE_LIMITED',
    errorMessage: '429 quota exceeded',
    latencyMs: 150,
    metrics: {
      llmCalls: 0,
      retryCount: 0,
      proposedCount: 0,
      resolvedCount: 0,
      trackCount: 0,
      totalDurationSec: 0,
      fallbackUsedCount: 0,
    },
    scores: {
      constraintCompliance: { score: 0, passed: false, details: 'no_playlist' },
      resolutionRate: { score: 0, passed: false, details: '0/0' },
      noDuplicates: { score: 0, passed: false, details: '0 tracks' },
      previewCoverage: { score: 0, passed: false, details: '0/0' },
      llmBudget: { score: 0, passed: false, details: '0 calls (out of budget)' },
    },
    overallScore: 0,
  };

  return {
    schemaVersion: 1,
    runId: 'run-cli-001',
    timestamp: '2026-01-10T12:00:00.000Z',
    datasetVersion: EVAL_DATASET_VERSION,
    model: 'gemini-2.5-flash',
    tag: 'prompt-v2',
    tracingEnabled: false,
    caseCount: 2,
    successCount: 1,
    errorCount: 1,
    totalLlmCalls: 1,
    averageScores: {
      constraintCompliance: 0.5,
      resolutionRate: 0.5,
      noDuplicates: 0.5,
      previewCoverage: 0.45,
      llmBudget: 0.5,
    },
    overallScore: 0.49,
    cases: [okCase, errorCase],
    ...overrides,
  };
}

describe('eval-playlists.cli', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-cli.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1: parseEvalCliArgs returns default delayMs and undefined optional fields when argv is empty', () => {
    const parsed = parseEvalCliArgs([]);

    expect(parsed).toEqual({
      delayMs: DEFAULT_EVAL_DELAY_MS,
    });
    expect(parsed.caseId).toBeUndefined();
    expect(parsed.limit).toBeUndefined();
    expect(parsed.tag).toBeUndefined();
    expect(parsed.outPath).toBeUndefined();
    expect(parsed.baselinePath).toBeUndefined();
    expect(parsed.requestTimeoutMs).toBeUndefined();
  });

  it('CA-3: parseEvalCliArgs supports --timeout-ms and --no-timeout and rejects conflicts or invalid values', () => {
    expect(parseEvalCliArgs(['--timeout-ms', '15000']).requestTimeoutMs).toBe(15_000);
    expect(parseEvalCliArgs(['--no-timeout']).requestTimeoutMs).toBeNull();

    expect(() => parseEvalCliArgs(['--timeout-ms', '5000', '--no-timeout'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms'])).toThrow(/--timeout-ms/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '   '])).toThrow(/--timeout-ms/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '0'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '999'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '-5'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '12.5'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', 'fast'])).toThrow(/timeout/i);
    expect(() => parseEvalCliArgs(['--timeout-ms', '2147483648'])).toThrow(/timeout/i);
  });

  it('CA-1 & CA-2: parseEvalCliArgs parses all supported flags together including zero delay', () => {
    const parsed = parseEvalCliArgs([
      '--case',
      'count-8-rock-es',
      '--limit',
      '3',
      '--delay-ms',
      '0',
      '--tag',
      'candidate-v2',
      '--out',
      '.evals/custom-out.json',
      '--baseline',
      '.evals/baseline.json',
    ]);

    expect(parsed).toEqual({
      caseId: 'count-8-rock-es',
      limit: 3,
      delayMs: 0,
      tag: 'candidate-v2',
      outPath: '.evals/custom-out.json',
      baselinePath: '.evals/baseline.json',
    });
  });

  it('CA-1: parseEvalCliArgs rejects unknown flags and unexpected positional arguments', () => {
    expect(() => parseEvalCliArgs(['--unknown'])).toThrow(/unknown/i);
    expect(() => parseEvalCliArgs(['--foo', 'bar'])).toThrow(/foo/i);
    expect(() => parseEvalCliArgs(['positional-arg'])).toThrow(/positional-arg/i);
  });

  it('CA-1: parseEvalCliArgs rejects missing or blank flag values', () => {
    expect(() => parseEvalCliArgs(['--case'])).toThrow(/--case/i);
    expect(() => parseEvalCliArgs(['--case', '   '])).toThrow(/--case/i);
    expect(() => parseEvalCliArgs(['--limit'])).toThrow(/--limit/i);
    expect(() => parseEvalCliArgs(['--delay-ms'])).toThrow(/--delay-ms/i);
    expect(() => parseEvalCliArgs(['--tag'])).toThrow(/--tag/i);
    expect(() => parseEvalCliArgs(['--tag', ''])).toThrow(/--tag/i);
    expect(() => parseEvalCliArgs(['--out'])).toThrow(/--out/i);
    expect(() => parseEvalCliArgs(['--out', '   '])).toThrow(/--out/i);
    expect(() => parseEvalCliArgs(['--baseline'])).toThrow(/--baseline/i);
    expect(() => parseEvalCliArgs(['--baseline', ''])).toThrow(/--baseline/i);
  });

  it('CA-1: parseEvalCliArgs rejects invalid numeric values for --limit and --delay-ms', () => {
    expect(() => parseEvalCliArgs(['--limit', '0'])).toThrow(/limit/i);
    expect(() => parseEvalCliArgs(['--limit', '-2'])).toThrow(/limit/i);
    expect(() => parseEvalCliArgs(['--limit', '1.5'])).toThrow(/limit/i);
    expect(() => parseEvalCliArgs(['--limit', 'abc'])).toThrow(/limit/i);

    expect(() => parseEvalCliArgs(['--delay-ms', '-1'])).toThrow(/delay/i);
    expect(() => parseEvalCliArgs(['--delay-ms', '12.5'])).toThrow(/delay/i);
    expect(() => parseEvalCliArgs(['--delay-ms', 'fast'])).toThrow(/delay/i);
  });

  it('CA-1: formatEvalSummary includes metadata, all 5 evaluator scores, LLM calls, and per-case errors', () => {
    const report = createSampleReport();
    const summary = formatEvalSummary(report);

    expect(summary).toContain('run-cli-001');
    expect(summary).toContain('gemini-2.5-flash');
    expect(summary).toContain('prompt-v2');
    expect(summary).toContain(EVAL_DATASET_VERSION);
    expect(summary).toContain('1');
    expect(summary).toContain('0.4900');

    for (const evaluatorName of EVALUATOR_NAMES) {
      expect(summary).toContain(evaluatorName);
    }
    expect(summary).toContain('0.5000');
    expect(summary).toContain('0.4500');

    expect(summary).toContain('duration-30min-focus-en');
    expect(summary).toContain('count-8-rock-es');
    expect(summary).toContain('LLM_RATE_LIMITED');
    expect(summary).toContain('429 quota exceeded');
  });

  it('CA-1: formatEvalSummary handles reports without tag', () => {
    const report = createSampleReport({ tag: undefined });
    const summary = formatEvalSummary(report);

    expect(summary).toContain('gemini-2.5-flash');
    expect(summary).toContain(EVAL_DATASET_VERSION);
    expect(summary).not.toContain('undefined');
  });

  it('CA-2: formatEvalSummary indicates unknown LLM call cases when totalLlmCalls is null or unknownLlmCallCases > 0', () => {
    const withUnknownTotal = createSampleReport({
      totalLlmCalls: null,
      unknownLlmCallCases: 2,
    });
    const unknownTotalSummary = formatEvalSummary(withUnknownTotal);
    expect(unknownTotalSummary).toContain('LLM calls: unknown');
    expect(unknownTotalSummary).toContain('2 unknown');
    expect(unknownTotalSummary).not.toContain('LLM calls: null');

    const withUnknown = createSampleReport({ totalLlmCalls: 1, unknownLlmCallCases: 2 });
    expect(formatEvalSummary(withUnknown)).toContain('LLM calls: 1 (+2 unknown)');

    const withZeroUnknown = createSampleReport({ totalLlmCalls: 2, unknownLlmCallCases: 0 });
    const zeroSummary = formatEvalSummary(withZeroUnknown);
    expect(zeroSummary).toContain('LLM calls: 2');
    expect(zeroSummary).not.toContain('unknown');

    const legacySummary = formatEvalSummary(createSampleReport({ totalLlmCalls: 1 }));
    expect(legacySummary).toContain('LLM calls: 1');
    expect(legacySummary).not.toContain('unknown');
  });

  it('CA-3: formatEvalSummary displays enforced and unlimited deadline configuration without undefined', () => {
    const enforcedSummary = formatEvalSummary(
      createSampleReport({ deadlineMode: 'enforced', requestTimeoutMs: 25_000 }),
    );
    expect(enforcedSummary).toMatch(/deadline|timeout/i);
    expect(enforcedSummary).toContain('25000ms');
    expect(enforcedSummary).not.toContain('undefined');

    const unlimitedSummary = formatEvalSummary(
      createSampleReport({ deadlineMode: 'unlimited', requestTimeoutMs: null }),
    );
    expect(unlimitedSummary).toMatch(/deadline|timeout/i);
    expect(unlimitedSummary).toMatch(/unlimited/i);
    expect(unlimitedSummary).not.toContain('undefined');

    const legacySummary = formatEvalSummary(createSampleReport());
    expect(legacySummary).not.toContain('undefined');
  });

  it('CA-1: resolveEvalExitCode returns 1 when all executed cases failed', () => {
    const report = createSampleReport({ caseCount: 2, successCount: 0, errorCount: 2 });

    expect(resolveEvalExitCode(report)).toBe(1);
  });

  it('CA-1: resolveEvalExitCode returns 0 when all cases succeed, on partial success, or when empty', () => {
    expect(
      resolveEvalExitCode(createSampleReport({ caseCount: 2, successCount: 2, errorCount: 0 })),
    ).toBe(0);
    expect(
      resolveEvalExitCode(createSampleReport({ caseCount: 2, successCount: 1, errorCount: 1 })),
    ).toBe(0);
    expect(
      resolveEvalExitCode(
        createSampleReport({ caseCount: 0, successCount: 0, errorCount: 0, cases: [] }),
      ),
    ).toBe(0);
  });
});

describe('eval-compare.cli', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-cli.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-2: parseCompareCliArgs parses two valid file paths into baselinePath and candidatePath', () => {
    const parsed = parseCompareCliArgs(['.evals/baseline.json', '.evals/candidate.json']);

    expect(parsed).toEqual({
      baselinePath: '.evals/baseline.json',
      candidatePath: '.evals/candidate.json',
    });
  });

  it('CA-2: parseCompareCliArgs rejects missing, extra, or blank file paths', () => {
    expect(() => parseCompareCliArgs([])).toThrow(/baseline|candidate|usage|arguments/i);
    expect(() => parseCompareCliArgs(['.evals/baseline.json'])).toThrow(
      /baseline|candidate|usage|arguments/i,
    );
    expect(() => parseCompareCliArgs(['a.json', 'b.json', 'c.json'])).toThrow(
      /baseline|candidate|usage|arguments/i,
    );
    expect(() => parseCompareCliArgs(['   ', 'b.json'])).toThrow(/baseline|candidate|path|empty/i);
    expect(() => parseCompareCliArgs(['a.json', ''])).toThrow(/baseline|candidate|path|empty/i);
  });

  it('CA-6: parseCompareCliArgs supports --include-incompatible before or after paths and rejects invalid usage', () => {
    expect(
      parseCompareCliArgs([
        '--include-incompatible',
        '.evals/baseline.json',
        '.evals/candidate.json',
      ]),
    ).toEqual({
      baselinePath: '.evals/baseline.json',
      candidatePath: '.evals/candidate.json',
      includeIncompatible: true,
    });

    expect(
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--include-incompatible',
      ]),
    ).toEqual({
      baselinePath: '.evals/baseline.json',
      candidatePath: '.evals/candidate.json',
      includeIncompatible: true,
    });

    expect(() => parseCompareCliArgs(['--include-incompatible'])).toThrow(
      /baseline|candidate|usage|arguments/i,
    );
    expect(() => parseCompareCliArgs(['--include-incompatible', '.evals/baseline.json'])).toThrow(
      /baseline|candidate|usage|arguments/i,
    );
    expect(() =>
      parseCompareCliArgs(['--include-incompatible', 'a.json', 'b.json', 'c.json']),
    ).toThrow(/baseline|candidate|usage|arguments/i);
    expect(() => parseCompareCliArgs(['--unknown', 'a.json', 'b.json'])).toThrow(
      /unknown|usage|arguments/i,
    );
  });

  it('CA-5: parseCompareCliArgs parses paired --baseline-human and --candidate-human in any order with or without --include-incompatible', () => {
    expect(
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        '.evals/baseline-human.json',
        '--candidate-human',
        '.evals/candidate-human.json',
      ]),
    ).toEqual({
      baselinePath: '.evals/baseline.json',
      candidatePath: '.evals/candidate.json',
      baselineHumanPath: '.evals/baseline-human.json',
      candidateHumanPath: '.evals/candidate-human.json',
    });

    expect(
      parseCompareCliArgs([
        '--candidate-human',
        '.evals/candidate-human.json',
        '--include-incompatible',
        '.evals/baseline.json',
        '--baseline-human',
        '.evals/baseline-human.json',
        '.evals/candidate.json',
      ]),
    ).toEqual({
      baselinePath: '.evals/baseline.json',
      candidatePath: '.evals/candidate.json',
      includeIncompatible: true,
      baselineHumanPath: '.evals/baseline-human.json',
      candidateHumanPath: '.evals/candidate-human.json',
    });
  });

  it('CA-5: parseCompareCliArgs rejects unpaired, duplicate, missing, or blank human flags', () => {
    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        '.evals/baseline-human.json',
      ]),
    ).toThrow(/baseline-human|candidate-human|usage/i);

    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--candidate-human',
        '.evals/candidate-human.json',
      ]),
    ).toThrow(/baseline-human|candidate-human|usage/i);

    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        '--candidate-human',
        '.evals/candidate-human.json',
      ]),
    ).toThrow(/baseline-human|usage/i);

    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        '   ',
        '--candidate-human',
        '.evals/candidate-human.json',
      ]),
    ).toThrow(/baseline-human|usage|empty/i);

    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        '.evals/baseline-human.json',
        '--candidate-human',
      ]),
    ).toThrow(/candidate-human|usage/i);

    expect(() =>
      parseCompareCliArgs([
        '.evals/baseline.json',
        '.evals/candidate.json',
        '--baseline-human',
        'h1.json',
        '--baseline-human',
        'h2.json',
        '--candidate-human',
        'c1.json',
      ]),
    ).toThrow(/baseline-human|duplicate|usage/i);
  });

  it('CA-2 & CA-5: readHumanReviewReport parses a valid human review JSON file and throws descriptive errors for invalid or missing files', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'feltlist-human-cli-'));
    try {
      const validPath = join(tempDir, 'valid-human.json');
      const invalidPath = join(tempDir, 'invalid-human.json');
      const validPayload = {
        schemaVersion: 1,
        reviewId: 'cli-review-1',
        rubricVersion: MOOD_RELEVANCE_RUBRIC_VERSION,
        datasetVersion: EVAL_DATASET_VERSION,
        evalRunId: 'run-cli-001',
        reviewedAt: '2026-12-29T18:00:00.000Z',
        reviews: [
          {
            caseId: 'duration-30min-focus-en',
            reviewerId: 'reviewer-1',
            scores: { moodFit: 5, activityFit: 4, coherence: 5 },
            rationale: 'Matches focused study mood.',
          },
        ],
      };

      writeFileSync(validPath, JSON.stringify(validPayload), 'utf8');
      writeFileSync(invalidPath, JSON.stringify({ schemaVersion: 99 }), 'utf8');

      expect(readHumanReviewReport(validPath)).toEqual(validPayload);
      expect(() => readHumanReviewReport(invalidPath)).toThrow(/invalid-human\.json/i);
      expect(() => readHumanReviewReport(join(tempDir, 'missing.json'))).toThrow(/missing\.json/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('evals barrel (src/evals/index.ts)', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-cli.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1 & CA-3: re-exports library modules and excludes CLI entrypoints', () => {
    expect(evalsBarrel.EVALUATOR_NAMES).toBe(EVALUATOR_NAMES);
    expect(evalsBarrel.EVAL_DATASET_VERSION).toBe(EVAL_DATASET_VERSION);
    expect(evalsBarrel.PLAYLIST_EVAL_DATASET).toHaveLength(6);
    expect(typeof evalsBarrel.selectEvalCases).toBe('function');

    expect(typeof evalsBarrel.evaluateConstraintCompliance).toBe('function');
    expect(typeof evalsBarrel.evaluateResolutionRate).toBe('function');
    expect(typeof evalsBarrel.evaluateNoDuplicates).toBe('function');
    expect(typeof evalsBarrel.evaluatePreviewCoverage).toBe('function');
    expect(typeof evalsBarrel.evaluateLlmBudget).toBe('function');
    expect(typeof evalsBarrel.evaluatePlaylistCase).toBe('function');
    expect(typeof evalsBarrel.aggregateEvalScores).toBe('function');

    expect(evalsBarrel.DEFAULT_EVAL_DELAY_MS).toBe(DEFAULT_EVAL_DELAY_MS);
    expect(typeof evalsBarrel.createLangSmithTracer).toBe('function');
    expect(typeof evalsBarrel.runPlaylistEvalSuite).toBe('function');

    expect(evalsBarrel.evalReportSchema).toBeDefined();
    expect(typeof evalsBarrel.parseEvalReport).toBe('function');
    expect(typeof evalsBarrel.compareEvalReports).toBe('function');
    expect(typeof evalsBarrel.formatComparisonReport).toBe('function');

    expect(evalsBarrel.HUMAN_RUBRIC_DIMENSIONS).toBe(HUMAN_RUBRIC_DIMENSIONS);
    expect(evalsBarrel.MOOD_RELEVANCE_RUBRIC_VERSION).toBe(MOOD_RELEVANCE_RUBRIC_VERSION);
    expect(evalsBarrel.DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD).toBe(
      DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD,
    );
    expect(evalsBarrel.MOOD_RELEVANCE_RUBRIC).toBeDefined();
    expect(evalsBarrel.MOOD_RELEVANCE_SYNTHETIC_EXAMPLES).toBeDefined();
    expect(evalsBarrel.humanReviewReportSchema).toBeDefined();
    expect(typeof evalsBarrel.parseHumanReviewReport).toBe('function');
    expect(typeof evalsBarrel.summarizeHumanReviewReport).toBe('function');
    expect(typeof evalsBarrel.compareHumanReviewReports).toBe('function');
    expect(typeof evalsBarrel.compareTechnicalAndHumanReports).toBe('function');
    expect(typeof evalsBarrel.formatHumanReviewComparisonReport).toBe('function');
    expect(typeof evalsBarrel.formatSideBySideComparisonReport).toBe('function');

    expect('parseEvalCliArgs' in evalsBarrel).toBe(false);
    expect('formatEvalSummary' in evalsBarrel).toBe(false);
    expect('parseCompareCliArgs' in evalsBarrel).toBe(false);
    expect('readEvalReport' in evalsBarrel).toBe(false);
    expect('readHumanReviewReport' in evalsBarrel).toBe(false);
    expect('runCli' in evalsBarrel).toBe(false);
  });

  it('CA-1 & CA-2: re-exports library TypeScript types', () => {
    expectTypeOf<evalsBarrel.EvaluatorName>().toEqualTypeOf<EvaluatorName>();
    expectTypeOf<evalsBarrel.EvalLanguage>().toEqualTypeOf<EvalLanguage>();
    expectTypeOf<evalsBarrel.PlaylistEvalExpected>().toEqualTypeOf<PlaylistEvalExpected>();
    expectTypeOf<evalsBarrel.PlaylistEvalCase>().toEqualTypeOf<PlaylistEvalCase>();
    expectTypeOf<evalsBarrel.EvaluatorScore>().toEqualTypeOf<EvaluatorScore>();
    expectTypeOf<evalsBarrel.CaseEvaluatorScores>().toEqualTypeOf<CaseEvaluatorScores>();
    expectTypeOf<evalsBarrel.EvalCaseResult>().toEqualTypeOf<EvalCaseResult>();
    expectTypeOf<evalsBarrel.EvaluatorSummaryScores>().toEqualTypeOf<EvaluatorSummaryScores>();
    expectTypeOf<evalsBarrel.EvalRunReport>().toEqualTypeOf<EvalRunReport>();
    expectTypeOf<EvalGraphExecutor>().toExtend<{ run: (...args: never[]) => unknown }>();
    expectTypeOf<EvalTracingConfig>().toEqualTypeOf<{ enabled: boolean; projectName: string }>();
    expectTypeOf<EvalTracerFactoryInput>().toExtend<{ projectName: string; tags: string[] }>();
    expectTypeOf<EvalTracerFactory>().toBeFunction();
    expectTypeOf<RunPlaylistEvalSuiteOptions>().toExtend<{ model: string }>();
    expectTypeOf<EvaluatorDelta>().toEqualTypeOf<{
      baseline: number;
      candidate: number;
      delta: number;
    }>();
    expectTypeOf<CaseComparison>().toExtend<{ caseId: string }>();
    expectTypeOf<EvalComparisonReport>().toExtend<{
      onlyInBaseline: string[];
      onlyInCandidate: string[];
    }>();
    expectTypeOf<HumanRubricDimension>().toEqualTypeOf<'moodFit' | 'activityFit' | 'coherence'>();
    expectTypeOf<HumanRubricRating>().toEqualTypeOf<1 | 2 | 3 | 4 | 5>();
    expectTypeOf<HumanDimensionScores>().toEqualTypeOf<
      Record<HumanRubricDimension, HumanRubricRating>
    >();
    expectTypeOf<HumanDimensionAverages>().toEqualTypeOf<Record<HumanRubricDimension, number>>();
    expectTypeOf<RubricLevelAnchor>().toExtend<{ score: HumanRubricRating; label: string }>();
    expectTypeOf<RubricDimensionDefinition>().toExtend<{ id: HumanRubricDimension }>();
    expectTypeOf<MoodRelevanceRubricDefinition>().toExtend<{ version: string }>();
    expectTypeOf<SyntheticRubricExample>().toExtend<{ caseId: string }>();
    expectTypeOf<HumanCaseReview>().toExtend<{ reviewerId: string }>();
    expectTypeOf<HumanReviewReport>().toExtend<{ schemaVersion: 1 }>();
    expectTypeOf<HumanDimensionDisagreement>().toExtend<{ spread: number }>();
    expectTypeOf<HumanCaseSummary>().toExtend<{ overallHumanScore: number }>();
    expectTypeOf<HumanReviewSummary>().toExtend<{ disagreementCount: number }>();
    expectTypeOf<HumanComparisonWarningCode>().toBeString();
    expectTypeOf<HumanComparisonWarning>().toExtend<{ code: HumanComparisonWarningCode }>();
    expectTypeOf<HumanCaseComparison>().toExtend<{ caseId: string }>();
    expectTypeOf<HumanReviewComparisonReport>().toExtend<{ overallHuman: EvaluatorDelta }>();
    expectTypeOf<SideBySideEvalComparisonReport>().toExtend<{
      structuralTieRelevanceDiffCaseIds: string[];
    }>();
    expectTypeOf<SummarizeHumanReviewOptions>().toEqualTypeOf<{
      disagreementThreshold?: number;
    }>();
    expectTypeOf<CompareHumanReviewsOptions>().toEqualTypeOf<{
      includeIncompatible?: boolean;
      disagreementThreshold?: number;
    }>();
  });
});
