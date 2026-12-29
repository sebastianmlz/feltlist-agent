import 'reflect-metadata';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { GeminiBudgetService } from '@/agent/gemini-budget.service';
import { LLM_PROVIDER_TOKEN, type LlmProvider } from '@/agent/llm.types';
import { PlaylistGraphRunner } from '@/agent/playlist.graph';
import { AppModule } from '@/app.module';
import { CatalogService } from '@/catalog';
import { PIPELINE_METRICS_TOKEN, type PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import { AppConfigService } from '@/config';
import { compareEvalReports, formatComparisonReport } from './eval-compare';
import { readEvalReport, runCli } from './eval-compare.cli';
import {
  createTrackingLlmProvider,
  DEFAULT_EVAL_DELAY_MS,
  runPlaylistEvalSuite,
} from './eval-runner';
import { EVALUATOR_NAMES, type EvalRunReport } from './eval.types';

function parseInteger(flag: string, value: string, min: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error(`${flag} requires an integer >= ${min}`);
  }
  return number;
}

export function parseEvalCliArgs(argv: readonly string[]) {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      case: { type: 'string' },
      limit: { type: 'string' },
      'delay-ms': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'no-timeout': { type: 'boolean' },
      tag: { type: 'string' },
      out: { type: 'string' },
      baseline: { type: 'string' },
    },
  });
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim())
      throw new Error(`--${name} requires a non-empty value`);
  }
  if (values['no-timeout'] && values['timeout-ms'] !== undefined) {
    throw new Error('--timeout-ms and --no-timeout are mutually exclusive');
  }
  let requestTimeoutMs: number | null | undefined;
  if (values['no-timeout']) requestTimeoutMs = null;
  if (values['timeout-ms'] !== undefined) {
    requestTimeoutMs = parseInteger('--timeout-ms', values['timeout-ms'], 1000);
    if (requestTimeoutMs > 2_147_483_647) throw new Error('--timeout-ms must be <= 2147483647');
  }
  const delayMs = values['delay-ms']
    ? parseInteger('--delay-ms', values['delay-ms'], 0)
    : DEFAULT_EVAL_DELAY_MS;
  // Node reduce a 1 ms las pausas que exceden el rango de un entero de 32 bits.
  if (delayMs > 2_147_483_647) throw new Error('--delay-ms must be <= 2147483647');
  return {
    caseId: values.case,
    limit: values.limit ? parseInteger('--limit', values.limit, 1) : undefined,
    delayMs,
    requestTimeoutMs,
    tag: values.tag,
    outPath: values.out,
    baselinePath: values.baseline,
  };
}

export function formatEvalSummary(report: EvalRunReport): string {
  const unknown = report.unknownLlmCallCases ?? 0;
  const suffix = unknown > 0 ? ` (+${unknown} unknown)` : '';
  const row = (name: string, score: number) => `  ${name.padEnd(20)} ${score.toFixed(4)}`;
  return [
    `Run: ${report.runId} | ${report.timestamp}`,
    `Model: ${report.model} | tag=${report.tag ?? '-'} | datasetVersion=${report.datasetVersion}`,
    ...(report.requestTimeoutMs === undefined
      ? []
      : [
          `Deadline: ${report.requestTimeoutMs === null ? 'unlimited' : `${report.requestTimeoutMs}ms`}`,
        ]),
    `Cases: ${report.caseCount} | errors: ${report.errorCount} | LLM calls: ${report.totalLlmCalls ?? 'unknown'}${suffix}`,
    ...EVALUATOR_NAMES.map((name) => row(name, report.averageScores[name])),
    row('overall', report.overallScore),
    ...report.cases.map(({ caseId, status, overallScore, errorCode, errorMessage }) =>
      [caseId, status, overallScore.toFixed(4), errorCode, errorMessage]
        .filter(Boolean)
        .join(' | '),
    ),
  ].join('\n');
}

export function resolveEvalExitCode(
  report: Pick<EvalRunReport, 'caseCount' | 'successCount'>,
): 0 | 1 {
  return report.caseCount > 0 && report.successCount === 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const { outPath, baselinePath, requestTimeoutMs, ...options } = parseEvalCliArgs(
    process.argv.slice(2),
  );
  const baseline = baselinePath ? readEvalReport(baselinePath) : undefined;
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    const config = app.get(AppConfigService);
    if (!config.geminiApiKey.length)
      throw new Error('GEMINI_API_KEY is required for playlist evals');
    const tracked = createTrackingLlmProvider(app.get<LlmProvider>(LLM_PROVIDER_TOKEN));
    const runner = new PlaylistGraphRunner(
      tracked.provider,
      app.get(CatalogService),
      undefined,
      app.get<PipelineMetricsRecorder>(PIPELINE_METRICS_TOKEN, { strict: false }),
      app.get(GeminiBudgetService, { strict: false }),
    );
    const report = await runPlaylistEvalSuite(runner, {
      ...options,
      requestTimeoutMs: requestTimeoutMs === undefined ? config.requestTimeoutMs : requestTimeoutMs,
      llmCallTracker: tracked,
      model: config.geminiModel,
      tracing: { enabled: config.langsmithTracing, projectName: config.langsmithProject },
    });
    const path =
      outPath ?? `.evals/eval-${report.timestamp.replaceAll(':', '-')}-${report.runId}.json`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(formatEvalSummary(report));
    console.log(`Report: ${path}`);
    if (baseline) console.log(formatComparisonReport(compareEvalReports(baseline, report)));
    process.exitCode = resolveEvalExitCode(report);
  } finally {
    await app.close();
  }
}

if (require.main === module) void runCli(main);
