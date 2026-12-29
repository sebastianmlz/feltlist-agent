import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { DEEZER_ATTRIBUTION, type ResolvedCatalogTrack } from '@/catalog';
import type { PlaylistGraphStateType } from '@/agent/state';
import { EVAL_DATASET_VERSION, computeEvalCaseFingerprint } from './dataset';
import {
  EVALUATOR_NAMES,
  type EvalCaseResult,
  type EvalRunReport,
  type EvaluatorName,
  type PlaylistEvalCase,
} from './eval.types';
import {
  compareEvalReports,
  evalReportSchema,
  formatComparisonReport,
  parseEvalReport,
} from './eval-compare';
import { runPlaylistEvalSuite, type EvalGraphExecutor } from './eval-runner';

function createCaseResult(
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
    totalLlmCalls: cases.reduce((sum, c) => sum + (c.metrics.llmCalls ?? 0), 0),
    averageScores,
    overallScore: meanOf(cases.map((c) => c.overallScore)),
    cases,
    ...overrides,
  };
}

function createTrack(index: number): ResolvedCatalogTrack {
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
  };
}

function createGraphState(): PlaylistGraphStateType {
  const tracks = [createTrack(1)];
  return {
    prompt: 'Synthetic prompt',
    title: 'Synthetic Playlist',
    moodSummary: 'Calm synthetic mood.',
    constraints: {
      targetTrackCount: 1,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus'],
    },
    pendingProposals: [],
    proposedTracks: [
      { artist: 'Synthetic Artist 1', title: 'Synthetic Track 1', reason: 'Fits prompt.' },
    ],
    resolvedTracks: tracks,
    unresolvedProposals: [],
    attribution: { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
    validatedTracks: tracks,
    rejectedTracks: [],
    gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: { llmCalls: 1, fallbackUsedCount: 0, startedAtMs: 1 },
    finalPlaylist: {
      title: 'Synthetic Playlist',
      moodSummary: 'Calm synthetic mood.',
      coverCollageUrls: [],
      totalDurationSec: 180,
      trackCount: 1,
      fulfillment: {
        status: 'complete',
        reason: null,
        missingTracks: 0,
        missingDurationSec: 0,
        durationDeltaSec: null,
        durationWithinTolerance: null,
      },
      constraintsApplied: {
        targetTrackCount: 1,
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: ['focus'],
      },
      attribution: { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
      metrics: {
        llmCalls: 1,
        retryCount: 0,
        retryOutcome: 'not_needed',
        resolvedCount: 1,
        fallbackUsedCount: 0,
        latencyMs: 50,
      },
      tracks,
    },
  };
}

describe('computeEvalCaseFingerprint', () => {
  it('CA-5: is deterministic, SHA-256 hex over canonical JSON, key-order insensitive, and omits undefined properties', () => {
    const baseCase: PlaylistEvalCase = {
      id: 'case-fingerprint-1',
      description: 'Original description',
      prompt: 'Give me 10 calm tracks',
      language: 'en',
      moodTags: ['calm', 'focus'],
      expected: {
        targetTrackCount: 10,
        allowExplicit: false,
        excludedArtists: ['Artist A'],
        seedArtists: ['Artist B'],
      },
    };

    const expectedCanonical = JSON.stringify({
      expected: {
        allowExplicit: false,
        excludedArtists: ['Artist A'],
        seedArtists: ['Artist B'],
        targetTrackCount: 10,
      },
      id: 'case-fingerprint-1',
      language: 'en',
      moodTags: ['calm', 'focus'],
      prompt: 'Give me 10 calm tracks',
    });
    const expectedHash = createHash('sha256').update(expectedCanonical).digest('hex');

    const fp1 = computeEvalCaseFingerprint(baseCase);
    const fp2 = computeEvalCaseFingerprint(baseCase);

    expect(fp1).toMatch(/^[a-f0-9]{64}$/);
    expect(fp1).toBe(expectedHash);
    expect(fp2).toBe(fp1);

    const reorderedWithUndefined: PlaylistEvalCase = {
      expected: {
        seedArtists: ['Artist B'],
        targetDurationSec: undefined,
        excludedArtists: ['Artist A'],
        defaultTrackRange: undefined,
        allowExplicit: false,
        targetTrackCount: 10,
      },
      moodTags: ['calm', 'focus'],
      language: 'en',
      prompt: 'Give me 10 calm tracks',
      description: 'Updated description should not alter fingerprint',
      id: 'case-fingerprint-1',
    };

    expect(computeEvalCaseFingerprint(reorderedWithUndefined)).toBe(fp1);
  });

  it('CA-5: changes when prompt, language, moodTags, or expected values change', () => {
    const baseCase: PlaylistEvalCase = {
      id: 'case-sensitivity',
      description: 'Base case',
      prompt: 'Ten chill tracks for reading',
      language: 'en',
      moodTags: ['chill', 'reading'],
      expected: {
        targetTrackCount: 10,
        allowExplicit: false,
        excludedArtists: ['Bad Bunny'],
      },
    };

    const baseFingerprint = computeEvalCaseFingerprint(baseCase);

    expect(
      computeEvalCaseFingerprint({ ...baseCase, prompt: 'Ten energetic tracks for running' }),
    ).not.toBe(baseFingerprint);
    expect(computeEvalCaseFingerprint({ ...baseCase, language: 'es' })).not.toBe(baseFingerprint);
    expect(computeEvalCaseFingerprint({ ...baseCase, moodTags: ['energetic', 'reading'] })).not.toBe(
      baseFingerprint,
    );
    expect(computeEvalCaseFingerprint({ ...baseCase, moodTags: ['reading', 'chill'] })).not.toBe(
      baseFingerprint,
    );
    expect(
      computeEvalCaseFingerprint({
        ...baseCase,
        expected: { ...baseCase.expected, targetTrackCount: 12 },
      }),
    ).not.toBe(baseFingerprint);
    expect(
      computeEvalCaseFingerprint({
        ...baseCase,
        expected: { ...baseCase.expected, allowExplicit: true },
      }),
    ).not.toBe(baseFingerprint);
    expect(
      computeEvalCaseFingerprint({
        ...baseCase,
        expected: { ...baseCase.expected, excludedArtists: ['Other Artist'] },
      }),
    ).not.toBe(baseFingerprint);
  });

  it('CA-5: persists caseFingerprint on each EvalCaseResult and validates it in evalReportSchema', async () => {
    const evalCase: PlaylistEvalCase = {
      id: 'persisted-fp-case',
      description: 'Single track eval case',
      prompt: 'One calm track',
      language: 'en',
      moodTags: ['calm'],
      expected: { targetTrackCount: 1 },
    };
    const run = vi.fn<EvalGraphExecutor['run']>(() => Promise.resolve(createGraphState()));

    const report = await runPlaylistEvalSuite(
      { run },
      {
        cases: [evalCase],
        model: 'gemini-2.5-flash',
        delayMs: 0,
        sleep: () => Promise.resolve(),
      },
    );

    const expectedFingerprint = computeEvalCaseFingerprint(evalCase);
    expect(report.cases[0]?.caseFingerprint).toBe(expectedFingerprint);
    expect(evalReportSchema.safeParse(report).success).toBe(true);
    expect(parseEvalReport(report).cases[0]?.caseFingerprint).toBe(expectedFingerprint);

    const invalidFingerprintReport = {
      ...report,
      cases: [{ ...report.cases[0], caseFingerprint: 12345 }],
    };
    expect(evalReportSchema.safeParse(invalidFingerprintReport).success).toBe(false);
  });
});

describe('compareEvalReports compatibility and warnings', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-compare.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-5 & CA-6: excludes cases with the same caseId and different expectations by default, warns, and includes them only with includeIncompatible', () => {
    const fpChangedBase = 'a'.repeat(64);
    const fpChangedCand = 'b'.repeat(64);
    const fpStable = 'c'.repeat(64);

    const baseline = createReport([
      createCaseResult('changed-case', uniformScores(0.4), { caseFingerprint: fpChangedBase }),
      createCaseResult('stable-case', uniformScores(0.8), { caseFingerprint: fpStable }),
    ]);
    const candidate = createReport(
      [
        createCaseResult('changed-case', uniformScores(1.0), { caseFingerprint: fpChangedCand }),
        createCaseResult('stable-case', uniformScores(0.9), { caseFingerprint: fpStable }),
      ],
      { runId: 'run-cand', timestamp: '2026-01-02T10:00:00.000Z' },
    );

    const defaultComparison = compareEvalReports(baseline, candidate);

    expect(defaultComparison.compatibleCaseCount).toBe(1);
    expect(defaultComparison.incompatibleCaseIds).toEqual(['changed-case']);
    expect(defaultComparison.includedIncompatibleInAverage).toBe(false);
    expect(defaultComparison.warnings.length).toBeGreaterThan(0);
    expect(
      defaultComparison.warnings.some(
        (warning) =>
          warning.caseIds?.includes('changed-case') || warning.message.includes('changed-case'),
      ),
    ).toBe(true);

    // Aggregate average reflects only stable-case (0.8 -> 0.9, +0.1).
    expect(defaultComparison.overall).toEqual({ baseline: 0.8, candidate: 0.9, delta: 0.1 });
    expect(defaultComparison.evaluators.constraintCompliance).toEqual({
      baseline: 0.8,
      candidate: 0.9,
      delta: 0.1,
    });

    const defaultChanged = defaultComparison.cases.find((c) => c.caseId === 'changed-case');
    const defaultStable = defaultComparison.cases.find((c) => c.caseId === 'stable-case');
    expect(defaultChanged).toMatchObject({
      compatibility: 'modified',
      includedInAverage: false,
      baselineFingerprint: fpChangedBase,
      candidateFingerprint: fpChangedCand,
    });
    expect(defaultStable).toMatchObject({
      compatibility: 'compatible',
      includedInAverage: true,
    });

    const defaultFormatted = formatComparisonReport(defaultComparison);
    expect(defaultFormatted).toMatch(/warning/i);
    expect(defaultFormatted).toContain('changed-case');
    expect(defaultFormatted).toMatch(/excluded|modified/i);

    const includedComparison = compareEvalReports(baseline, candidate, {
      includeIncompatible: true,
    });

    expect(includedComparison.compatibleCaseCount).toBe(1);
    expect(includedComparison.incompatibleCaseIds).toEqual(['changed-case']);
    expect(includedComparison.includedIncompatibleInAverage).toBe(true);
    expect(
      includedComparison.warnings.some(
        (warning) =>
          warning.caseIds?.includes('changed-case') || warning.message.includes('changed-case'),
      ),
    ).toBe(true);
    // Aggregate average now includes both cases: (0.4+0.8)/2 = 0.6 -> (1.0+0.9)/2 = 0.95 (+0.35).
    expect(includedComparison.overall).toEqual({ baseline: 0.6, candidate: 0.95, delta: 0.35 });
    expect(
      includedComparison.cases.find((c) => c.caseId === 'changed-case')?.includedInAverage,
    ).toBe(true);

    const includedFormatted = formatComparisonReport(includedComparison);
    expect(includedFormatted).toMatch(/warning/i);
    expect(includedFormatted).toMatch(/included/i);
  });

  it('CA-5 & CA-6: warns on datasetVersion mismatch but includes compatible common cases with matching caseFingerprint', () => {
    const fp1 = '1'.repeat(64);
    const fp2 = '2'.repeat(64);
    const fpNew = '3'.repeat(64);

    const baseline = createReport(
      [
        createCaseResult('common-1', uniformScores(0.6), { caseFingerprint: fp1 }),
        createCaseResult('common-2', uniformScores(0.8), { caseFingerprint: fp2 }),
      ],
      { datasetVersion: '1.0.0' },
    );
    const candidate = createReport(
      [
        createCaseResult('common-1', uniformScores(0.8), { caseFingerprint: fp1 }),
        createCaseResult('common-2', uniformScores(1.0), { caseFingerprint: fp2 }),
        createCaseResult('added-in-1-1', uniformScores(0.2), { caseFingerprint: fpNew }),
      ],
      { runId: 'run-cand', datasetVersion: '1.1.0', timestamp: '2026-01-02T10:00:00.000Z' },
    );

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.datasetVersionMismatch).toBe(true);
    expect(comparison.compatibleCaseCount).toBe(2);
    expect(comparison.incompatibleCaseIds).toEqual([]);
    expect(comparison.onlyInCandidate).toEqual(['added-in-1-1']);
    expect(comparison.warnings.length).toBeGreaterThan(0);
    expect(
      comparison.warnings.some(
        (warning) =>
          /version/i.test(warning.code) ||
          /version|1\.0\.0|1\.1\.0/i.test(warning.message),
      ),
    ).toBe(true);
    expect(comparison.warnings.some((w) => w.code === 'missing_fingerprint_version_mismatch')).toBe(
      false,
    );

    // Both compatible common cases enter the average: (0.6+0.8)/2 = 0.7 -> (0.8+1.0)/2 = 0.9 (+0.2).
    expect(comparison.overall).toEqual({ baseline: 0.7, candidate: 0.9, delta: 0.2 });
    expect(comparison.cases.every((c) => c.compatibility === 'compatible')).toBe(true);
    expect(comparison.cases.every((c) => c.includedInAverage)).toBe(true);

    const formatted = formatComparisonReport(comparison);
    expect(formatted).toMatch(/warning/i);
    expect(formatted).toContain('1.0.0');
    expect(formatted).toContain('1.1.0');
    expect(formatted).toContain('0.7000 -> 0.9000 (+0.2000)');
  });

  it('CA-5 & CA-6: emits missing_fingerprint_version_mismatch for legacy reports without caseFingerprint across different dataset versions', () => {
    const baseline = createReport([createCaseResult('legacy-case', uniformScores(0.4))], {
      datasetVersion: '1.0.0',
    });
    const candidate = createReport([createCaseResult('legacy-case', uniformScores(0.8))], {
      runId: 'run-cand',
      datasetVersion: '1.1.0',
      timestamp: '2026-01-02T10:00:00.000Z',
    });

    expect(evalReportSchema.safeParse(baseline).success).toBe(true);
    expect(evalReportSchema.safeParse(candidate).success).toBe(true);

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.datasetVersionMismatch).toBe(true);
    expect(comparison.compatibleCaseCount).toBe(0);
    expect(comparison.incompatibleCaseIds).toEqual(['legacy-case']);
    expect(comparison.includedIncompatibleInAverage).toBe(false);
    expect(
      comparison.warnings.some(
        (warning) =>
          warning.code === 'missing_fingerprint_version_mismatch' &&
          (warning.caseIds?.includes('legacy-case') || warning.message.includes('legacy-case')),
      ),
    ).toBe(true);
    expect(comparison.cases[0]).toMatchObject({
      caseId: 'legacy-case',
      compatibility: 'unverified',
      includedInAverage: false,
    });
    expect(comparison.overall).toEqual({ baseline: 0, candidate: 0, delta: 0 });

    const included = compareEvalReports(baseline, candidate, { includeIncompatible: true });
    expect(
      included.warnings.some((warning) => warning.code === 'missing_fingerprint_version_mismatch'),
    ).toBe(true);
    expect(included.includedIncompatibleInAverage).toBe(true);
    expect(included.cases[0]?.includedInAverage).toBe(true);
    expect(included.overall).toEqual({ baseline: 0.4, candidate: 0.8, delta: 0.4 });
  });

  it('CA-5 & CA-6: treats legacy reports without caseFingerprint on the same datasetVersion as compatible without missing_fingerprint_version_mismatch', () => {
    const baseline = createReport([createCaseResult('legacy-same-ver', uniformScores(0.5))], {
      datasetVersion: '1.0.0',
    });
    const candidate = createReport([createCaseResult('legacy-same-ver', uniformScores(0.7))], {
      runId: 'run-cand',
      datasetVersion: '1.0.0',
      timestamp: '2026-01-02T10:00:00.000Z',
    });

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.datasetVersionMismatch).toBe(false);
    expect(comparison.compatibleCaseCount).toBe(1);
    expect(comparison.warnings.some((w) => w.code === 'missing_fingerprint_version_mismatch')).toBe(
      false,
    );
    expect(comparison.cases[0]).toMatchObject({
      caseId: 'legacy-same-ver',
      compatibility: 'compatible',
      includedInAverage: true,
    });
    expect(comparison.overall).toEqual({ baseline: 0.5, candidate: 0.7, delta: 0.2 });
  });

  it('CA-6: handles zero common cases with explicit warning and formatComparisonReport omits misleading aggregate deltas', () => {
    const baseline = createReport([
      createCaseResult('only-base', uniformScores(0.8), { caseFingerprint: '1'.repeat(64) }),
    ]);
    const candidate = createReport(
      [createCaseResult('only-cand', uniformScores(0.9), { caseFingerprint: '2'.repeat(64) })],
      { runId: 'run-cand', timestamp: '2026-01-02T10:00:00.000Z' },
    );

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.cases).toHaveLength(0);
    expect(comparison.compatibleCaseCount).toBe(0);
    expect(comparison.onlyInBaseline).toEqual(['only-base']);
    expect(comparison.onlyInCandidate).toEqual(['only-cand']);
    expect(comparison.warnings.length).toBeGreaterThan(0);
    expect(
      comparison.warnings.some(
        (warning) => /common/i.test(warning.code) || /common/i.test(warning.message),
      ),
    ).toBe(true);
    expect(comparison.overall).toEqual({ baseline: 0, candidate: 0, delta: 0 });
    for (const name of EVALUATOR_NAMES) {
      expect(comparison.evaluators[name]).toEqual({ baseline: 0, candidate: 0, delta: 0 });
    }

    const formatted = formatComparisonReport(comparison);
    expect(formatted).toMatch(/warning/i);
    expect(formatted).toContain('only-base');
    expect(formatted).toContain('only-cand');
    expect(formatted).not.toMatch(/^\s*overall\s+/m);
    expect(formatted).not.toContain('0.0000 -> 0.0000');
  });

  it('CA-6: handles all common cases incompatible with explicit warning and formatComparisonReport omits misleading aggregate deltas', () => {
    const baseline = createReport([
      createCaseResult('shared-incompatible', uniformScores(0.2), {
        caseFingerprint: 'a'.repeat(64),
      }),
    ]);
    const candidate = createReport(
      [
        createCaseResult('shared-incompatible', uniformScores(0.9), {
          caseFingerprint: 'b'.repeat(64),
        }),
      ],
      { runId: 'run-cand', timestamp: '2026-01-02T10:00:00.000Z' },
    );

    const comparison = compareEvalReports(baseline, candidate);

    expect(comparison.cases).toHaveLength(1);
    expect(comparison.compatibleCaseCount).toBe(0);
    expect(comparison.incompatibleCaseIds).toEqual(['shared-incompatible']);
    expect(comparison.includedIncompatibleInAverage).toBe(false);
    expect(comparison.warnings.length).toBeGreaterThan(0);
    expect(
      comparison.warnings.some(
        (warning) =>
          /compatible/i.test(warning.code) || /no compatible/i.test(warning.message),
      ),
    ).toBe(true);
    expect(comparison.overall).toEqual({ baseline: 0, candidate: 0, delta: 0 });

    const formatted = formatComparisonReport(comparison);
    expect(formatted).toMatch(/warning/i);
    expect(formatted).toContain('shared-incompatible');
    expect(formatted).not.toContain('0.0000 -> 0.0000');
  });

  it('CA-5: flags a moodTags-only definition change as modified and excludes it from the average', () => {
    const baseline = createReport([
      createCaseResult('mood-only-change', uniformScores(0.5), {
        caseFingerprint: computeEvalCaseFingerprint({
          id: 'mood-only-change',
          description: 'Base',
          prompt: 'Ten calm tracks',
          language: 'en',
          moodTags: ['calm'],
          expected: { targetTrackCount: 10 },
        }),
      }),
    ]);
    const candidate = createReport(
      [
        createCaseResult('mood-only-change', uniformScores(0.9), {
          caseFingerprint: computeEvalCaseFingerprint({
            id: 'mood-only-change',
            description: 'Base',
            prompt: 'Ten calm tracks',
            language: 'en',
            moodTags: ['energetic'],
            expected: { targetTrackCount: 10 },
          }),
        }),
      ],
      { runId: 'run-cand-mood', timestamp: '2026-01-02T10:00:00.000Z' },
    );

    const comparison = compareEvalReports(baseline, candidate);
    expect(comparison).toMatchObject({
      compatibleCaseCount: 0,
      incompatibleCaseIds: ['mood-only-change'],
      includedIncompatibleInAverage: false,
      overall: { baseline: 0, candidate: 0, delta: 0 },
    });
    expect(comparison.cases[0]).toMatchObject({
      caseId: 'mood-only-change',
      compatibility: 'modified',
      includedInAverage: false,
    });
    expect(
      comparison.warnings.some(
        (warning) =>
          warning.code === 'case_definition_changed' &&
          warning.caseIds?.includes('mood-only-change'),
      ),
    ).toBe(true);
  });
});
