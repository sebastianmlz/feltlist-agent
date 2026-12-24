import { Inject, Injectable, Optional } from '@nestjs/common';
import { END, START, StateGraph } from '@langchain/langgraph';
import { CatalogService } from '@/catalog';
import { LLM_PROVIDER_TOKEN, type LlmProvider } from './llm.types';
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
import {
  PlaylistGraphState,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from './state';

export const PLAYLIST_GRAPH_OPTIONS_TOKEN = Symbol('PLAYLIST_GRAPH_OPTIONS_TOKEN');

export interface PlaylistGraphDeps {
  llmProvider: LlmProvider;
  catalogResolver: CatalogResolver;
}

export interface PlaylistGraphOptions {
  planAndPropose?: PlanAndProposeNodeOptions;
  resolveCatalog?: ResolveCatalogNodeOptions;
  validateAndFit?: ValidateAndFitNodeOptions;
  now?: () => number;
}

export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
}

export interface CompiledPlaylistGraph {
  invoke(
    input: PlaylistGraphUpdateType,
    options?: PlaylistGraphRunOptions,
  ): Promise<PlaylistGraphStateType>;
}

export function compilePlaylistGraph(
  deps: PlaylistGraphDeps,
  options?: PlaylistGraphOptions,
): CompiledPlaylistGraph {
  const planAndProposeOptions = options?.now
    ? { now: options.now, ...options.planAndPropose }
    : options?.planAndPropose;

  return new StateGraph(PlaylistGraphState)
    .addNode(
      PLAN_AND_PROPOSE_NODE_NAME,
      createPlanAndProposeNode(deps.llmProvider, planAndProposeOptions),
    )
    .addNode(
      RESOLVE_CATALOG_NODE_NAME,
      createResolveCatalogNode(deps.catalogResolver, options?.resolveCatalog),
    )
    .addNode(VALIDATE_AND_FIT_NODE_NAME, createValidateAndFitNode(options?.validateAndFit))
    .addEdge(START, PLAN_AND_PROPOSE_NODE_NAME)
    .addEdge(PLAN_AND_PROPOSE_NODE_NAME, RESOLVE_CATALOG_NODE_NAME)
    .addEdge(RESOLVE_CATALOG_NODE_NAME, VALIDATE_AND_FIT_NODE_NAME)
    .addEdge(VALIDATE_AND_FIT_NODE_NAME, END)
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
  ) {
    this.now = options?.now ?? Date.now;
    this.graph = compilePlaylistGraph({ llmProvider, catalogResolver }, options);
  }

  run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType> {
    const input: PlaylistGraphUpdateType = { prompt, metrics: { startedAtMs: this.now() } };
    return this.graph.invoke(
      input,
      options?.signal !== undefined ? { signal: options.signal } : undefined,
    );
  }
}
