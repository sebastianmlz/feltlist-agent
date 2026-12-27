import { readFileSync } from 'node:fs';
import { compareEvalReports, formatComparisonReport, parseEvalReport } from './eval-compare';
import type { EvalRunReport } from './eval.types';

export function parseCompareCliArgs(argv: readonly string[]) {
  const flag = '--include-incompatible';
  const includeIncompatible = argv.includes(flag);
  const paths = argv.filter((arg) => arg !== flag);
  const [baselinePath, candidatePath] = paths;
  if (
    argv.length !== (includeIncompatible ? 3 : 2) ||
    !baselinePath?.trim() ||
    !candidatePath?.trim() ||
    paths.some((path) => path.startsWith('-'))
  ) {
    throw new Error(
      'Usage: pnpm eval:compare <baseline.json> <candidate.json> [--include-incompatible]',
    );
  }
  return { baselinePath, candidatePath, ...(includeIncompatible && { includeIncompatible }) };
}

export function readEvalReport(path: string): EvalRunReport {
  try {
    return parseEvalReport(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read report "${path}": ${String(error)}`);
  }
}

function main(): void {
  const { baselinePath, candidatePath, includeIncompatible } = parseCompareCliArgs(
    process.argv.slice(2),
  );
  const comparison = compareEvalReports(
    readEvalReport(baselinePath),
    readEvalReport(candidatePath),
    { includeIncompatible },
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
