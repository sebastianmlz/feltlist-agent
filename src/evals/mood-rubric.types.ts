import type {
  CaseComparisonCompatibility,
  EvalComparisonReport,
  EvaluatorDelta,
} from './eval-compare';
import type { EvalLanguage } from './eval.types';

export const HUMAN_RUBRIC_DIMENSIONS = ['moodFit', 'activityFit', 'coherence'] as const;
export type HumanRubricDimension = (typeof HUMAN_RUBRIC_DIMENSIONS)[number];

export type HumanRubricRating = 1 | 2 | 3 | 4 | 5;
export type HumanDimensionScores = Record<HumanRubricDimension, HumanRubricRating>;
export type HumanDimensionAverages = Record<HumanRubricDimension, number>;

export interface RubricLevelAnchor {
  score: HumanRubricRating;
  label: string;
  description: string;
}

export interface RubricDimensionDefinition {
  id: HumanRubricDimension;
  title: string;
  question: string;
  anchors: readonly [
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
  ];
}

export interface MoodRelevanceRubricDefinition {
  version: string;
  datasetVersion: string;
  scale: { min: 1; max: 5 };
  disagreementThreshold: number;
  dimensions: Record<HumanRubricDimension, RubricDimensionDefinition>;
}

export interface SyntheticRubricExample {
  id: string;
  datasetVersion: string;
  caseId: string;
  prompt: string;
  language: EvalLanguage;
  variantLabel: 'high-relevance' | 'mixed-relevance' | 'low-relevance';
  pairGroupId?: string;
  playlistTitle: string;
  sampleTracks: readonly string[];
  structuralMetricsSummary: string;
  expectedScores: HumanDimensionScores;
  rationale: string;
}

export interface HumanCaseReview {
  caseId: string;
  caseFingerprint?: string;
  reviewerId: string;
  scores: HumanDimensionScores;
  rationale: string;
  disagreementNote?: string;
}

export interface HumanReviewReport {
  schemaVersion: 1;
  reviewId: string;
  rubricVersion: string;
  datasetVersion: string;
  evalRunId: string;
  reviewedAt: string; // ISO-8601 con offset
  tag?: string;
  notes?: string;
  reviews: HumanCaseReview[];
}

export interface HumanDimensionDisagreement {
  dimension: HumanRubricDimension;
  min: HumanRubricRating;
  max: HumanRubricRating;
  spread: number;
  reviewerScores: Record<string, HumanRubricRating>;
}

export interface HumanCaseSummary {
  caseId: string;
  caseFingerprint?: string;
  reviewCount: number;
  reviewerIds: string[];
  averageDimensions: HumanDimensionAverages;
  overallHumanScore: number; // [1, 5], redondeado a 4 decimales
  hasDisagreement: boolean;
  disagreements: HumanDimensionDisagreement[];
  disagreementNotes: string[];
}

export interface HumanReviewSummary {
  reviewId: string;
  rubricVersion: string;
  datasetVersion: string;
  evalRunId: string;
  reviewedCaseCount: number;
  reviewEntryCount: number;
  reviewerIds: string[];
  disagreementThreshold: number;
  disagreementCount: number;
  averageDimensions: HumanDimensionAverages;
  overallHumanScore: number; // [1, 5], redondeado a 4 decimales
  cases: HumanCaseSummary[];
}

export type HumanComparisonWarningCode =
  | 'dataset_version_mismatch'
  | 'rubric_version_mismatch'
  | 'case_definition_changed'
  | 'missing_fingerprint_version_mismatch'
  | 'missing_fingerprint'
  | 'no_common_cases'
  | 'no_compatible_cases'
  | 'eval_run_id_mismatch'
  | 'human_dataset_version_mismatch'
  | 'human_case_missing_in_technical'
  | 'human_case_fingerprint_mismatch';

export interface HumanComparisonWarning {
  code: HumanComparisonWarningCode;
  message: string;
  caseIds?: string[];
}

export interface HumanCaseComparison {
  caseId: string;
  compatibility: CaseComparisonCompatibility;
  includedInAverage: boolean;
  baselineFingerprint?: string;
  candidateFingerprint?: string;
  baselineReviewCount: number;
  candidateReviewCount: number;
  baselineHasDisagreement: boolean;
  candidateHasDisagreement: boolean;
  overallHuman: EvaluatorDelta;
  dimensions: Record<HumanRubricDimension, EvaluatorDelta>;
}

export interface HumanReviewComparisonReport {
  datasetVersionMismatch: boolean;
  rubricVersionMismatch: boolean;
  compatibleCaseCount: number;
  incompatibleCaseIds: string[];
  includedIncompatibleInAverage: boolean;
  warnings: HumanComparisonWarning[];
  baseline: Pick<
    HumanReviewReport,
    'reviewId' | 'reviewedAt' | 'rubricVersion' | 'datasetVersion' | 'evalRunId' | 'tag'
  > & { disagreementCount: number };
  candidate: Pick<
    HumanReviewReport,
    'reviewId' | 'reviewedAt' | 'rubricVersion' | 'datasetVersion' | 'evalRunId' | 'tag'
  > & { disagreementCount: number };
  overallHuman: EvaluatorDelta;
  dimensions: Record<HumanRubricDimension, EvaluatorDelta>;
  cases: HumanCaseComparison[];
  onlyInBaseline: string[];
  onlyInCandidate: string[];
}

export interface SideBySideEvalComparisonReport {
  technical: EvalComparisonReport;
  human: HumanReviewComparisonReport;
  linkageWarnings: HumanComparisonWarning[];
  structuralTieRelevanceDiffCaseIds: string[];
}
