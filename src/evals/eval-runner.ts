import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { awaitAllCallbacks } from '@langchain/core/callbacks/promises';
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  runPlaylistGraphWithDeadline,
  validateRequestTimeout,
  type GraphDeadlineExecutor,
} from '@/agent/graph-deadline';
import type { LlmProvider } from '@/agent/llm.types';
import type { PlaylistGraphRunOptions } from '@/agent/playlist.graph';
import type { PlaylistGraphStateType } from '@/agent/state';
import { DomainException } from '@/common/errors';
import {
  computeEvalCaseFingerprint,
  EVAL_DATASET_VERSION,
  PLAYLIST_EVAL_DATASET,
  selectEvalCases,
} from './dataset';
import type { EvalCaseResult, EvalRunReport, PlaylistEvalCase } from './eval.types';
import { aggregateEvalScores, evaluatePlaylistCase } from './evaluators';

export const DEFAULT_EVAL_DELAY_MS = 15_000;

export interface EvalLlmCallTracker {
  runInCase?<T>(run: () => T): T;
  getCallCount(): number;
  reset(): void;
}

export interface TrackedLlmProvider extends EvalLlmCallTracker {
  provider: LlmProvider;
}

export function createTrackingLlmProvider(provider: LlmProvider): TrackedLlmProvider {
  const storage = new AsyncLocalStorage<{ count: number }>();
  const standalone = { count: 0 };
  const counter = () => storage.getStore() ?? standalone;
  return {
    runInCase: (run) => storage.run({ count: 0 }, run),
    provider: {
      generateStructured(request) {
        counter().count += 1;
        return provider.generateStructured(request);
      },
    },
    getCallCount: () => counter().count,
    reset() {
      counter().count = 0;
    },
  };
}

export type EvalGraphExecutor = GraphDeadlineExecutor;

export interface EvalTracingConfig {
  enabled: boolean;
  projectName: string;
}

export interface EvalTracerFactoryInput {
  projectName: string;
  tags: string[];
  metadata: Record<string, unknown>;
}

export type EvalTracerFactory = (
  input: EvalTracerFactoryInput,
) => NonNullable<PlaylistGraphRunOptions['callbacks']>;

export interface RunPlaylistEvalSuiteOptions {
  llmCallTracker?: EvalLlmCallTracker;
  cases?: readonly PlaylistEvalCase[];
  caseId?: string;
  limit?: number;
  delayMs?: number;
  requestTimeoutMs?: number | null;
  model: string;
  tag?: string;
  tracing?: EvalTracingConfig;
  createTracer?: EvalTracerFactory;
  flushCallbacks?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  runId?: string;
}

export function createLangSmithTracer(
  input: EvalTracerFactoryInput,
): NonNullable<PlaylistGraphRunOptions['callbacks']> {
  return [new LangChainTracer(input)];
}

function createTraceOptions(id: string, options: RunPlaylistEvalSuiteOptions, evalRunId: string) {
  const { tracing, model, tag, createTracer = createLangSmithTracer } = options;
  if (!tracing?.enabled) return undefined;

  const tags = ['feltlist-eval', id, model, ...(tag ? [tag] : [])];
  const metadata = {
    evalRunId,
    caseId: id,
    model,
    tag,
    datasetVersion: EVAL_DATASET_VERSION,
    synthetic: true,
  };
  const callbacks = createTracer({ projectName: tracing.projectName, tags, metadata });
  return { callbacks, tags, metadata, runName: `eval:${id}` };
}

async function executeCase(
  executor: EvalGraphExecutor,
  evalCase: PlaylistEvalCase,
  options: RunPlaylistEvalSuiteOptions,
  runId: string,
  timeoutMs: number | null,
): Promise<EvalCaseResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  let state: PlaylistGraphStateType | null = null;
  let outcome: Pick<EvalCaseResult, 'status' | 'errorCode' | 'errorMessage'>;
  try {
    state = await runPlaylistGraphWithDeadline(executor, evalCase.prompt, {
      timeoutMs,
      now,
      runOptions: createTraceOptions(evalCase.id, options, runId),
    });
    outcome = { status: 'ok' };
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    outcome = {
      status: 'error',
      errorCode: error instanceof DomainException ? error.code : error.name,
      errorMessage: error.message,
    };
  }
  const llmCalls = options.llmCallTracker?.getCallCount() ?? state?.metrics.llmCalls ?? null;
  const { scores, overallScore } = evaluatePlaylistCase(evalCase, state, { llmCalls });
  return {
    caseId: evalCase.id,
    caseFingerprint: computeEvalCaseFingerprint(evalCase),
    prompt: evalCase.prompt,
    language: evalCase.language,
    ...outcome,
    latencyMs: Math.max(0, now() - startedAt),
    metrics: {
      llmCalls,
      retryCount: state?.retryCount ?? 0,
      proposedCount: state?.proposedTracks.length ?? 0,
      resolvedCount: state?.resolvedTracks.length ?? 0,
      trackCount: state?.finalPlaylist?.trackCount ?? 0,
      totalDurationSec: state?.finalPlaylist?.totalDurationSec ?? 0,
      fallbackUsedCount: state?.metrics.fallbackUsedCount ?? 0,
    },
    scores,
    overallScore,
  };
}

export async function runPlaylistEvalSuite(
  executor: EvalGraphExecutor,
  options: RunPlaylistEvalSuiteOptions,
): Promise<EvalRunReport> {
  const selected = selectEvalCases(options.cases ?? PLAYLIST_EVAL_DATASET, options);
  const {
    runId = randomUUID(),
    now = Date.now,
    delayMs = DEFAULT_EVAL_DELAY_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    sleep = sleepFor,
    tracing,
    model,
    tag,
  } = options;
  if (requestTimeoutMs !== null) validateRequestTimeout(requestTimeoutMs);
  const timestamp = new Date(now()).toISOString();
  const cases: EvalCaseResult[] = [];
  try {
    for (const evalCase of selected) {
      if (cases.length > 0 && delayMs > 0) await sleep(delayMs);
      // Las continuaciones tras un timeout conservan el contador de su caso.
      const run = () => executeCase(executor, evalCase, options, runId, requestTimeoutMs);
      const tracker = options.llmCallTracker;
      if (tracker?.runInCase) {
        cases.push(await tracker.runInCase(run));
      } else {
        tracker?.reset();
        cases.push(await run());
      }
    }
  } finally {
    if (tracing?.enabled) {
      try {
        await (options.flushCallbacks ?? awaitAllCallbacks)();
      } catch {
        // Un fallo de LangSmith no debe impedir guardar el reporte local.
      }
    }
  }
  const successCount = cases.filter((result) => result.status === 'ok').length;
  let unknownLlmCallCases = 0;
  let knownCalls = 0;
  for (const { metrics } of cases) {
    if (metrics.llmCalls === null) unknownLlmCallCases += 1;
    else knownCalls += metrics.llmCalls;
  }
  return {
    schemaVersion: 1,
    runId,
    timestamp,
    datasetVersion: EVAL_DATASET_VERSION,
    model,
    tag,
    deadlineMode: requestTimeoutMs === null ? 'unlimited' : 'enforced',
    requestTimeoutMs,
    tracingEnabled: tracing?.enabled ?? false,
    langsmithProject: tracing?.enabled ? tracing.projectName : undefined,
    caseCount: cases.length,
    successCount,
    errorCount: cases.length - successCount,
    totalLlmCalls: unknownLlmCallCases > 0 ? null : knownCalls,
    unknownLlmCallCases,
    ...aggregateEvalScores(cases),
    cases,
  };
}
