import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_BENCH_ITERATIONS,
  DEFAULT_BENCH_SEED,
  DEFAULT_BENCH_WARMUP,
  DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS,
  formatFitBenchmarkReport,
  runFitBenchmark,
} from './duration-popularity-fit.bench';

export interface FitBenchCliArgs {
  readonly scenarioId?: string;
  readonly iterations: number;
  readonly warmup: number;
  readonly budgetMs: number;
  readonly seed: number;
  readonly outPath?: string;
}

function parsePositiveInteger(flag: string, value: string, min: number): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`${flag} requires an integer >= ${min}`);
  }
  return parsed;
}

function parseInteger(flag: string, value: string): number {
  const parsed = Number(value);
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`${flag} requires a safe integer`);
  }
  return parsed;
}

function parsePositiveNumber(flag: string, value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a finite number > 0`);
  }
  return parsed;
}

export function parseFitBenchCliArgs(argv: readonly string[]): FitBenchCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      scenario: { type: 'string' },
      iterations: { type: 'string' },
      warmup: { type: 'string' },
      'budget-ms': { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
    },
  });

  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined && !value.trim()) {
      throw new Error(`--${name} requires a non-empty value`);
    }
  }

  return {
    scenarioId: values.scenario?.trim(),
    iterations:
      values.iterations !== undefined
        ? parsePositiveInteger('--iterations', values.iterations.trim(), 1)
        : DEFAULT_BENCH_ITERATIONS,
    warmup:
      values.warmup !== undefined
        ? parsePositiveInteger('--warmup', values.warmup.trim(), 1)
        : DEFAULT_BENCH_WARMUP,
    budgetMs:
      values['budget-ms'] !== undefined
        ? parsePositiveNumber('--budget-ms', values['budget-ms'].trim())
        : DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS,
    seed:
      values.seed !== undefined ? parseInteger('--seed', values.seed.trim()) : DEFAULT_BENCH_SEED,
    outPath: values.out?.trim(),
  };
}

async function main(): Promise<void> {
  const { outPath, ...options } = parseFitBenchCliArgs(process.argv.slice(2));
  const report = await runFitBenchmark(options);
  console.log(formatFitBenchmarkReport(report));
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Report: ${outPath}`);
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
