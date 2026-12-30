import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { EVAL_DATASET_VERSION, PLAYLIST_EVAL_DATASET } from './dataset';
import { EVALUATOR_NAMES } from './eval.types';
import {
  DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD,
  MOOD_RELEVANCE_RUBRIC,
  MOOD_RELEVANCE_RUBRIC_VERSION,
  MOOD_RELEVANCE_SYNTHETIC_EXAMPLES,
  humanReviewReportSchema,
  parseHumanReviewReport,
  summarizeHumanReviewReport,
  type SummarizeHumanReviewOptions,
} from './mood-rubric';
import {
  HUMAN_RUBRIC_DIMENSIONS,
  type HumanCaseReview,
  type HumanCaseSummary,
  type HumanDimensionAverages,
  type HumanDimensionDisagreement,
  type HumanDimensionScores,
  type HumanReviewReport,
  type HumanReviewSummary,
  type HumanRubricDimension,
  type HumanRubricRating,
  type MoodRelevanceRubricDefinition,
  type RubricDimensionDefinition,
  type RubricLevelAnchor,
  type SyntheticRubricExample,
} from './mood-rubric.types';

const VALID_FINGERPRINT_A = 'a'.repeat(64);
const VALID_FINGERPRINT_B = 'b'.repeat(64);

function createValidReport(overrides: Partial<HumanReviewReport> = {}): HumanReviewReport {
  return {
    schemaVersion: 1,
    reviewId: 'review-001',
    rubricVersion: MOOD_RELEVANCE_RUBRIC_VERSION,
    datasetVersion: EVAL_DATASET_VERSION,
    evalRunId: 'eval-run-001',
    reviewedAt: '2026-12-29T18:00:00.000Z',
    reviews: [
      {
        caseId: 'duration-30min-focus-en',
        caseFingerprint: VALID_FINGERPRINT_A,
        reviewerId: 'reviewer-1',
        scores: { moodFit: 5, activityFit: 5, coherence: 4 },
        rationale: 'Calm instrumental tracks match focused studying.',
      },
    ],
    ...overrides,
  };
}

describe('MOOD_RELEVANCE_RUBRIC and MOOD_RELEVANCE_SYNTHETIC_EXAMPLES', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1: defines versioned rubric aligned to EVAL_DATASET_VERSION with 3 dimensions and 5 non-empty anchors each', () => {
    expect(MOOD_RELEVANCE_RUBRIC_VERSION).toBe('1.0.0');
    expect(DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD).toBe(2);
    expect(HUMAN_RUBRIC_DIMENSIONS).toEqual(['moodFit', 'activityFit', 'coherence']);

    expect(MOOD_RELEVANCE_RUBRIC.version).toBe(MOOD_RELEVANCE_RUBRIC_VERSION);
    expect(MOOD_RELEVANCE_RUBRIC.datasetVersion).toBe(EVAL_DATASET_VERSION);
    expect(MOOD_RELEVANCE_RUBRIC.scale).toEqual({ min: 1, max: 5 });
    expect(MOOD_RELEVANCE_RUBRIC.disagreementThreshold).toBe(DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD);

    const dimensionKeys = Object.keys(MOOD_RELEVANCE_RUBRIC.dimensions);
    expect(dimensionKeys).toEqual(['moodFit', 'activityFit', 'coherence']);

    for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
      const def = MOOD_RELEVANCE_RUBRIC.dimensions[dimension];
      expect(def.id).toBe(dimension);
      expect(def.title.trim().length).toBeGreaterThan(0);
      expect(def.question.trim().length).toBeGreaterThan(0);
      expect(def.anchors).toHaveLength(5);
      expect(def.anchors.map((anchor) => anchor.score)).toEqual([1, 2, 3, 4, 5]);

      for (const anchor of def.anchors) {
        expect(anchor.label.trim().length).toBeGreaterThan(0);
        expect(anchor.description.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('CA-1: defines synthetic examples covering mood, activity, coherence, es/en, and a contrasted structural-tie pair', () => {
    expect(MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.length).toBeGreaterThanOrEqual(4);

    const exampleIds = MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.map((example) => example.id);
    expect(new Set(exampleIds).size).toBe(exampleIds.length);

    const datasetCaseIds = new Set(PLAYLIST_EVAL_DATASET.map((c) => c.id));
    for (const example of MOOD_RELEVANCE_SYNTHETIC_EXAMPLES) {
      expect(example.datasetVersion).toBe(EVAL_DATASET_VERSION);
      expect(datasetCaseIds.has(example.caseId)).toBe(true);
      expect(example.id.trim().length).toBeGreaterThan(0);
      expect(example.prompt.trim().length).toBeGreaterThan(0);
      expect(example.playlistTitle.trim().length).toBeGreaterThan(0);
      expect(example.sampleTracks.length).toBeGreaterThan(0);
      expect(example.structuralMetricsSummary.trim().length).toBeGreaterThan(0);
      expect(example.rationale.trim().length).toBeGreaterThan(0);

      for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
        const value = example.expectedScores[dimension];
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(1);
        expect(value).toBeLessThanOrEqual(5);
      }
    }

    const languages = new Set(MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.map((example) => example.language));
    expect(languages).toEqual(new Set(['es', 'en']));

    const variants = new Set(
      MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.map((example) => example.variantLabel),
    );
    expect(variants).toEqual(new Set(['high-relevance', 'mixed-relevance', 'low-relevance']));

    const mixedExample = MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.find(
      (example) => example.variantLabel === 'mixed-relevance',
    );
    expect(mixedExample).toBeDefined();
    const mixedValues = HUMAN_RUBRIC_DIMENSIONS.map((d) => mixedExample!.expectedScores[d]);
    expect(new Set(mixedValues).size).toBeGreaterThan(1);

    const pair = MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.filter(
      (example) => example.pairGroupId === 'focus-30min-structural-tie',
    );
    expect(pair).toHaveLength(2);
    expect(new Set(pair.map((example) => example.caseId))).toEqual(
      new Set(['duration-30min-focus-en']),
    );

    const high = pair.find((example) => example.variantLabel === 'high-relevance');
    const low = pair.find((example) => example.variantLabel === 'low-relevance');
    expect(high).toBeDefined();
    expect(low).toBeDefined();
    expect(high!.structuralMetricsSummary).toBe(low!.structuralMetricsSummary);
    expect(high!.expectedScores.moodFit).toBeGreaterThan(low!.expectedScores.moodFit);
    expect(high!.expectedScores.activityFit).toBeGreaterThan(low!.expectedScores.activityFit);
    expect(high!.expectedScores.coherence).toBeGreaterThan(low!.expectedScores.coherence);
  });

  it('CA-2: keeps human rubric dimensions strictly separate from technical EVALUATOR_NAMES', () => {
    expect(EVALUATOR_NAMES).toEqual([
      'constraintCompliance',
      'resolutionRate',
      'noDuplicates',
      'previewCoverage',
      'llmBudget',
    ]);
    const technicalSet = new Set<string>(EVALUATOR_NAMES);
    for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
      expect(technicalSet.has(dimension)).toBe(false);
    }
  });
});

describe('parseHumanReviewReport', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-2: parses a minimal valid single-reviewer report without optional fields', () => {
    const raw = createValidReport({
      reviews: [
        {
          caseId: 'default-rainy-melancholic-es',
          reviewerId: 'reviewer-a',
          scores: { moodFit: 4, activityFit: 3, coherence: 5 },
          rationale: 'Fits rainy mood well with cohesive pacing.',
        },
      ],
    });

    const parsed = parseHumanReviewReport(raw);
    expect(parsed).toEqual(raw);
    expect(humanReviewReportSchema.safeParse(raw).success).toBe(true);
  });

  it('CA-2: parses a valid multi-reviewer report with optional metadata, fingerprints, and disagreementNote', () => {
    const raw = createValidReport({
      tag: 'pilot-batch',
      notes: 'Blind dual review on 2026-12-29.',
      reviews: [
        {
          caseId: 'duration-30min-focus-en',
          caseFingerprint: VALID_FINGERPRINT_A,
          reviewerId: 'reviewer-1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Quiet ambient tracks ideal for studying.',
        },
        {
          caseId: 'duration-30min-focus-en',
          caseFingerprint: VALID_FINGERPRINT_A,
          reviewerId: 'reviewer-2',
          scores: { moodFit: 3, activityFit: 4, coherence: 4 },
          rationale: 'Good focus flow, though two tracks feel slightly bright.',
          disagreementNote: 'Reviewer 2 penalizes bright piano melodies for deep focus.',
        },
      ],
    });

    const parsed = parseHumanReviewReport(raw);
    expect(parsed).toEqual(raw);
    expect(parsed.evalRunId).toBe('eval-run-001');
    expect(parsed.datasetVersion).toBe(EVAL_DATASET_VERSION);
    expect(parsed.reviews).toHaveLength(2);
  });

  it('CA-2: rejects invalid schemaVersion, blank metadata, and reviewedAt without timezone offset', () => {
    expect(() => parseHumanReviewReport({ ...createValidReport(), schemaVersion: 2 })).toThrow(
      Error,
    );
    expect(() => parseHumanReviewReport({ ...createValidReport(), reviewId: '   ' })).toThrow(
      Error,
    );
    expect(() => parseHumanReviewReport({ ...createValidReport(), rubricVersion: '' })).toThrow(
      Error,
    );
    expect(() => parseHumanReviewReport({ ...createValidReport(), datasetVersion: ' ' })).toThrow(
      Error,
    );
    expect(() => parseHumanReviewReport({ ...createValidReport(), evalRunId: '' })).toThrow(Error);
    expect(() =>
      parseHumanReviewReport({ ...createValidReport(), reviewedAt: '2026-12-29' }),
    ).toThrow(Error);
    expect(() =>
      parseHumanReviewReport({ ...createValidReport(), reviewedAt: '2026-12-29T18:00:00' }),
    ).toThrow(Error);
  });

  it('CA-2: rejects out-of-range scores, decimal scores, missing dimensions, and unknown dimensions', () => {
    const withScores = (scores: Record<string, unknown>) =>
      createValidReport({
        reviews: [
          {
            caseId: 'duration-30min-focus-en',
            reviewerId: 'reviewer-1',
            scores: scores as HumanDimensionScores,
            rationale: 'Valid rationale.',
          },
        ],
      });

    expect(() =>
      parseHumanReviewReport(withScores({ moodFit: 0, activityFit: 3, coherence: 3 })),
    ).toThrow(Error);
    expect(() =>
      parseHumanReviewReport(withScores({ moodFit: 6, activityFit: 3, coherence: 3 })),
    ).toThrow(Error);
    expect(() =>
      parseHumanReviewReport(withScores({ moodFit: 3.5, activityFit: 3, coherence: 3 })),
    ).toThrow(Error);
    expect(() =>
      parseHumanReviewReport(withScores({ moodFit: '4', activityFit: 3, coherence: 3 })),
    ).toThrow(Error);
    expect(() => parseHumanReviewReport(withScores({ moodFit: 4, activityFit: 3 }))).toThrow(Error);
    expect(() =>
      parseHumanReviewReport(withScores({ moodFit: 4, activityFit: 3, coherence: 3, energy: 2 })),
    ).toThrow(Error);
  });

  it('CA-2: rejects empty rationale, empty reviews array, and invalid caseFingerprint format', () => {
    expect(() =>
      parseHumanReviewReport(
        createValidReport({
          reviews: [
            {
              caseId: 'duration-30min-focus-en',
              reviewerId: 'reviewer-1',
              scores: { moodFit: 4, activityFit: 4, coherence: 4 },
              rationale: '   ',
            },
          ],
        }),
      ),
    ).toThrow(Error);

    expect(() => parseHumanReviewReport(createValidReport({ reviews: [] }))).toThrow(Error);

    expect(() =>
      parseHumanReviewReport(
        createValidReport({
          reviews: [
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: 'not-a-sha256',
              reviewerId: 'reviewer-1',
              scores: { moodFit: 4, activityFit: 4, coherence: 4 },
              rationale: 'Valid rationale.',
            },
          ],
        }),
      ),
    ).toThrow(Error);

    expect(() =>
      parseHumanReviewReport(
        createValidReport({
          reviews: [
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: 'A'.repeat(64),
              reviewerId: 'reviewer-1',
              scores: { moodFit: 4, activityFit: 4, coherence: 4 },
              rationale: 'Valid rationale.',
            },
          ],
        }),
      ),
    ).toThrow(Error);
  });

  it('CA-4: rejects duplicate (caseId, reviewerId) entries and conflicting caseFingerprint within the same caseId', () => {
    expect(() =>
      parseHumanReviewReport(
        createValidReport({
          reviews: [
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: VALID_FINGERPRINT_A,
              reviewerId: 'reviewer-1',
              scores: { moodFit: 5, activityFit: 5, coherence: 5 },
              rationale: 'First pass.',
            },
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: VALID_FINGERPRINT_A,
              reviewerId: 'reviewer-1',
              scores: { moodFit: 4, activityFit: 4, coherence: 4 },
              rationale: 'Duplicate reviewer entry.',
            },
          ],
        }),
      ),
    ).toThrow(Error);

    expect(() =>
      parseHumanReviewReport(
        createValidReport({
          reviews: [
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: VALID_FINGERPRINT_A,
              reviewerId: 'reviewer-1',
              scores: { moodFit: 5, activityFit: 5, coherence: 5 },
              rationale: 'Reviewed against fingerprint A.',
            },
            {
              caseId: 'duration-30min-focus-en',
              caseFingerprint: VALID_FINGERPRINT_B,
              reviewerId: 'reviewer-2',
              scores: { moodFit: 3, activityFit: 3, coherence: 3 },
              rationale: 'Reviewed against conflicting fingerprint B.',
            },
          ],
        }),
      ),
    ).toThrow(Error);
  });
});

describe('summarizeHumanReviewReport', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: averages each case first so cases with more reviewers do not bias global scores', () => {
    const report = createValidReport({
      reviews: [
        {
          caseId: 'case-a',
          caseFingerprint: VALID_FINGERPRINT_A,
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Perfect.',
        },
        {
          caseId: 'case-a',
          caseFingerprint: VALID_FINGERPRINT_A,
          reviewerId: 'r2',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Perfect.',
        },
        {
          caseId: 'case-a',
          caseFingerprint: VALID_FINGERPRINT_A,
          reviewerId: 'r3',
          scores: { moodFit: 5, activityFit: 5, coherence: 5 },
          rationale: 'Perfect.',
        },
        {
          caseId: 'case-b',
          caseFingerprint: VALID_FINGERPRINT_B,
          reviewerId: 'r1',
          scores: { moodFit: 1, activityFit: 1, coherence: 1 },
          rationale: 'Completely off mood.',
        },
      ],
    });

    const summary = summarizeHumanReviewReport(report);

    expect(summary.reviewedCaseCount).toBe(2);
    expect(summary.reviewEntryCount).toBe(4);
    expect(summary.reviewerIds).toEqual(['r1', 'r2', 'r3']);
    expect(summary.disagreementThreshold).toBe(2);
    expect(summary.disagreementCount).toBe(0);
    // Unweighted per case: (5 + 1) / 2 = 3, not (5*3 + 1) / 4 = 4
    expect(summary.averageDimensions).toEqual({ moodFit: 3, activityFit: 3, coherence: 3 });
    expect(summary.overallHumanScore).toBe(3);

    expect(summary.cases.map((c) => c.caseId)).toEqual(['case-a', 'case-b']);
    expect(summary.cases[0]).toMatchObject({
      caseId: 'case-a',
      caseFingerprint: VALID_FINGERPRINT_A,
      reviewCount: 3,
      reviewerIds: ['r1', 'r2', 'r3'],
      averageDimensions: { moodFit: 5, activityFit: 5, coherence: 5 },
      overallHumanScore: 5,
      hasDisagreement: false,
      disagreements: [],
      disagreementNotes: [],
    });
    expect(summary.cases[1]).toMatchObject({
      caseId: 'case-b',
      caseFingerprint: VALID_FINGERPRINT_B,
      reviewCount: 1,
      reviewerIds: ['r1'],
      averageDimensions: { moodFit: 1, activityFit: 1, coherence: 1 },
      overallHumanScore: 1,
      hasDisagreement: false,
      disagreements: [],
      disagreementNotes: [],
    });
  });

  it('CA-4: rounds case and overall dimension averages to 4 decimals in [1, 5]', () => {
    const report = createValidReport({
      reviews: [
        {
          caseId: 'rounding-case',
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 5, coherence: 3 },
          rationale: 'R1.',
        },
        {
          caseId: 'rounding-case',
          reviewerId: 'r2',
          scores: { moodFit: 4, activityFit: 4, coherence: 4 },
          rationale: 'R2.',
        },
        {
          caseId: 'rounding-case',
          reviewerId: 'r3',
          scores: { moodFit: 3, activityFit: 4, coherence: 4 },
          rationale: 'R3.',
        },
      ],
    });

    const summary = summarizeHumanReviewReport(report);
    // moodFit: 11/3 = 3.6667, activityFit: 13/3 = 4.3333, coherence: 11/3 = 3.6667
    // overallHumanScore: (3.6667 + 4.3333 + 3.6667)/3 = 3.8889
    expect(summary.cases[0]?.averageDimensions).toEqual({
      moodFit: 3.6667,
      activityFit: 4.3333,
      coherence: 3.6667,
    });
    expect(summary.cases[0]?.overallHumanScore).toBe(3.8889);
    expect(summary.cases[0]?.hasDisagreement).toBe(false);
    expect(summary.disagreementCount).toBe(0);
    expect(summary.overallHumanScore).toBe(3.8889);
  });

  it('CA-4: detects disagreements at default threshold 2 and preserves disagreementNote entries', () => {
    const report = createValidReport({
      reviews: [
        {
          caseId: 'split-case',
          reviewerId: 'r1',
          scores: { moodFit: 5, activityFit: 4, coherence: 4 },
          rationale: 'Feels calm and focused.',
        },
        {
          caseId: 'split-case',
          reviewerId: 'r2',
          scores: { moodFit: 3, activityFit: 1, coherence: 3 },
          rationale: 'Too intense for study.',
          disagreementNote: 'Tempo feels closer to a workout than studying.',
        },
      ],
    });

    const summary = summarizeHumanReviewReport(report);
    expect(summary.disagreementThreshold).toBe(2);
    expect(summary.disagreementCount).toBe(2);

    const caseSummary = summary.cases[0];
    expect(caseSummary?.hasDisagreement).toBe(true);
    expect(caseSummary?.disagreements).toEqual([
      {
        dimension: 'moodFit',
        min: 3,
        max: 5,
        spread: 2,
        reviewerScores: { r1: 5, r2: 3 },
      },
      {
        dimension: 'activityFit',
        min: 1,
        max: 4,
        spread: 3,
        reviewerScores: { r1: 4, r2: 1 },
      },
    ]);
    expect(caseSummary?.disagreementNotes).toEqual([
      'Tempo feels closer to a workout than studying.',
    ]);
  });

  it('CA-4: honors custom disagreementThreshold values in [1, 4]', () => {
    const report = createValidReport({
      reviews: [
        {
          caseId: 'threshold-case',
          reviewerId: 'r1',
          scores: { moodFit: 4, activityFit: 5, coherence: 4 },
          rationale: 'R1.',
        },
        {
          caseId: 'threshold-case',
          reviewerId: 'r2',
          scores: { moodFit: 3, activityFit: 2, coherence: 4 },
          rationale: 'R2.',
        },
      ],
    });

    const strict = summarizeHumanReviewReport(report, { disagreementThreshold: 1 });
    expect(strict.disagreementThreshold).toBe(1);
    expect(strict.disagreementCount).toBe(2);
    expect(strict.cases[0]?.disagreements.map((d) => d.dimension)).toEqual([
      'moodFit',
      'activityFit',
    ]);

    const lenient = summarizeHumanReviewReport(report, { disagreementThreshold: 3 });
    expect(lenient.disagreementThreshold).toBe(3);
    expect(lenient.disagreementCount).toBe(1);
    expect(lenient.cases[0]?.disagreements.map((d) => d.dimension)).toEqual(['activityFit']);

    const maxOnly = summarizeHumanReviewReport(report, { disagreementThreshold: 4 });
    expect(maxOnly.disagreementThreshold).toBe(4);
    expect(maxOnly.disagreementCount).toBe(0);
    expect(maxOnly.cases[0]?.hasDisagreement).toBe(false);
  });

  it('CA-4: rejects invalid disagreementThreshold values', () => {
    const report = createValidReport();
    for (const invalid of [0, 5, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => summarizeHumanReviewReport(report, { disagreementThreshold: invalid })).toThrow(
        Error,
      );
    }
  });
});

describe('mood rubric public types', () => {
  it('CA-1 & CA-4: exposes expected TypeScript contracts', () => {
    expectTypeOf(HUMAN_RUBRIC_DIMENSIONS).toEqualTypeOf<
      readonly ['moodFit', 'activityFit', 'coherence']
    >();
    expectTypeOf<HumanRubricDimension>().toEqualTypeOf<'moodFit' | 'activityFit' | 'coherence'>();
    expectTypeOf<HumanRubricRating>().toEqualTypeOf<1 | 2 | 3 | 4 | 5>();
    expectTypeOf<HumanDimensionScores>().toEqualTypeOf<
      Record<HumanRubricDimension, HumanRubricRating>
    >();
    expectTypeOf<HumanDimensionAverages>().toEqualTypeOf<Record<HumanRubricDimension, number>>();
    expectTypeOf<RubricLevelAnchor['score']>().toEqualTypeOf<HumanRubricRating>();
    expectTypeOf<RubricDimensionDefinition['id']>().toEqualTypeOf<HumanRubricDimension>();
    expectTypeOf(MOOD_RELEVANCE_RUBRIC).toEqualTypeOf<MoodRelevanceRubricDefinition>();
    expectTypeOf(MOOD_RELEVANCE_SYNTHETIC_EXAMPLES).toEqualTypeOf<
      readonly SyntheticRubricExample[]
    >();
    expectTypeOf<HumanReviewReport['schemaVersion']>().toEqualTypeOf<1>();
    expectTypeOf<HumanCaseReview['scores']>().toEqualTypeOf<HumanDimensionScores>();
    expectTypeOf<HumanDimensionDisagreement['dimension']>().toEqualTypeOf<HumanRubricDimension>();
    expectTypeOf<HumanCaseSummary['disagreements']>().toEqualTypeOf<HumanDimensionDisagreement[]>();
    expectTypeOf(parseHumanReviewReport).returns.toEqualTypeOf<HumanReviewReport>();
    expectTypeOf(summarizeHumanReviewReport).parameters.toEqualTypeOf<
      [report: HumanReviewReport, options?: SummarizeHumanReviewOptions | undefined]
    >();
    expectTypeOf(summarizeHumanReviewReport).returns.toEqualTypeOf<HumanReviewSummary>();
  });
});

describe('docs/mood-relevance-rubric.md', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in mood-rubric.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1 & CA-4: documents rubric/dataset versions, all 3 dimensions, disagreement policy, and the contrasted structural-tie example', () => {
    const docPath = resolve(__dirname, '../../docs/mood-relevance-rubric.md');
    const doc = readFileSync(docPath, 'utf8');

    // Dataset and rubric versions
    expect(doc).toContain(EVAL_DATASET_VERSION);
    expect(doc).toMatch(/EVAL_DATASET_VERSION|datasetVersion|versión del dataset/i);
    expect(doc).toContain(MOOD_RELEVANCE_RUBRIC_VERSION);
    expect(doc).toMatch(/MOOD_RELEVANCE_RUBRIC_VERSION|rubricVersion|versión de la rúbrica/i);

    // All 3 rubric dimensions
    for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
      expect(doc).toContain(dimension);
    }

    // Disagreement policy and default spread threshold
    expect(doc).toMatch(/desacuerdos?|disagreements?/i);
    expect(doc).toMatch(/disagreementThreshold|DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD/);
    expect(doc).toContain('disagreementNote');
    expect(doc).toMatch(new RegExp(`\\b${DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD}\\b`));

    // Contrasted structural-tie example with differing human relevance
    const pair = MOOD_RELEVANCE_SYNTHETIC_EXAMPLES.filter(
      (example) => example.pairGroupId === 'focus-30min-structural-tie',
    );
    expect(pair).toHaveLength(2);
    expect(doc).toContain('focus-30min-structural-tie');
    expect(doc).toContain('duration-30min-focus-en');
    expect(doc).toMatch(/high-relevance/i);
    expect(doc).toMatch(/low-relevance/i);
    expect(doc).toMatch(/empate estructural|structural[- ]tie/i);
  });
});
