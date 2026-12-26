import { PIPELINE_METRICS_TOKEN, type PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import type { RunnableConfig } from '@langchain/core/runnables';
import { END, START, StateGraph } from '@langchain/langgraph';
import { CatalogService } from '@/catalog';
import { GeminiBudgetService, type GeminiBudgetConsumer } from './gemini-budget.service';
import { LLM_PROVIDER_TOKEN, type LlmProvider } from './llm.types';
import {
  ASSEMBLE_RESPONSE_NODE_NAME,
  createAssembleResponseNode,
  type AssembleResponseNodeOptions,
} from './nodes/assemble-response.node';
import {
  FILL_GAPS_NODE_NAME,
  createFillGapsNode,
  type FillGapsNodeOptions,
} from './nodes/fill-gaps.node';
import {
  PLAN_AND_PROPOSE_NODE_NAME,
  createPlanAndProposeNode,
  type PlanAndProposeNodeOptions,
} from './nodes/plan-and-propose.node';
import {
  RESOLVE_CATALOG_NODE_NAME,
  createResolveCatalogNode,
  type CatalogResolver,
  type ResolveCatalogNodeOptions,
} from './nodes/resolve-catalog.node';
import {
  VALIDATE_AND_FIT_NODE_NAME,
  createValidateAndFitNode,
  type ValidateAndFitNodeOptions,
} from './nodes/validate-and-fit.node';
import { MAX_LLM_RETRIES } from './schemas';
import {
  PlaylistGraphState,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
  type RetryOutcome,
} from './state';

export const PLAYLIST_GRAPH_OPTIONS_TOKEN = Symbol('PLAYLIST_GRAPH_OPTIONS_TOKEN');

export type PostValidationRoute = typeof FILL_GAPS_NODE_NAME | typeof ASSEMBLE_RESPONSE_NODE_NAME;

export interface PlaylistGraphDeps {
  llmProvider: LlmProvider;
  catalogResolver: CatalogResolver;
}

export interface PlaylistGraphOptions {
  metrics?: PipelineMetricsRecorder;
  geminiBudget?: GeminiBudgetConsumer;
  planAndPropose?: PlanAndProposeNodeOptions;
  resolveCatalog?: ResolveCatalogNodeOptions;
  validateAndFit?: ValidateAndFitNodeOptions;
  fillGaps?: FillGapsNodeOptions;
  assembleResponse?: AssembleResponseNodeOptions;
  now?: () => number;
}

export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
  deadlineAtMs?: number;
  callbacks?: RunnableConfig['callbacks'];
  tags?: string[];
  metadata?: Record<string, unknown>;
  runName?: string;
}

export interface CompiledPlaylistGraph {
  invoke(
    input: PlaylistGraphUpdateType,
    options?: PlaylistGraphRunOptions,
  ): Promise<PlaylistGraphStateType>;
}

export function routeAfterValidateAndFit(
  state: Pick<PlaylistGraphStateType, 'gapReport' | 'retryCount'> & {
    retryOutcome?: RetryOutcome;
  },
): PostValidationRoute {
  if (
    state.gapReport !== null &&
    !state.gapReport.satisfied &&
    state.retryCount < MAX_LLM_RETRIES &&
    (state.retryOutcome ?? 'not_needed') === 'not_needed'
  ) {
    return FILL_GAPS_NODE_NAME;
  }
  return ASSEMBLE_RESPONSE_NODE_NAME;
}

export function compilePlaylistGraph(
  deps: PlaylistGraphDeps,
  options?: PlaylistGraphOptions,
): CompiledPlaylistGraph {
  const shared = { now: options?.now, metrics: options?.metrics };
  const sharedLlm = { ...shared, geminiBudget: options?.geminiBudget };

  return new StateGraph(PlaylistGraphState)
    .addNode(
      PLAN_AND_PROPOSE_NODE_NAME,
      createPlanAndProposeNode(deps.llmProvider, { ...sharedLlm, ...options?.planAndPropose }),
    )
    .addNode(
      RESOLVE_CATALOG_NODE_NAME,
      createResolveCatalogNode(deps.catalogResolver, {
        ...shared,
        ...options?.resolveCatalog,
      }),
    )
    .addNode(
      VALIDATE_AND_FIT_NODE_NAME,
      createValidateAndFitNode({ ...shared, ...options?.validateAndFit }),
    )
    .addNode(
      FILL_GAPS_NODE_NAME,
      createFillGapsNode(deps.llmProvider, { ...sharedLlm, ...options?.fillGaps }),
    )
    .addNode(
      ASSEMBLE_RESPONSE_NODE_NAME,
      createAssembleResponseNode({ ...shared, ...options?.assembleResponse }),
    )
    .addEdge(START, PLAN_AND_PROPOSE_NODE_NAME)
    .addEdge(PLAN_AND_PROPOSE_NODE_NAME, RESOLVE_CATALOG_NODE_NAME)
    .addEdge(RESOLVE_CATALOG_NODE_NAME, VALIDATE_AND_FIT_NODE_NAME)
    .addConditionalEdges(VALIDATE_AND_FIT_NODE_NAME, routeAfterValidateAndFit, [
      FILL_GAPS_NODE_NAME,
      ASSEMBLE_RESPONSE_NODE_NAME,
    ])
    .addEdge(FILL_GAPS_NODE_NAME, RESOLVE_CATALOG_NODE_NAME)
    .addEdge(ASSEMBLE_RESPONSE_NODE_NAME, END)
    .compile();
}

@Injectable()
export class PlaylistGraphRunner {
  private readonly now: () => number;
  private readonly graph: CompiledPlaylistGraph;

  constructor(
    @Inject(LLM_PROVIDER_TOKEN) llmProvider: LlmProvider,
    @Inject(CatalogService) catalogResolver: CatalogResolver,
    @Optional() @Inject(PLAYLIST_GRAPH_OPTIONS_TOKEN) options?: PlaylistGraphOptions,
    @Optional() @Inject(PIPELINE_METRICS_TOKEN) metrics?: PipelineMetricsRecorder,
    @Optional() @Inject(GeminiBudgetService) geminiBudget?: GeminiBudgetConsumer,
  ) {
    this.now = options?.now ?? Date.now;
    this.graph = compilePlaylistGraph(
      { llmProvider, catalogResolver },
      { metrics, geminiBudget, ...options },
    );
  }

  async run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType> {
    const input: PlaylistGraphUpdateType = { prompt, metrics: { startedAtMs: this.now() } };
    const invokeOptions: RunnableConfig = {};
    if (options?.deadlineAtMs !== undefined)
      invokeOptions.configurable = { deadlineAtMs: options.deadlineAtMs };
    if (options?.signal !== undefined) invokeOptions.signal = options.signal;
    if (options?.callbacks !== undefined) invokeOptions.callbacks = options.callbacks;
    if (options?.tags !== undefined) invokeOptions.tags = options.tags;
    if (options?.metadata !== undefined) invokeOptions.metadata = options.metadata;
    if (options?.runName !== undefined) invokeOptions.runName = options.runName;
    try {
      options?.signal?.throwIfAborted();
      const state = await this.graph.invoke(
        input,
        Object.keys(invokeOptions).length ? invokeOptions : undefined,
      );
      options?.signal?.throwIfAborted();
      return state;
    } catch (error) {
      if (
        options?.signal?.aborted ||
        (error instanceof Error &&
          !(error instanceof DomainException) &&
          error.name === 'AbortError')
      ) {
        throw new DomainException(
          'REQUEST_TIMEOUT',
          'Playlist generation timed out',
          HttpStatus.GATEWAY_TIMEOUT,
        );
      }
      throw error;
    }
  }
}
