import { z } from 'zod';
import {
  EVALUATOR_NAMES,
  type EvalCaseResult,
  type EvalRunReport,
  type EvaluatorName,
} from './eval.types';
import { aggregateEvalScores } from './evaluators';

export interface EvaluatorDelta {
  baseline: number;
  candidate: number;
  delta: number; // candidate - baseline, redondeado a 4 decimales
}

export interface CompareEvalReportsOptions {
  includeIncompatible?: boolean;
}

export type CaseComparisonCompatibility = 'compatible' | 'modified' | 'unverified';

export interface EvalComparisonWarning {
  code:
    | 'dataset_version_mismatch'
    | 'case_definition_changed'
    | 'missing_fingerprint_version_mismatch'
    | 'missing_fingerprint'
    | 'no_common_cases'
    | 'no_compatible_cases';
  message: string;
  caseIds?: string[];
}

export interface CaseComparison {
  caseId: string;
  compatibility: CaseComparisonCompatibility;
  includedInAverage: boolean;
  baselineFingerprint?: string;
  candidateFingerprint?: string;
  baselineStatus: 'ok' | 'error';
  candidateStatus: 'ok' | 'error';
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
}

export interface EvalComparisonReport {
  datasetVersionMismatch: boolean;
  compatibleCaseCount: number;
  incompatibleCaseIds: string[];
  includedIncompatibleInAverage: boolean;
  warnings: EvalComparisonWarning[];
  baseline: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  candidate: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
  cases: CaseComparison[];
  onlyInBaseline: string[];
  onlyInCandidate: string[];
}

const score = z.number().min(0).max(1);
const count = z.int().nonnegative();
const evaluator = z.enum(EVALUATOR_NAMES);
const caseSchema = z.object({
  caseId: z.string().min(1),
  caseFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  prompt: z.string().min(1),
  language: z.enum(['en', 'es']),
  status: z.enum(['ok', 'error']),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  latencyMs: z.number().nonnegative(),
  metrics: z.object({
    llmCalls: count.nullable(),
    retryCount: count,
    proposedCount: count,
    resolvedCount: count,
    trackCount: count,
    totalDurationSec: count,
    fallbackUsedCount: count,
  }),
  scores: z.record(evaluator, z.object({ score, passed: z.boolean(), details: z.string() })),
  overallScore: score,
});

export const evalReportSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  timestamp: z.iso.datetime({ offset: true }),
  datasetVersion: z.string().min(1),
  model: z.string().min(1),
  tag: z.string().optional(),
  tracingEnabled: z.boolean(),
  langsmithProject: z.string().optional(),
  caseCount: count,
  successCount: count,
  errorCount: count,
  totalLlmCalls: count.nullable(),
  unknownLlmCallCases: count.default(0),
  deadlineMode: z.enum(['enforced', 'unlimited']).optional(),
  requestTimeoutMs: z.int().min(1).max(2_147_483_647).nullable().optional(),
  averageScores: z.record(evaluator, score),
  overallScore: score,
  cases: z
    .array(caseSchema)
    .refine(
      (cases) => new Set(cases.map((c) => c.caseId)).size === cases.length,
      'Duplicate case IDs',
    ),
});

export function parseEvalReport(raw: unknown): EvalRunReport {
  const result = evalReportSchema.safeParse(raw);
  if (!result.success) throw new Error(`Invalid eval report: ${z.prettifyError(result.error)}`);
  return result.data;
}

function metadata({ runId, timestamp, model, tag, datasetVersion }: EvalRunReport) {
  return { runId, timestamp, model, tag, datasetVersion };
}

function difference(baseline: number, candidate: number): EvaluatorDelta {
  return { baseline, candidate, delta: Math.round((candidate - baseline) * 10_000) / 10_000 };
}

function compareEvaluators(
  compare: (name: EvaluatorName) => EvaluatorDelta,
): Record<EvaluatorName, EvaluatorDelta> {
  return {
    constraintCompliance: compare('constraintCompliance'),
    resolutionRate: compare('resolutionRate'),
    noDuplicates: compare('noDuplicates'),
    previewCoverage: compare('previewCoverage'),
    llmBudget: compare('llmBudget'),
  };
}

function classifyCase(
  a: EvalCaseResult,
  b: EvalCaseResult,
  versionMismatch: boolean,
): CaseComparisonCompatibility {
  if (a.prompt !== b.prompt || a.language !== b.language) return 'modified';
  if (a.caseFingerprint && b.caseFingerprint) {
    return a.caseFingerprint === b.caseFingerprint ? 'compatible' : 'modified';
  }
  return versionMismatch || a.caseFingerprint !== b.caseFingerprint ? 'unverified' : 'compatible';
}

function comparisonWarnings(
  cases: CaseComparison[],
  versionMismatch: boolean,
): EvalComparisonWarning[] {
  const warnings: EvalComparisonWarning[] = [];
  if (versionMismatch) {
    warnings.push({ code: 'dataset_version_mismatch', message: 'Dataset versions differ.' });
  }
  const modified = cases.filter((c) => c.compatibility === 'modified').map((c) => c.caseId);
  const unverified = cases.filter((c) => c.compatibility === 'unverified').map((c) => c.caseId);
  if (modified.length) {
    warnings.push({
      code: 'case_definition_changed',
      message: 'Case definitions changed.',
      caseIds: modified,
    });
  }
  if (unverified.length) {
    warnings.push({
      code: versionMismatch ? 'missing_fingerprint_version_mismatch' : 'missing_fingerprint',
      message: 'Missing fingerprints prevent verification of case definitions.',
      caseIds: unverified,
    });
  }
  if (!cases.length) {
    warnings.push({ code: 'no_common_cases', message: 'No common cases.' });
  } else if (!cases.some((c) => c.includedInAverage)) {
    warnings.push({ code: 'no_compatible_cases', message: 'No compatible cases to average.' });
  }
  return warnings;
}

export function compareEvalReports(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
  { includeIncompatible = false }: CompareEvalReportsOptions = {},
): EvalComparisonReport {
  const datasetVersionMismatch = baseline.datasetVersion !== candidate.datasetVersion;
  const incompatibleCaseIds: string[] = [];
  const unmatched = new Map(candidate.cases.map((c) => [c.caseId, c]));
  const onlyInBaseline: string[] = [];
  const commonLeft: EvalRunReport['cases'] = [];
  const commonRight: EvalRunReport['cases'] = [];
  const cases: CaseComparison[] = [];
  for (const a of baseline.cases) {
    const { caseId } = a;
    const b = unmatched.get(caseId);
    if (!b) {
      onlyInBaseline.push(caseId);
      continue;
    }
    unmatched.delete(caseId);
    const compatibility = classifyCase(a, b, datasetVersionMismatch);
    const includedInAverage = compatibility === 'compatible' || includeIncompatible;
    if (compatibility !== 'compatible') incompatibleCaseIds.push(caseId);
    if (includedInAverage) {
      commonLeft.push(a);
      commonRight.push(b);
    }
    cases.push({
      caseId,
      compatibility,
      includedInAverage,
      baselineFingerprint: a.caseFingerprint,
      candidateFingerprint: b.caseFingerprint,
      baselineStatus: a.status,
      candidateStatus: b.status,
      overall: difference(a.overallScore, b.overallScore),
      evaluators: compareEvaluators((name) =>
        difference(a.scores[name].score, b.scores[name].score),
      ),
    });
  }
  const before = aggregateEvalScores(commonLeft);
  const after = aggregateEvalScores(commonRight);
  return {
    baseline: metadata(baseline),
    candidate: metadata(candidate),
    datasetVersionMismatch,
    compatibleCaseCount: cases.length - incompatibleCaseIds.length,
    incompatibleCaseIds,
    includedIncompatibleInAverage: includeIncompatible && incompatibleCaseIds.length > 0,
    warnings: comparisonWarnings(cases, datasetVersionMismatch),
    overall: difference(before.overallScore, after.overallScore),
    evaluators: compareEvaluators((name) =>
      difference(before.averageScores[name], after.averageScores[name]),
    ),
    cases,
    onlyInBaseline,
    onlyInCandidate: [...unmatched.keys()],
  };
}

function formatRun(run: EvalComparisonReport['baseline']): string {
  return `${run.runId} | model=${run.model} | tag=${run.tag ?? '-'} | datasetVersion=${run.datasetVersion} | ${run.timestamp}`;
}

function formatScores({
  overall,
  evaluators,
}: Pick<CaseComparison, 'overall' | 'evaluators'>): string[] {
  const row = (name: string, { baseline, candidate, delta }: EvaluatorDelta) =>
    `  ${name.padEnd(20)} ${baseline.toFixed(4)} -> ${candidate.toFixed(4)} (${delta > 0 ? '+' : ''}${delta.toFixed(4)})`;
  return [row('overall', overall), ...EVALUATOR_NAMES.map((name) => row(name, evaluators[name]))];
}

export function formatComparisonReport(comparison: EvalComparisonReport): string {
  const lines = [
    `Baseline: ${formatRun(comparison.baseline)}`,
    `Candidate: ${formatRun(comparison.candidate)}`,
    `Only in baseline: ${comparison.onlyInBaseline.join(', ') || '-'}`,
    `Only in candidate: ${comparison.onlyInCandidate.join(', ') || '-'}`,
    `Common cases: ${comparison.cases.length}`,
    `Compatible cases: ${comparison.compatibleCaseCount}/${comparison.cases.length}`,
  ];
  for (const { code, message, caseIds } of comparison.warnings) {
    lines.push(`Warning [${code}]: ${message}${caseIds ? ' ' + caseIds.join(', ') : ''}`);
  }
  if (comparison.includedIncompatibleInAverage)
    lines.push('Incompatible cases included in the average.');
  if (comparison.cases.some((c) => c.includedInAverage)) lines.push(...formatScores(comparison));
  for (const result of comparison.cases) {
    const label =
      result.compatibility === 'compatible'
        ? ''
        : ` [${result.compatibility} - ${result.includedInAverage ? 'included' : 'excluded'}]`;
    lines.push(
      `${result.caseId}${label} (${result.baselineStatus} -> ${result.candidateStatus})`,
      ...formatScores(result),
    );
  }
  return lines.join('\n');
}
