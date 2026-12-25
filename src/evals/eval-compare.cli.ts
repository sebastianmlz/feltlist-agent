import { readFileSync } from 'node:fs';
import { compareEvalReports, formatComparisonReport, parseEvalReport } from './eval-compare';
import type { EvalRunReport } from './eval.types';

export function parseCompareCliArgs(argv: readonly string[]) {
  const [baselinePath, candidatePath] = argv;
  if (argv.length !== 2 || !baselinePath?.trim() || !candidatePath?.trim()) {
    throw new Error('Usage: pnpm eval:compare <baseline.json> <candidate.json>');
  }
  return { baselinePath, candidatePath };
}

export function readEvalReport(path: string): EvalRunReport {
  try {
    return parseEvalReport(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read report "${path}": ${String(error)}`);
  }
}

function main(): void {
  const { baselinePath, candidatePath } = parseCompareCliArgs(process.argv.slice(2));
  const comparison = compareEvalReports(
    readEvalReport(baselinePath),
    readEvalReport(candidatePath),
  );
  console.log(formatComparisonReport(comparison));
}

export async function runCli(command: () => void | Promise<void>): Promise<void> {
  try {
    await command();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

if (require.main === module) void runCli(main);
