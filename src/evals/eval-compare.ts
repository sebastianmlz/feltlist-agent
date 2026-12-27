import { z } from 'zod';
import { EVALUATOR_NAMES, type EvalRunReport, type EvaluatorName } from './eval.types';
import { aggregateEvalScores } from './evaluators';

export interface EvaluatorDelta {
  baseline: number;
  candidate: number;
  delta: number; // candidate - baseline, redondeado a 4 decimales
}

export interface CaseComparison {
  caseId: string;
  baselineStatus: 'ok' | 'error';
  candidateStatus: 'ok' | 'error';
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
}

export interface EvalComparisonReport {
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
  totalLlmCalls: count,
  unknownLlmCallCases: count.optional(),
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

export function compareEvalReports(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
): EvalComparisonReport {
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
    commonLeft.push(a);
    commonRight.push(b);
    cases.push({
      caseId,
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
  ];
  if (comparison.cases.length) lines.push(...formatScores(comparison));
  for (const result of comparison.cases) {
    lines.push(
      `${result.caseId} (${result.baselineStatus} -> ${result.candidateStatus})`,
      ...formatScores(result),
    );
  }
  return lines.join('\n');
}
