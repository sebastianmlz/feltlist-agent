export const EVALUATOR_NAMES = [
  'constraintCompliance',
  'resolutionRate',
  'noDuplicates',
  'previewCoverage',
  'llmBudget',
] as const;

export type EvaluatorName = (typeof EVALUATOR_NAMES)[number];
export type EvalLanguage = 'es' | 'en';

export interface PlaylistEvalExpected {
  targetDurationSec?: number;
  targetTrackCount?: number;
  defaultTrackRange?: boolean;
  allowExplicit?: boolean;
  excludedArtists?: readonly string[];
  seedArtists?: readonly string[];
}

export interface PlaylistEvalCase {
  id: string;
  description: string;
  prompt: string;
  language: EvalLanguage;
  moodTags: readonly string[];
  expected: PlaylistEvalExpected;
}

export interface EvaluatorScore {
  score: number; // [0, 1], redondeado a 4 decimales
  passed: boolean;
  details: string;
}

export type CaseEvaluatorScores = Record<EvaluatorName, EvaluatorScore>;

export interface EvalCaseResult {
  caseId: string;
  caseFingerprint?: string;
  prompt: string;
  language: EvalLanguage;
  status: 'ok' | 'error';
  errorCode?: string;
  errorMessage?: string;
  latencyMs: number;
  metrics: {
    llmCalls: number | null;
    retryCount: number;
    proposedCount: number;
    resolvedCount: number;
    trackCount: number;
    totalDurationSec: number;
    fallbackUsedCount: number;
  };
  scores: CaseEvaluatorScores;
  overallScore: number;
}

export type EvaluatorSummaryScores = Record<EvaluatorName, number>;

export interface EvalRunReport {
  schemaVersion: 1;
  runId: string;
  timestamp: string; // ISO-8601
  datasetVersion: string;
  model: string;
  tag?: string;
  tracingEnabled: boolean;
  langsmithProject?: string;
  caseCount: number;
  successCount: number;
  errorCount: number;
  totalLlmCalls: number | null;
  unknownLlmCallCases?: number;
  deadlineMode?: 'enforced' | 'unlimited';
  requestTimeoutMs?: number | null;
  averageScores: EvaluatorSummaryScores;
  overallScore: number;
  cases: EvalCaseResult[];
}
