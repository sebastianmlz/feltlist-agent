import { z } from 'zod';
import { EVAL_DATASET_VERSION } from './dataset';
import {
  HUMAN_RUBRIC_DIMENSIONS,
  type HumanCaseReview,
  type HumanCaseSummary,
  type HumanDimensionAverages,
  type HumanDimensionDisagreement,
  type HumanReviewReport,
  type HumanReviewSummary,
  type HumanRubricRating,
  type MoodRelevanceRubricDefinition,
  type SyntheticRubricExample,
} from './mood-rubric.types';

export const MOOD_RELEVANCE_RUBRIC_VERSION = '1.0.0';
export const DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD = 2;

export const MOOD_RELEVANCE_RUBRIC: MoodRelevanceRubricDefinition = {
  version: MOOD_RELEVANCE_RUBRIC_VERSION,
  datasetVersion: EVAL_DATASET_VERSION,
  scale: { min: 1, max: 5 },
  disagreementThreshold: DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD,
  dimensions: {
    moodFit: {
      id: 'moodFit',
      title: 'Mood Fit',
      question:
        'How accurately do the emotional tone, energy, and sonic texture match the requested mood?',
      anchors: [
        {
          score: 1,
          label: 'Off-mood',
          description:
            'Emotional tone and energy contradict the prompt; most tracks feel unrelated or opposite.',
        },
        {
          score: 2,
          label: 'Weak fit',
          description:
            'Only a minority of tracks reflect the requested mood; several tracks break the intended atmosphere.',
        },
        {
          score: 3,
          label: 'Partial fit',
          description:
            'Broadly adjacent to the mood, but uneven energy or noticeable outliers dilute the feeling.',
        },
        {
          score: 4,
          label: 'Strong fit',
          description:
            'Clear alignment with the requested mood across almost every track, with at most minor tonal drift.',
        },
        {
          score: 5,
          label: 'Spot-on mood',
          description:
            'Every track reinforces the exact emotional register, energy, and nuance asked for in the prompt.',
        },
      ],
    },
    activityFit: {
      id: 'activityFit',
      title: 'Activity Fit',
      question:
        'How well do tempo, vocal prominence, and pacing support the intended activity or context?',
      anchors: [
        {
          score: 1,
          label: 'Unusable for context',
          description:
            'Tempo, dynamics, or vocals actively disrupt the stated activity or social setting.',
        },
        {
          score: 2,
          label: 'Poor support',
          description:
            'Frequent pacing mismatches or distracting elements make the playlist awkward for the activity.',
        },
        {
          score: 3,
          label: 'Passable support',
          description:
            'Usable as background for the activity, though several tracks need skipping to stay in flow.',
        },
        {
          score: 4,
          label: 'Well suited',
          description:
            'Pacing, energy, and instrumentation support the activity smoothly with minimal friction.',
        },
        {
          score: 5,
          label: 'Tailored to context',
          description:
            'Tempo, vocal presence, and dynamics feel purpose-built for the exact activity from start to finish.',
        },
      ],
    },
    coherence: {
      id: 'coherence',
      title: 'Playlist Coherence',
      question:
        'How naturally do the tracks flow together as a curated playlist without jarring transitions?',
      anchors: [
        {
          score: 1,
          label: 'Disjointed',
          description:
            'Reads like an arbitrary shuffle of incompatible genres, eras, or production styles.',
        },
        {
          score: 2,
          label: 'Fragmented',
          description:
            'Small pockets of related tracks exist, but abrupt genre or energy jumps repeatedly break flow.',
        },
        {
          score: 3,
          label: 'Moderately cohesive',
          description:
            'Share a loose common thread, though a few outliers or uneven transitions stand out.',
        },
        {
          score: 4,
          label: 'Cohesive flow',
          description:
            'Consistent sonic palette and believable sequencing across the set with only subtle seams.',
        },
        {
          score: 5,
          label: 'Curated arc',
          description:
            'Seamless sonic identity, thoughtful variety, and natural track-to-track progression throughout.',
        },
      ],
    },
  },
};

const STRUCTURAL_TIE_METRICS_SUMMARY =
  'constraintCompliance=1.0000, resolutionRate=1.0000, noDuplicates=1.0000, previewCoverage=1.0000, llmBudget=1.0000, overallScore=1.0000 (llmCalls=1)';

export const MOOD_RELEVANCE_SYNTHETIC_EXAMPLES: readonly SyntheticRubricExample[] = [
  {
    id: 'focus-30min-high-relevance',
    datasetVersion: EVAL_DATASET_VERSION,
    caseId: 'duration-30min-focus-en',
    prompt: 'Give me 30 minutes of calm instrumental music to help me focus while studying.',
    language: 'en',
    variantLabel: 'high-relevance',
    pairGroupId: 'focus-30min-structural-tie',
    playlistTitle: 'Quiet Desk Instrumentals',
    sampleTracks: [
      'Nils Frahm — Says (Edit)',
      'Ólafur Arnalds — Near Light',
      'Brian Eno — An Ending (Ascent)',
      'Max Richter — Horizon Variations',
    ],
    structuralMetricsSummary: STRUCTURAL_TIE_METRICS_SUMMARY,
    expectedScores: { moodFit: 5, activityFit: 5, coherence: 5 },
    rationale:
      'Calm, vocal-free instrumental pieces sustain steady low-distraction focus and flow seamlessly across the 30-minute window.',
  },
  {
    id: 'focus-30min-low-relevance',
    datasetVersion: EVAL_DATASET_VERSION,
    caseId: 'duration-30min-focus-en',
    prompt: 'Give me 30 minutes of calm instrumental music to help me focus while studying.',
    language: 'en',
    variantLabel: 'low-relevance',
    pairGroupId: 'focus-30min-structural-tie',
    playlistTitle: 'High-Voltage Arena Anthems',
    sampleTracks: [
      'Rage Against the Machine — Bulls on Parade',
      'The Prodigy — Firestarter',
      'Slipknot — Duality',
      'Skrillex — Bangarang',
    ],
    structuralMetricsSummary: STRUCTURAL_TIE_METRICS_SUMMARY,
    expectedScores: { moodFit: 1, activityFit: 1, coherence: 2 },
    rationale:
      'Hits every technical constraint (30 min, 100% resolved, previews, no duplicates), yet aggressive vocals and high-impact drops directly contradict calm studying.',
  },
  {
    id: 'running-35min-mixed-relevance',
    datasetVersion: EVAL_DATASET_VERSION,
    caseId: 'both-10-tracks-35min-en',
    prompt: 'Pick exactly 10 upbeat pop songs lasting 35 minutes in total for my morning run.',
    language: 'en',
    variantLabel: 'mixed-relevance',
    playlistTitle: 'Morning Pop Mix',
    sampleTracks: [
      'Dua Lipa — Levitating',
      'Carly Rae Jepsen — Run Away with Me',
      'Adele — Easy on Me',
      'The Weeknd — Blinding Lights',
    ],
    structuralMetricsSummary:
      'constraintCompliance=1.0000, resolutionRate=1.0000, noDuplicates=1.0000, previewCoverage=1.0000, llmBudget=1.0000, overallScore=1.0000 (llmCalls=1)',
    expectedScores: { moodFit: 4, activityFit: 2, coherence: 3 },
    rationale:
      'Mostly upbeat pop tracks fit the mood, but slow piano ballads break running cadence and weaken overall sequencing.',
  },
  {
    id: 'rainy-melancholic-high-relevance-es',
    datasetVersion: EVAL_DATASET_VERSION,
    caseId: 'default-rainy-melancholic-es',
    prompt: 'Busco canciones melancólicas para mirar la lluvia desde la ventana.',
    language: 'es',
    variantLabel: 'high-relevance',
    playlistTitle: 'Ventana y Lluvia',
    sampleTracks: [
      'Natalia Lafourcade — Nunca Es Suficiente (Acústica)',
      'Jorge Drexler — Todo Se Transforma',
      'Silvana Estrada — Te Guardo',
      'Soda Stereo — Té para Tres',
    ],
    structuralMetricsSummary:
      'constraintCompliance=1.0000, resolutionRate=1.0000, noDuplicates=1.0000, previewCoverage=0.9167, llmBudget=1.0000, overallScore=0.9833 (llmCalls=1)',
    expectedScores: { moodFit: 5, activityFit: 4, coherence: 5 },
    rationale:
      'Intimate acoustic and indie Spanish-language tracks sustain a reflective rainy-day mood with cohesive vocal warmth and pacing.',
  },
];

const nonEmptyTrimmedString = z.string().trim().min(1);
const fingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/);
const ratingSchema: z.ZodType<HumanRubricRating> = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

const humanDimensionScoresSchema = z.strictObject({
  moodFit: ratingSchema,
  activityFit: ratingSchema,
  coherence: ratingSchema,
});

const humanCaseReviewSchema = z.object({
  caseId: nonEmptyTrimmedString,
  caseFingerprint: fingerprintSchema.optional(),
  reviewerId: nonEmptyTrimmedString,
  scores: humanDimensionScoresSchema,
  rationale: nonEmptyTrimmedString,
  disagreementNote: nonEmptyTrimmedString.optional(),
});

export const humanReviewReportSchema: z.ZodType<HumanReviewReport> = z.object({
  schemaVersion: z.literal(1),
  reviewId: nonEmptyTrimmedString,
  rubricVersion: nonEmptyTrimmedString,
  datasetVersion: nonEmptyTrimmedString,
  evalRunId: nonEmptyTrimmedString,
  reviewedAt: z.iso.datetime({ offset: true }),
  tag: nonEmptyTrimmedString.optional(),
  notes: nonEmptyTrimmedString.optional(),
  reviews: z
    .array(humanCaseReviewSchema)
    .min(1)
    .superRefine((reviews, ctx) => {
      const seenPairs = new Set<string>();
      const seenFingerprints = new Map<string, string>();

      for (let index = 0; index < reviews.length; index++) {
        const review = reviews[index];
        if (!review) continue;

        const pairKey = `${review.caseId}\0${review.reviewerId}`;
        if (seenPairs.has(pairKey)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'reviewerId'],
            message: `Duplicate review for case "${review.caseId}" and reviewer "${review.reviewerId}".`,
          });
        } else {
          seenPairs.add(pairKey);
        }

        if (review.caseFingerprint !== undefined) {
          const existingFingerprint = seenFingerprints.get(review.caseId);
          if (existingFingerprint === undefined) {
            seenFingerprints.set(review.caseId, review.caseFingerprint);
          } else if (existingFingerprint !== review.caseFingerprint) {
            ctx.addIssue({
              code: 'custom',
              path: [index, 'caseFingerprint'],
              message: `Conflicting caseFingerprint for case "${review.caseId}".`,
            });
          }
        }
      }
    }),
});

export function parseHumanReviewReport(raw: unknown): HumanReviewReport {
  const result = humanReviewReportSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid human review report: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export interface SummarizeHumanReviewOptions {
  disagreementThreshold?: number; // entero en [1, 4], default 2
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function mean(values: readonly number[]): number {
  if (!values.length) return 0;
  return roundScore(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function resolveDisagreementThreshold(threshold?: number): number {
  const resolved = threshold ?? DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > 4) {
    throw new Error(
      `Invalid disagreementThreshold "${String(resolved)}": expected an integer between 1 and 4.`,
    );
  }
  return resolved;
}

function summarizeCaseReviews(
  caseId: string,
  caseReviews: readonly HumanCaseReview[],
  disagreementThreshold: number,
): HumanCaseSummary {
  const caseFingerprint = caseReviews.find(
    (review) => review.caseFingerprint !== undefined,
  )?.caseFingerprint;
  const reviewerIds = caseReviews.map((review) => review.reviewerId);

  const averageDimensions = {} as HumanDimensionAverages;
  const disagreements: HumanDimensionDisagreement[] = [];

  for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
    const scores: HumanRubricRating[] = [];
    const reviewerScores: Record<string, HumanRubricRating> = {};

    for (const review of caseReviews) {
      const rating = review.scores[dimension];
      scores.push(rating);
      reviewerScores[review.reviewerId] = rating;
    }

    averageDimensions[dimension] = mean(scores);

    const firstScore = scores[0];
    if (firstScore !== undefined) {
      let min = firstScore;
      let max = firstScore;
      for (const rating of scores) {
        if (rating < min) min = rating;
        if (rating > max) max = rating;
      }
      const spread = max - min;
      if (spread >= disagreementThreshold) {
        disagreements.push({ dimension, min, max, spread, reviewerScores });
      }
    }
  }

  const overallHumanScore = mean(
    HUMAN_RUBRIC_DIMENSIONS.map((dimension) => averageDimensions[dimension]),
  );
  const disagreementNotes = caseReviews.flatMap((review) =>
    review.disagreementNote !== undefined ? [review.disagreementNote] : [],
  );

  return {
    caseId,
    ...(caseFingerprint !== undefined ? { caseFingerprint } : {}),
    reviewCount: caseReviews.length,
    reviewerIds,
    averageDimensions,
    overallHumanScore,
    hasDisagreement: disagreements.length > 0,
    disagreements,
    disagreementNotes,
  };
}

export function summarizeHumanReviewReport(
  report: HumanReviewReport,
  options: SummarizeHumanReviewOptions = {},
): HumanReviewSummary {
  const disagreementThreshold = resolveDisagreementThreshold(options.disagreementThreshold);

  const reviewsByCase = new Map<string, HumanCaseReview[]>();
  const allReviewerIds = new Set<string>();

  for (const review of report.reviews) {
    allReviewerIds.add(review.reviewerId);
    const existing = reviewsByCase.get(review.caseId);
    if (existing) {
      existing.push(review);
    } else {
      reviewsByCase.set(review.caseId, [review]);
    }
  }

  const cases: HumanCaseSummary[] = [];
  for (const [caseId, caseReviews] of reviewsByCase) {
    cases.push(summarizeCaseReviews(caseId, caseReviews, disagreementThreshold));
  }

  const averageDimensions = {} as HumanDimensionAverages;
  for (const dimension of HUMAN_RUBRIC_DIMENSIONS) {
    averageDimensions[dimension] = mean(
      cases.map((caseSummary) => caseSummary.averageDimensions[dimension]),
    );
  }

  const overallHumanScore = mean(cases.map((caseSummary) => caseSummary.overallHumanScore));
  const disagreementCount = cases.reduce(
    (sum, caseSummary) => sum + caseSummary.disagreements.length,
    0,
  );

  return {
    reviewId: report.reviewId,
    rubricVersion: report.rubricVersion,
    datasetVersion: report.datasetVersion,
    evalRunId: report.evalRunId,
    reviewedCaseCount: cases.length,
    reviewEntryCount: report.reviews.length,
    reviewerIds: Array.from(allReviewerIds),
    disagreementThreshold,
    disagreementCount,
    averageDimensions,
    overallHumanScore,
    cases,
  };
}
