import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { DEEZER_ATTRIBUTION, type ResolvedCatalogTrack } from '@/catalog';
import type { LlmProvider } from '@/agent/llm.types';
import type { CatalogResolver } from '@/agent/nodes/resolve-catalog.node';
import { PlaylistGraphRunner } from '@/agent/playlist.graph';
import type { PlanAndProposeOutput } from '@/agent/schemas';
import { EVAL_DATASET_VERSION, PLAYLIST_EVAL_DATASET, computeEvalCaseFingerprint } from './dataset';
import {
  EVALUATOR_NAMES,
  type EvalCaseResult,
  type EvalRunReport,
  type EvaluatorName,
} from './eval.types';
import { createTrackingLlmProvider, runPlaylistEvalSuite } from './eval-runner';
import {
  MOOD_RELEVANCE_RUBRIC_VERSION,
  parseHumanReviewReport,
  summarizeHumanReviewReport,
} from './mood-rubric';
import {
  compareHumanReviewReports,
  compareTechnicalAndHumanReports,
  formatHumanReviewComparisonReport,
  formatSideBySideComparisonReport,
  type CompareHumanReviewsOptions,
} from './mood-rubric-compare';
import {
  HUMAN_RUBRIC_DIMENSIONS,
  type HumanCaseReview,
  type HumanReviewComparisonReport,
  type HumanReviewReport,
  type SideBySideEvalComparisonReport,
} from './mood-rubric.types';

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);

function createCatalogTrack(
  index: number,
  artistPrefix: string,
  titlePrefix: string,
  reason: string,
): ResolvedCatalogTrack {
  const padded = String(index).padStart(4, '0');
  const slug = artistPrefix.toLowerCase().replaceAll(/\s+/g, '-');
  return {
    isrc: `ZZ${slug.slice(0, 2).toUpperCase()}26${padded.padStart(6, '0')}`,
    deezerTrackId: `${slug}-${200000 + index}`,
    title: `${titlePrefix} ${index}`,
    artist: `${artistPrefix} ${index}`,
    album: `${titlePrefix} Album ${index}`,
    durationSec: 180,
    explicit: false,
    popularityRank: 500_000 - index * 1000,
    coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/${slug}-${padded}/500x500.jpg`,
    previewUrl: `https://cdns-preview-d.dzcdn.net/stream/c-${slug}-${padded}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${200000 + index}`,
    reason,
  };
}

function createTenTrackCatalogFixture(
  playlistTitle: string,
  moodSummary: string,
  artistPrefix: string,
  titlePrefix: string,
  reason: string,
) {
  const tracks = Array.from({ length: 10 }, (_, idx) =>
    createCatalogTrack(idx + 1, artistPrefix, titlePrefix, reason),
  );
  const planOutput: PlanAndProposeOutput = {
    title: playlistTitle,
    moodSummary,
    constraints: {
      targetDurationSec: 1800,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus', 'calm'],
    },
    proposedTracks: tracks.map((track) => ({
      artist: track.artist,
      title: track.title,
      reason,
    })),
  };

  const generateStructured = vi.fn<() => Promise<unknown>>(() => Promise.resolve(planOutput));
  const llmProvider: LlmProvider = {
    generateStructured: <T>() => generateStructured() as Promise<T>,
  };
  const tracked = createTrackingLlmProvider(llmProvider);

  const catalogDouble: CatalogResolver = {
    resolveBatch: (proposals) =>
      Promise.resolve({
        tracks,
        unresolved: [],
        stats: {
          proposedCount: proposals.length,
          resolvedCount: tracks.length,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        },
        attribution: { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
      }),
  };

  const runner = new PlaylistGraphRunner(tracked.provider, catalogDouble);
  return { runner, tracked, generateStructured };
}

function createTechnicalCaseResult(
  caseId: string,
  scoreMap: Record<EvaluatorName, number>,
  overrides: Partial<EvalCaseResult> = {},
): EvalCaseResult {
  const status = overrides.status ?? 'ok';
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
    ...overrides,
  };
}

function uniformScores(value: number): Record<EvaluatorName, number> {
  return {
    constraintCompliance: value,
    resolutionRate: value,
    noDuplicates: value,
    previewCoverage: value,
    llmBudget: value,
  };
}

function createTechnicalReport(
  cases: EvalCaseResult[],
  overrides: Partial<EvalRunReport> = {},
): EvalRunReport {
  const meanOf = (values: number[]) =>
    values.length === 0
      ? 0
      : Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 10_000) / 10_000;

  return {
    schemaVersion: 1,
    runId: 'eval-run-base',
    timestamp: '2026-12-29T10:00:00.000Z',
    datasetVersion: EVAL_DATASET_VERSION,
    model: 'gemini-2.5-flash',
    tag: 'baseline',
    tracingEnabled: false,
    caseCount: cases.length,
    successCount: cases.filter((c) => c.status === 'ok').length,
    errorCount: cases.filter((c) => c.status === 'error').length,
    totalLlmCalls: cases.reduce((sum, c) => sum + (c.metrics.llmCalls ?? 0), 0),
    averageScores: {
      constraintCompliance: meanOf(cases.map((c) => c.scores.constraintCompliance.score)),
      resolutionRate: meanOf(cases.map((c) => c.scores.resolutionRate.score)),
      noDuplicates: meanOf(cases.map((c) => c.scores.noDuplicates.score)),
      previewCoverage: meanOf(cases.map((c) => c.scores.previewCoverage.score)),
      llmBudget: meanOf(cases.map((c) => c.scores.llmBudget.score)),
    },
    overallScore: meanOf(cases.map((c) => c.overallScore)),
    cases,
    ...overrides,
  };
}

function createHumanReport(
  reviews: HumanCaseReview[],
  overrides: Partial<HumanReviewReport> = {},
): HumanReviewReport {
  return {
    schemaVersion: 1,
    reviewId: 'human-review-base',
    rubricVersion: MOOD_RELEVANCE_RUBRIC_VERSION,
    datasetVersion: EVAL_DATASET_VERSION,
    evalRunId: 'eval-run-base',
    reviewedAt: '2026-12-29T12:00:00.000Z',
    tag: 'baseline-human',
    reviews,
    ...overrides,
  };
}

describe('compareTechnicalAndHumanReports (structural tie vs mood relevance)', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric-compare.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-2 & CA-3: distinguishes two playlists with identical 1.0000 structural metrics and different mood relevance with zero extra LLM calls', async () => {
    const focusCase = PLAYLIST_EVAL_DATASET.find((c) => c.id === 'duration-30min-focus-en');
    expect(focusCase).toBeDefined();
    const expectedFingerprint = computeEvalCaseFingerprint(focusCase!);

    const baselineFixture = createTenTrackCatalogFixture(
      'Quiet Desk Instrumentals',
      'Calm instrumental pieces for deep studying.',
      'Ambient Composer',
      'Still Study',
      'Calm vocal-free instrumental.',
    );
    const candidateFixture = createTenTrackCatalogFixture(
      'High-Voltage Arena Anthems',
      'Aggressive rock and club drops.',
      'Arena Metal',
      'Loud Anthem',
      'Meets duration and resolution constraints.',
    );

    const baselineTechnical = await runPlaylistEvalSuite(baselineFixture.runner, {
      cases: [focusCase!],
      model: 'gemini-2.5-flash',
      tag: 'calm-focus',
      runId: 'run-focus-high',
      delayMs: 0,
      sleep: () => Promise.resolve(),
      llmCallTracker: baselineFixture.tracked,
    });
    const candidateTechnical = await runPlaylistEvalSuite(candidateFixture.runner, {
      cases: [focusCase!],
      model: 'gemini-2.5-flash',
      tag: 'off-mood-metal',
      runId: 'run-focus-low',
      delayMs: 0,
      sleep: () => Promise.resolve(),
      llmCallTracker: candidateFixture.tracked,
    });

    expect(baselineTechnical.overallScore).toBe(1);
    expect(candidateTechnical.overallScore).toBe(1);
    expect(baselineTechnical.totalLlmCalls).toBe(1);
    expect(candidateTechnical.totalLlmCalls).toBe(1);
    expect(baselineTechnical.cases[0]?.caseFingerprint).toBe(expectedFingerprint);
    expect(candidateTechnical.cases[0]?.caseFingerprint).toBe(expectedFingerprint);
    for (const evaluatorName of EVALUATOR_NAMES) {
      expect(baselineTechnical.averageScores[evaluatorName]).toBe(1);
      expect(candidateTechnical.averageScores[evaluatorName]).toBe(1);
    }

    const baselineCallsBeforeReview = baselineFixture.generateStructured.mock.calls.length;
    const candidateCallsBeforeReview = candidateFixture.generateStructured.mock.calls.length;
    expect(baselineCallsBeforeReview).toBe(1);
    expect(candidateCallsBeforeReview).toBe(1);

    const baselineHuman = parseHumanReviewReport(
      createHumanReport(
        [
          {
            caseId: 'duration-30min-focus-en',
            caseFingerprint: expectedFingerprint,
            reviewerId: 'reviewer-1',
            scores: { moodFit: 5, activityFit: 5, coherence: 5 },
            rationale: 'Calm, vocal-free instrumental flow matches studying.',
          },
        ],
        {
          reviewId: 'human-focus-high',
          evalRunId: baselineTechnical.runId,
          tag: 'calm-focus',
        },
      ),
    );
    const candidateHuman = parseHumanReviewReport(
      createHumanReport(
        [
          {
            caseId: 'duration-30min-focus-en',
            caseFingerprint: expectedFingerprint,
            reviewerId: 'reviewer-1',
            scores: { moodFit: 1, activityFit: 1, coherence: 2 },
            rationale: 'Aggressive tracks satisfy structure but contradict calm focus.',
          },
        ],
        {
          reviewId: 'human-focus-low',
          evalRunId: candidateTechnical.runId,
          reviewedAt: '2026-12-29T13:00:00.000Z',
          tag: 'off-mood-metal',
        },
      ),
    );

    // Summarize and compare strictly without invoking any LLM provider.
    summarizeHumanReviewReport(baselineHuman);
    summarizeHumanReviewReport(candidateHuman);
    const sideBySide = compareTechnicalAndHumanReports(
      { technical: baselineTechnical, human: baselineHuman },
      { technical: candidateTechnical, human: candidateHuman },
    );

    expect(baselineFixture.generateStructured).toHaveBeenCalledTimes(baselineCallsBeforeReview);
    expect(candidateFixture.generateStructured).toHaveBeenCalledTimes(candidateCallsBeforeReview);

    // Technical section remains untouched at 1.0000 -> 1.0000 (delta 0).
    expect(sideBySide.technical.overall).toEqual({ baseline: 1, candidate: 1, delta: 0 });
    for (const evaluatorName of EVALUATOR_NAMES) {
      expect(sideBySide.technical.evaluators[evaluatorName]).toEqual({
        baseline: 1,
        candidate: 1,
        delta: 0,
      });
    }

    // Human section reports 1..5 deltas separately.
    expect(sideBySide.human.dimensions).toEqual({
      moodFit: { baseline: 5, candidate: 1, delta: -4 },
      activityFit: { baseline: 5, candidate: 1, delta: -4 },
      coherence: { baseline: 5, candidate: 2, delta: -3 },
    });
    expect(sideBySide.human.overallHuman).toEqual({
      baseline: 5,
      candidate: 1.3333,
      delta: -3.6667,
    });
    expect(sideBySide.linkageWarnings).toEqual([]);
    expect(sideBySide.structuralTieRelevanceDiffCaseIds).toEqual(['duration-30min-focus-en']);

    const formatted = formatSideBySideComparisonReport(sideBySide);
    expect(formatted).toContain('=== Technical Evaluation (0..1) ===');
    expect(formatted).toContain('=== Human Mood Relevance (1..5) ===');
    expect(formatted).toMatch(/1\.0000 -> 1\.0000 \(\+?0\.0000\)/);
    expect(formatted).toContain('5.0000 -> 1.3333 (-3.6667)');
    expect(formatted).toContain('moodFit');
    expect(formatted).toContain('activityFit');
    expect(formatted).toContain('coherence');
    expect(formatted).toContain('Structural-tie / relevance-divergence cases');
    expect(formatted).toContain('duration-30min-focus-en');
  });

  it('CA-3 & CA-5: emits linkage warnings and only flags true structural ties with human divergence', () => {
    const baseTech = createTechnicalReport(
      [
        createTechnicalCaseResult('true-tie', uniformScores(1), { caseFingerprint: FP_A }),
        createTechnicalCaseResult(
          'offset-evaluators',
          {
            constraintCompliance: 1,
            resolutionRate: 0.8,
            noDuplicates: 1,
            previewCoverage: 1,
            llmBudget: 1,
          },
          { caseFingerprint: FP_B },
        ),
        createTechnicalCaseResult('same-human', uniformScores(1), { caseFingerprint: FP_C }),
      ],
      { runId: 'tech-base-1', datasetVersion: '1.0.0' },
    );
    const candTech = createTechnicalReport(
      [
        createTechnicalCaseResult('true-tie', uniformScores(1), { caseFingerprint: FP_A }),
        createTechnicalCaseResult(
          'offset-evaluators',
          {
            constraintCompliance: 1,
            resolutionRate: 1,
            noDuplicates: 1,
            previewCoverage: 0.8,
            llmBudget: 1,
          },
          { caseFingerprint: FP_B },
        ),
        createTechnicalCaseResult('same-human', uniformScores(1), { caseFingerprint: FP_C }),
      ],
      { runId: 'tech-cand-1', datasetVersion: '1.0.0' },
    );

    const baseHuman = createHumanReport(
      [
        {
          caseId: 'true-tie',
          caseFingerprint: FP_A,
          reviewerId: 'r1',
          scores: { moodFit: 2, activityFit: 2, coherence: 2 },
          rationale: 'Low fit.',
        },
        {
          caseId: 'offset-evaluators',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 2, activityFit: 2, coherence: 2 },
          rationale: 'Low fit.',
        },
        {
          caseId: 'same-human',
          caseFingerprint: FP_C,
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'Consistent fit.',
        },
      ],
      {
        reviewId: 'human-base-mismatched',
        evalRunId: 'wrong-base-run-id',
        datasetVersion: '0.9.0',
      },
    );
    const candHuman = createHumanReport(
      [
        {
          caseId: 'true-tie',
          caseFingerprint: FP_A,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'High fit.',
        },
        {
          caseId: 'offset-evaluators',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'High fit.',
        },
        {
          caseId: 'same-human',
          caseFingerprint: FP_C,
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'Consistent fit.',
        },
      ],
      {
        reviewId: 'human-cand-mismatched',
        evalRunId: 'wrong-cand-run-id',
        datasetVersion: '0.9.0',
      },
    );

    const sideBySide = compareTechnicalAndHumanReports(
      { technical: baseTech, human: baseHuman },
      { technical: candTech, human: candHuman },
    );

    // offset-evaluators has overall delta 0 but individual evaluator deltas non-zero.
    // same-human has human delta 0. Only true-tie qualifies.
    expect(sideBySide.structuralTieRelevanceDiffCaseIds).toEqual(['true-tie']);

    const linkageCodes = sideBySide.linkageWarnings.map((w) => w.code);
    expect(linkageCodes).toContain('eval_run_id_mismatch');
    expect(linkageCodes).toContain('human_dataset_version_mismatch');

    const formatted = formatSideBySideComparisonReport(sideBySide);
    expect(formatted).toContain('Linkage warnings');
    expect(formatted).toContain('eval_run_id_mismatch');
    expect(formatted).toContain('human_dataset_version_mismatch');
    expect(formatted).toContain('true-tie');
  });

  it('CA-5: excludes cases not includedInAverage from structuralTieRelevanceDiffCaseIds', () => {
    const baseTech = createTechnicalReport([
      createTechnicalCaseResult('changed-fp', uniformScores(1), { caseFingerprint: FP_A }),
    ]);
    const candTech = createTechnicalReport([
      createTechnicalCaseResult('changed-fp', uniformScores(1), { caseFingerprint: FP_B }),
    ]);
    const baseHuman = createHumanReport([
      {
        caseId: 'changed-fp',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 1, activityFit: 1, coherence: 1 },
        rationale: 'Low.',
      },
    ]);
    const candHuman = createHumanReport([
      {
        caseId: 'changed-fp',
        caseFingerprint: FP_B,
        reviewerId: 'r1',
        scores: { moodFit: 5, activityFit: 5, coherence: 5 },
        rationale: 'High.',
      },
    ]);

    const excluded = compareTechnicalAndHumanReports(
      { technical: baseTech, human: baseHuman },
      { technical: candTech, human: candHuman },
    );
    expect(excluded.structuralTieRelevanceDiffCaseIds).toEqual([]);
    expect(formatSideBySideComparisonReport(excluded)).not.toContain(
      'Structural-tie / relevance-divergence cases',
    );

    const included = compareTechnicalAndHumanReports(
      { technical: baseTech, human: baseHuman },
      { technical: candTech, human: candHuman },
      { includeIncompatible: true },
    );
    expect(included.structuralTieRelevanceDiffCaseIds).toEqual(['changed-fp']);
  });
});

describe('compareHumanReviewReports compatibility, warnings, and formatting', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric-compare.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-5: excludes modified cases by default, warns, and includes them only with includeIncompatible', () => {
    const baseline = createHumanReport([
      {
        caseId: 'changed-case',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 2, activityFit: 2, coherence: 2 },
        rationale: 'Base changed.',
      },
      {
        caseId: 'stable-case',
        caseFingerprint: FP_C,
        reviewerId: 'r1',
        scores: { moodFit: 3, activityFit: 3, coherence: 3 },
        rationale: 'Base stable.',
      },
      {
        caseId: 'only-base',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 4, activityFit: 4, coherence: 4 },
        rationale: 'Only in baseline.',
      },
    ]);
    const candidate = createHumanReport(
      [
        {
          caseId: 'changed-case',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'Cand changed.',
        },
        {
          caseId: 'stable-case',
          caseFingerprint: FP_C,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Cand stable.',
        },
        {
          caseId: 'only-cand',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 1, activityFit: 1, coherence: 1 },
          rationale: 'Only in candidate.',
        },
      ],
      {
        reviewId: 'human-review-cand',
        evalRunId: 'eval-run-cand',
        reviewedAt: '2026-12-29T14:00:00.000Z',
        tag: 'candidate-human',
      },
    );

    const defaultComparison = compareHumanReviewReports(baseline, candidate);
    expect(defaultComparison.datasetVersionMismatch).toBe(false);
    expect(defaultComparison.rubricVersionMismatch).toBe(false);
    expect(defaultComparison.compatibleCaseCount).toBe(1);
    expect(defaultComparison.incompatibleCaseIds).toEqual(['changed-case']);
    expect(defaultComparison.includedIncompatibleInAverage).toBe(false);
    expect(defaultComparison.onlyInBaseline).toEqual(['only-base']);
    expect(defaultComparison.onlyInCandidate).toEqual(['only-cand']);
    expect(
      defaultComparison.warnings.some(
        (w) => w.code === 'case_definition_changed' && w.caseIds?.includes('changed-case'),
      ),
    ).toBe(true);
    // Reflects only stable-case: 3 -> 5 (+2)
    expect(defaultComparison.overallHuman).toEqual({ baseline: 3, candidate: 5, delta: 2 });
    expect(defaultComparison.cases.find((c) => c.caseId === 'changed-case')).toMatchObject({
      compatibility: 'modified',
      includedInAverage: false,
      baselineFingerprint: FP_A,
      candidateFingerprint: FP_B,
    });

    const formattedDefault = formatHumanReviewComparisonReport(defaultComparison);
    expect(formattedDefault).toContain('case_definition_changed');
    expect(formattedDefault).toContain('changed-case');
    expect(formattedDefault).toContain('only-base');
    expect(formattedDefault).toContain('only-cand');
    expect(formattedDefault).toMatch(/excluded/i);

    const includedComparison = compareHumanReviewReports(baseline, candidate, {
      includeIncompatible: true,
    });
    expect(includedComparison.includedIncompatibleInAverage).toBe(true);
    // Reflects both changed-case and stable-case: (2+3)/2 = 2.5 -> (4+5)/2 = 4.5 (+2)
    expect(includedComparison.overallHuman).toEqual({ baseline: 2.5, candidate: 4.5, delta: 2 });
    expect(
      includedComparison.cases.find((c) => c.caseId === 'changed-case')?.includedInAverage,
    ).toBe(true);
    expect(formatHumanReviewComparisonReport(includedComparison)).toMatch(/included/i);
  });

  it('CA-5: emits dataset_version_mismatch and rubric_version_mismatch while keeping matching fingerprints compatible', () => {
    const baseline = createHumanReport(
      [
        {
          caseId: 'common-case',
          caseFingerprint: FP_A,
          reviewerId: 'r1',
          scores: { moodFit: 2, activityFit: 3, coherence: 4 },
          rationale: 'Baseline.',
        },
      ],
      { datasetVersion: '1.0.0', rubricVersion: '1.0.0' },
    );
    const candidate = createHumanReport(
      [
        {
          caseId: 'common-case',
          caseFingerprint: FP_A,
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 5, coherence: 4 },
          rationale: 'Candidate.',
        },
      ],
      { datasetVersion: '1.1.0', rubricVersion: '2.0.0', reviewId: 'human-v2' },
    );

    const comparison = compareHumanReviewReports(baseline, candidate);
    expect(comparison.datasetVersionMismatch).toBe(true);
    expect(comparison.rubricVersionMismatch).toBe(true);
    expect(comparison.compatibleCaseCount).toBe(1);
    expect(comparison.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(['dataset_version_mismatch', 'rubric_version_mismatch']),
    );
    expect(comparison.warnings.some((w) => w.code === 'missing_fingerprint_version_mismatch')).toBe(
      false,
    );
    expect(comparison.dimensions).toEqual({
      moodFit: { baseline: 2, candidate: 4, delta: 2 },
      activityFit: { baseline: 3, candidate: 5, delta: 2 },
      coherence: { baseline: 4, candidate: 4, delta: 0 },
    });
  });

  it('CA-5: classifies missing fingerprints as unverified on version mismatch or asymmetric presence, and compatible when both omitted on same version', () => {
    const legacyMismatchBase = createHumanReport(
      [
        {
          caseId: 'legacy-case',
          reviewerId: 'r1',
          scores: { moodFit: 2, activityFit: 2, coherence: 2 },
          rationale: 'Legacy.',
        },
      ],
      { datasetVersion: '1.0.0' },
    );
    const legacyMismatchCand = createHumanReport(
      [
        {
          caseId: 'legacy-case',
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Legacy v1.1.',
        },
      ],
      { datasetVersion: '1.1.0', reviewId: 'cand' },
    );
    const mismatchResult = compareHumanReviewReports(legacyMismatchBase, legacyMismatchCand);
    expect(mismatchResult.cases[0]).toMatchObject({
      compatibility: 'unverified',
      includedInAverage: false,
    });
    expect(
      mismatchResult.warnings.some(
        (w) =>
          w.code === 'missing_fingerprint_version_mismatch' && w.caseIds?.includes('legacy-case'),
      ),
    ).toBe(true);

    const asymmetricBase = createHumanReport([
      {
        caseId: 'asym-case',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 2, activityFit: 2, coherence: 2 },
        rationale: 'With fingerprint.',
      },
    ]);
    const asymmetricCand = createHumanReport(
      [
        {
          caseId: 'asym-case',
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'Without fingerprint.',
        },
      ],
      { reviewId: 'cand' },
    );
    const asymmetricResult = compareHumanReviewReports(asymmetricBase, asymmetricCand);
    expect(asymmetricResult.cases[0]).toMatchObject({
      compatibility: 'unverified',
      includedInAverage: false,
    });
    expect(
      asymmetricResult.warnings.some(
        (w) => w.code === 'missing_fingerprint' && w.caseIds?.includes('asym-case'),
      ),
    ).toBe(true);

    const legacySameVerBase = createHumanReport([
      {
        caseId: 'legacy-same',
        reviewerId: 'r1',
        scores: { moodFit: 3, activityFit: 3, coherence: 3 },
        rationale: 'Legacy.',
      },
    ]);
    const legacySameVerCand = createHumanReport(
      [
        {
          caseId: 'legacy-same',
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'Legacy.',
        },
      ],
      { reviewId: 'cand' },
    );
    const sameVerResult = compareHumanReviewReports(legacySameVerBase, legacySameVerCand);
    expect(sameVerResult.cases[0]).toMatchObject({
      compatibility: 'compatible',
      includedInAverage: true,
    });
    expect(sameVerResult.warnings).toEqual([]);
    expect(sameVerResult.overallHuman).toEqual({ baseline: 3, candidate: 4, delta: 1 });
  });

  it('CA-5: handles zero common cases and all-incompatible cases with warnings, zero deltas, and omitted empty aggregates', () => {
    const noCommonBase = createHumanReport([
      {
        caseId: 'only-base',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 4, activityFit: 4, coherence: 4 },
        rationale: 'Base.',
      },
    ]);
    const noCommonCand = createHumanReport(
      [
        {
          caseId: 'only-cand',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 2, activityFit: 2, coherence: 2 },
          rationale: 'Cand.',
        },
      ],
      { reviewId: 'cand' },
    );

    const noCommon = compareHumanReviewReports(noCommonBase, noCommonCand);
    expect(noCommon.cases).toHaveLength(0);
    expect(noCommon.compatibleCaseCount).toBe(0);
    expect(noCommon.overallHuman).toEqual({ baseline: 0, candidate: 0, delta: 0 });
    for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
      expect(noCommon.dimensions[dimension]).toEqual({ baseline: 0, candidate: 0, delta: 0 });
    }
    expect(noCommon.warnings.some((w) => w.code === 'no_common_cases')).toBe(true);
    const formattedNoCommon = formatHumanReviewComparisonReport(noCommon);
    expect(formattedNoCommon).toContain('no_common_cases');
    expect(formattedNoCommon).not.toContain('0.0000 -> 0.0000');

    const allIncompatBase = createHumanReport([
      {
        caseId: 'shared-mod',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 2, activityFit: 2, coherence: 2 },
        rationale: 'Base.',
      },
    ]);
    const allIncompatCand = createHumanReport(
      [
        {
          caseId: 'shared-mod',
          caseFingerprint: FP_B,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Cand.',
        },
      ],
      { reviewId: 'cand' },
    );

    const allIncompat = compareHumanReviewReports(allIncompatBase, allIncompatCand);
    expect(allIncompat.compatibleCaseCount).toBe(0);
    expect(allIncompat.overallHuman).toEqual({ baseline: 0, candidate: 0, delta: 0 });
    expect(allIncompat.warnings.some((w) => w.code === 'no_compatible_cases')).toBe(true);
    const formattedAllIncompat = formatHumanReviewComparisonReport(allIncompat);
    expect(formattedAllIncompat).toContain('no_compatible_cases');
    expect(formattedAllIncompat).not.toContain('0.0000 -> 0.0000');
  });

  it('CA-4 & CA-5: tracks reviewer counts and disagreements honoring custom disagreementThreshold', () => {
    const baseline = createHumanReport([
      {
        caseId: 'multi-rev',
        caseFingerprint: FP_A,
        reviewerId: 'r1',
        scores: { moodFit: 4, activityFit: 4, coherence: 4 },
        rationale: 'R1.',
      },
      {
        caseId: 'multi-rev',
        caseFingerprint: FP_A,
        reviewerId: 'r2',
        scores: { moodFit: 3, activityFit: 4, coherence: 4 },
        rationale: 'R2.',
      },
    ]);
    const candidate = createHumanReport(
      [
        {
          caseId: 'multi-rev',
          caseFingerprint: FP_A,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'R1.',
        },
        {
          caseId: 'multi-rev',
          caseFingerprint: FP_A,
          reviewerId: 'r2',
          scores: { moodFit: 2, activityFit: 5, coherence: 5 },
          rationale: 'R2.',
        },
      ],
      { reviewId: 'cand' },
    );

    const defaultResult = compareHumanReviewReports(baseline, candidate);
    expect(defaultResult.baseline.disagreementCount).toBe(0);
    expect(defaultResult.candidate.disagreementCount).toBe(1);
    expect(defaultResult.cases[0]).toMatchObject({
      baselineReviewCount: 2,
      candidateReviewCount: 2,
      baselineHasDisagreement: false,
      candidateHasDisagreement: true,
    });

    const strictResult = compareHumanReviewReports(baseline, candidate, {
      disagreementThreshold: 1,
    });
    expect(strictResult.baseline.disagreementCount).toBe(1);
    expect(strictResult.candidate.disagreementCount).toBe(1);
    expect(strictResult.cases[0]?.baselineHasDisagreement).toBe(true);

    expect(() => compareHumanReviewReports(baseline, candidate, { disagreementThreshold: 5 })).toThrow(
      Error,
    );
  });

  it('CA-2 & CA-5: exposes expected comparator function and option types', () => {
    expectTypeOf<CompareHumanReviewsOptions>().toEqualTypeOf<{
      includeIncompatible?: boolean;
      disagreementThreshold?: number;
    }>();
    expectTypeOf(compareHumanReviewReports).returns.toEqualTypeOf<HumanReviewComparisonReport>();
    expectTypeOf(
      compareTechnicalAndHumanReports,
    ).returns.toEqualTypeOf<SideBySideEvalComparisonReport>();
    expectTypeOf(formatHumanReviewComparisonReport).returns.toEqualTypeOf<string>();
    expectTypeOf(formatSideBySideComparisonReport).returns.toEqualTypeOf<string>();
  });
});
