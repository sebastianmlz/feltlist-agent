import {
  compareEvalReports,
  formatComparisonReport,
  type CaseComparisonCompatibility,
  type EvaluatorDelta,
} from './eval-compare';
import { EVALUATOR_NAMES, type EvalRunReport } from './eval.types';
import { summarizeHumanReviewReport } from './mood-rubric';
import {
  HUMAN_RUBRIC_DIMENSIONS,
  type HumanCaseComparison,
  type HumanCaseSummary,
  type HumanComparisonWarning,
  type HumanReviewComparisonReport,
  type HumanReviewReport,
  type HumanRubricDimension,
  type SideBySideEvalComparisonReport,
} from './mood-rubric.types';

export interface CompareHumanReviewsOptions {
  includeIncompatible?: boolean;
  disagreementThreshold?: number;
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function mean(values: readonly number[]): number {
  if (!values.length) return 0;
  return roundScore(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function difference(baseline: number, candidate: number): EvaluatorDelta {
  return { baseline, candidate, delta: roundScore(candidate - baseline) };
}

function compareDimensions(
  compare: (dimension: HumanRubricDimension) => EvaluatorDelta,
): Record<HumanRubricDimension, EvaluatorDelta> {
  return {
    moodFit: compare('moodFit'),
    activityFit: compare('activityFit'),
    coherence: compare('coherence'),
  };
}

function humanMetadata(
  report: HumanReviewReport,
  disagreementCount: number,
): HumanReviewComparisonReport['baseline'] {
  return {
    reviewId: report.reviewId,
    reviewedAt: report.reviewedAt,
    rubricVersion: report.rubricVersion,
    datasetVersion: report.datasetVersion,
    evalRunId: report.evalRunId,
    ...(report.tag !== undefined ? { tag: report.tag } : {}),
    disagreementCount,
  };
}

function classifyHumanCase(
  baseline: HumanCaseSummary,
  candidate: HumanCaseSummary,
  datasetVersionMismatch: boolean,
): CaseComparisonCompatibility {
  if (baseline.caseFingerprint && candidate.caseFingerprint) {
    return baseline.caseFingerprint === candidate.caseFingerprint ? 'compatible' : 'modified';
  }
  return datasetVersionMismatch || baseline.caseFingerprint !== candidate.caseFingerprint
    ? 'unverified'
    : 'compatible';
}

function humanComparisonWarnings(
  cases: readonly HumanCaseComparison[],
  datasetVersionMismatch: boolean,
  rubricVersionMismatch: boolean,
): HumanComparisonWarning[] {
  const warnings: HumanComparisonWarning[] = [];
  if (datasetVersionMismatch) {
    warnings.push({ code: 'dataset_version_mismatch', message: 'Dataset versions differ.' });
  }
  if (rubricVersionMismatch) {
    warnings.push({ code: 'rubric_version_mismatch', message: 'Rubric versions differ.' });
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
      code: datasetVersionMismatch ? 'missing_fingerprint_version_mismatch' : 'missing_fingerprint',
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

export function compareHumanReviewReports(
  baseline: HumanReviewReport,
  candidate: HumanReviewReport,
  { includeIncompatible = false, disagreementThreshold }: CompareHumanReviewsOptions = {},
): HumanReviewComparisonReport {
  const baselineSummary = summarizeHumanReviewReport(baseline, { disagreementThreshold });
  const candidateSummary = summarizeHumanReviewReport(candidate, { disagreementThreshold });

  const datasetVersionMismatch = baseline.datasetVersion !== candidate.datasetVersion;
  const rubricVersionMismatch = baseline.rubricVersion !== candidate.rubricVersion;

  const unmatched = new Map(candidateSummary.cases.map((c) => [c.caseId, c]));
  const onlyInBaseline: string[] = [];
  const incompatibleCaseIds: string[] = [];
  const includedLeft: HumanCaseSummary[] = [];
  const includedRight: HumanCaseSummary[] = [];
  const cases: HumanCaseComparison[] = [];

  for (const baseCase of baselineSummary.cases) {
    const { caseId } = baseCase;
    const candCase = unmatched.get(caseId);
    if (!candCase) {
      onlyInBaseline.push(caseId);
      continue;
    }
    unmatched.delete(caseId);

    const compatibility = classifyHumanCase(baseCase, candCase, datasetVersionMismatch);
    const includedInAverage = compatibility === 'compatible' || includeIncompatible;
    if (compatibility !== 'compatible') incompatibleCaseIds.push(caseId);
    if (includedInAverage) {
      includedLeft.push(baseCase);
      includedRight.push(candCase);
    }

    cases.push({
      caseId,
      compatibility,
      includedInAverage,
      ...(baseCase.caseFingerprint !== undefined
        ? { baselineFingerprint: baseCase.caseFingerprint }
        : {}),
      ...(candCase.caseFingerprint !== undefined
        ? { candidateFingerprint: candCase.caseFingerprint }
        : {}),
      baselineReviewCount: baseCase.reviewCount,
      candidateReviewCount: candCase.reviewCount,
      baselineHasDisagreement: baseCase.hasDisagreement,
      candidateHasDisagreement: candCase.hasDisagreement,
      overallHuman: difference(baseCase.overallHumanScore, candCase.overallHumanScore),
      dimensions: compareDimensions((dimension) =>
        difference(baseCase.averageDimensions[dimension], candCase.averageDimensions[dimension]),
      ),
    });
  }

  return {
    datasetVersionMismatch,
    rubricVersionMismatch,
    compatibleCaseCount: cases.length - incompatibleCaseIds.length,
    incompatibleCaseIds,
    includedIncompatibleInAverage: includeIncompatible && incompatibleCaseIds.length > 0,
    warnings: humanComparisonWarnings(cases, datasetVersionMismatch, rubricVersionMismatch),
    baseline: humanMetadata(baseline, baselineSummary.disagreementCount),
    candidate: humanMetadata(candidate, candidateSummary.disagreementCount),
    overallHuman: difference(
      mean(includedLeft.map((c) => c.overallHumanScore)),
      mean(includedRight.map((c) => c.overallHumanScore)),
    ),
    dimensions: compareDimensions((dimension) =>
      difference(
        mean(includedLeft.map((c) => c.averageDimensions[dimension])),
        mean(includedRight.map((c) => c.averageDimensions[dimension])),
      ),
    ),
    cases,
    onlyInBaseline,
    onlyInCandidate: [...unmatched.keys()],
  };
}

function collectLinkageWarnings(
  baseline: { technical: EvalRunReport; human: HumanReviewReport },
  candidate: { technical: EvalRunReport; human: HumanReviewReport },
): HumanComparisonWarning[] {
  const warnings: HumanComparisonWarning[] = [];
  const pairs: readonly [string, { technical: EvalRunReport; human: HumanReviewReport }][] = [
    ['Baseline', baseline],
    ['Candidate', candidate],
  ];

  for (const [label, pair] of pairs) {
    if (pair.human.evalRunId !== pair.technical.runId) {
      warnings.push({
        code: 'eval_run_id_mismatch',
        message: `${label} human review evalRunId (${pair.human.evalRunId}) does not match technical runId (${pair.technical.runId}).`,
      });
    }
    if (pair.human.datasetVersion !== pair.technical.datasetVersion) {
      warnings.push({
        code: 'human_dataset_version_mismatch',
        message: `${label} human review datasetVersion (${pair.human.datasetVersion}) does not match technical datasetVersion (${pair.technical.datasetVersion}).`,
      });
    }

    const techCasesById = new Map(pair.technical.cases.map((c) => [c.caseId, c]));
    const missingInTechnical = new Set<string>();
    const fingerprintMismatch = new Set<string>();

    for (const review of pair.human.reviews) {
      const techCase = techCasesById.get(review.caseId);
      if (!techCase) {
        missingInTechnical.add(review.caseId);
        continue;
      }
      if (
        review.caseFingerprint !== undefined &&
        techCase.caseFingerprint !== undefined &&
        review.caseFingerprint !== techCase.caseFingerprint
      ) {
        fingerprintMismatch.add(review.caseId);
      }
    }

    if (missingInTechnical.size > 0) {
      warnings.push({
        code: 'human_case_missing_in_technical',
        message: `${label} human review contains cases missing from the technical report.`,
        caseIds: [...missingInTechnical],
      });
    }
    if (fingerprintMismatch.size > 0) {
      warnings.push({
        code: 'human_case_fingerprint_mismatch',
        message: `${label} human review case fingerprints do not match the technical report.`,
        caseIds: [...fingerprintMismatch],
      });
    }
  }

  return warnings;
}

export function compareTechnicalAndHumanReports(
  baseline: { technical: EvalRunReport; human: HumanReviewReport },
  candidate: { technical: EvalRunReport; human: HumanReviewReport },
  options: CompareHumanReviewsOptions = {},
): SideBySideEvalComparisonReport {
  const technical = compareEvalReports(baseline.technical, candidate.technical, {
    includeIncompatible: options.includeIncompatible,
  });
  const human = compareHumanReviewReports(baseline.human, candidate.human, options);
  const linkageWarnings = collectLinkageWarnings(baseline, candidate);

  const humanByCaseId = new Map(human.cases.map((c) => [c.caseId, c]));
  const structuralTieRelevanceDiffCaseIds: string[] = [];

  for (const techCase of technical.cases) {
    if (!techCase.includedInAverage) continue;
    const humanCase = humanByCaseId.get(techCase.caseId);
    if (!humanCase?.includedInAverage) continue;

    const isStructuralTie =
      techCase.overall.delta === 0 &&
      EVALUATOR_NAMES.every((name) => techCase.evaluators[name].delta === 0);

    if (isStructuralTie && humanCase.overallHuman.delta !== 0) {
      structuralTieRelevanceDiffCaseIds.push(techCase.caseId);
    }
  }

  return {
    technical,
    human,
    linkageWarnings,
    structuralTieRelevanceDiffCaseIds,
  };
}

function formatHumanRun(run: HumanReviewComparisonReport['baseline']): string {
  return `${run.reviewId} | evalRunId=${run.evalRunId} | rubric=${run.rubricVersion} | tag=${run.tag ?? '-'} | datasetVersion=${run.datasetVersion} | disagreements=${run.disagreementCount} | ${run.reviewedAt}`;
}

function formatDeltaRow(name: string, { baseline, candidate, delta }: EvaluatorDelta): string {
  return `  ${name.padEnd(20)} ${baseline.toFixed(4)} -> ${candidate.toFixed(4)} (${delta > 0 ? '+' : ''}${delta.toFixed(4)})`;
}

function formatHumanScores({
  overallHuman,
  dimensions,
}: Pick<HumanCaseComparison, 'overallHuman' | 'dimensions'>): string[] {
  return [
    formatDeltaRow('overallHuman', overallHuman),
    ...HUMAN_RUBRIC_DIMENSIONS.map((dimension) => formatDeltaRow(dimension, dimensions[dimension])),
  ];
}

function formatWarningLine({ code, message, caseIds }: HumanComparisonWarning): string {
  return `Warning [${code}]: ${message}${caseIds ? ' ' + caseIds.join(', ') : ''}`;
}

export function formatHumanReviewComparisonReport(comparison: HumanReviewComparisonReport): string {
  const lines = [
    `Baseline: ${formatHumanRun(comparison.baseline)}`,
    `Candidate: ${formatHumanRun(comparison.candidate)}`,
    `Only in baseline: ${comparison.onlyInBaseline.join(', ') || '-'}`,
    `Only in candidate: ${comparison.onlyInCandidate.join(', ') || '-'}`,
    `Common cases: ${comparison.cases.length}`,
    `Compatible cases: ${comparison.compatibleCaseCount}/${comparison.cases.length}`,
  ];

  for (const warning of comparison.warnings) {
    lines.push(formatWarningLine(warning));
  }

  if (comparison.includedIncompatibleInAverage) {
    lines.push('Incompatible cases included in the average.');
  }
  if (comparison.cases.some((c) => c.includedInAverage)) {
    lines.push(...formatHumanScores(comparison));
  }

  for (const result of comparison.cases) {
    const label =
      result.compatibility === 'compatible'
        ? ''
        : ` [${result.compatibility} - ${result.includedInAverage ? 'included' : 'excluded'}]`;
    lines.push(
      `${result.caseId}${label} (reviews: ${result.baselineReviewCount} -> ${result.candidateReviewCount})`,
      ...formatHumanScores(result),
    );
  }

  return lines.join('\n');
}

export function formatSideBySideComparisonReport(
  comparison: SideBySideEvalComparisonReport,
): string {
  const sections = [
    '=== Technical Evaluation (0..1) ===',
    formatComparisonReport(comparison.technical),
    '',
    '=== Human Mood Relevance (1..5) ===',
    formatHumanReviewComparisonReport(comparison.human),
  ];

  if (comparison.linkageWarnings.length > 0) {
    sections.push(
      '',
      'Linkage warnings:',
      ...comparison.linkageWarnings.map((warning) => `  ${formatWarningLine(warning)}`),
    );
  }

  if (comparison.structuralTieRelevanceDiffCaseIds.length > 0) {
    sections.push(
      '',
      `Structural-tie / relevance-divergence cases: ${comparison.structuralTieRelevanceDiffCaseIds.join(', ')}`,
    );
  }

  return sections.join('\n');
}
