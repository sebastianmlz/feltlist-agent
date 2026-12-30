import { readFileSync } from 'node:fs';
import { compareEvalReports, formatComparisonReport, parseEvalReport } from './eval-compare';
import type { EvalRunReport } from './eval.types';
import { parseHumanReviewReport } from './mood-rubric';
import {
  compareTechnicalAndHumanReports,
  formatSideBySideComparisonReport,
} from './mood-rubric-compare';
import type { HumanReviewReport } from './mood-rubric.types';

const COMPARE_CLI_USAGE =
  'Usage: pnpm eval:compare <baseline.json> <candidate.json> [--include-incompatible] [--baseline-human <path> --candidate-human <path>]';

export function parseCompareCliArgs(argv: readonly string[]): {
  baselinePath: string;
  candidatePath: string;
  includeIncompatible?: boolean;
  baselineHumanPath?: string;
  candidateHumanPath?: string;
} {
  let includeIncompatible = false;
  let baselineHumanPath: string | undefined;
  let candidateHumanPath: string | undefined;
  const positionalPaths: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (arg === '--include-incompatible') {
      if (includeIncompatible) {
        throw new Error(`Duplicate flag "${arg}". ${COMPARE_CLI_USAGE}`);
      }
      includeIncompatible = true;
      continue;
    }

    if (arg === '--baseline-human' || arg === '--candidate-human') {
      const isBaseline = arg === '--baseline-human';
      if (isBaseline ? baselineHumanPath !== undefined : candidateHumanPath !== undefined) {
        throw new Error(`Duplicate flag "${arg}". ${COMPARE_CLI_USAGE}`);
      }
      const value = argv[index + 1];
      if (!value || !value.trim() || value.startsWith('-')) {
        throw new Error(`Missing or empty value for "${arg}". ${COMPARE_CLI_USAGE}`);
      }
      if (isBaseline) {
        baselineHumanPath = value;
      } else {
        candidateHumanPath = value;
      }
      index++;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown flag "${arg}". ${COMPARE_CLI_USAGE}`);
    }

    positionalPaths.push(arg);
  }

  const [baselinePath, candidatePath] = positionalPaths;
  if (positionalPaths.length !== 2 || !baselinePath?.trim() || !candidatePath?.trim()) {
    throw new Error(COMPARE_CLI_USAGE);
  }

  if ((baselineHumanPath !== undefined) !== (candidateHumanPath !== undefined)) {
    throw new Error(
      `Both "--baseline-human" and "--candidate-human" must be provided together. ${COMPARE_CLI_USAGE}`,
    );
  }

  return {
    baselinePath,
    candidatePath,
    ...(includeIncompatible ? { includeIncompatible: true } : {}),
    ...(baselineHumanPath !== undefined ? { baselineHumanPath } : {}),
    ...(candidateHumanPath !== undefined ? { candidateHumanPath } : {}),
  };
}

export function readEvalReport(path: string): EvalRunReport {
  try {
    return parseEvalReport(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read report "${path}": ${String(error)}`);
  }
}

export function readHumanReviewReport(path: string): HumanReviewReport {
  try {
    return parseHumanReviewReport(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`Cannot read human review report "${path}": ${String(error)}`);
  }
}

function main(): void {
  const {
    baselinePath,
    candidatePath,
    includeIncompatible,
    baselineHumanPath,
    candidateHumanPath,
  } = parseCompareCliArgs(process.argv.slice(2));
  const baselineTechnical = readEvalReport(baselinePath);
  const candidateTechnical = readEvalReport(candidatePath);

  if (baselineHumanPath !== undefined && candidateHumanPath !== undefined) {
    const comparison = compareTechnicalAndHumanReports(
      { technical: baselineTechnical, human: readHumanReviewReport(baselineHumanPath) },
      { technical: candidateTechnical, human: readHumanReviewReport(candidateHumanPath) },
      { includeIncompatible },
    );
    console.log(formatSideBySideComparisonReport(comparison));
    return;
  }

  const comparison = compareEvalReports(baselineTechnical, candidateTechnical, {
    includeIncompatible,
  });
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
