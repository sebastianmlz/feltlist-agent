import { END, START, StateGraph, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus, Module } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { DomainException, type PipelineMetricsRecorder } from '@/common';
import { APP_ENV_TOKEN, AppConfigModule, parseEnv } from '@/config';
import * as agentBarrel from '../index';
import type {
  GeminiBudgetConsumer,
  PlanAndProposeNodeFn,
  PlanAndProposeNodeOptions,
  PlanAndProposePrompt,
} from '../index';
import { GeminiLlmProvider } from '../llm.provider';
import {
  GEMINI_CHAT_MODEL_FACTORY_TOKEN,
  LLM_PROVIDER_TOKEN,
  type ChatModelLike,
  type GeminiChatModelFactory,
  type LlmProvider,
  type StructuredInvokeOptions,
  type StructuredRunnableLike,
} from '../llm.types';
import * as nodeModule from './plan-and-propose.node';
import * as promptModule from '../prompts/plan-and-propose.prompt';
import { MAX_TRACK_REASON_LENGTH } from '../schemas';
import {
  PlaylistGraphState,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from '../state';

const DEFAULT_API_KEY = 'test-key-offline';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 8_000;
const FIXED_NOW_MS = 1_700_000_005_000;

interface MockFactoryHarness {
  modelFactory: ReturnType<typeof vi.fn<GeminiChatModelFactory>>;
  withStructuredOutput: ReturnType<typeof vi.fn<ChatModelLike['withStructuredOutput']>>;
  invoke: ReturnType<typeof vi.fn<StructuredRunnableLike['invoke']>>;
}

function createMockFactory(impl: StructuredRunnableLike['invoke']): MockFactoryHarness {
  const invoke = vi.fn<StructuredRunnableLike['invoke']>(impl);
  const withStructuredOutput = vi.fn<ChatModelLike['withStructuredOutput']>(() => ({ invoke }));
  const modelFactory = vi.fn<GeminiChatModelFactory>(() => ({ withStructuredOutput }));
  return { modelFactory, withStructuredOutput, invoke };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectKeys(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(collectKeys);
  }
  if (!isRecord(node)) {
    return [];
  }
  return Object.entries(node).flatMap(([key, value]) => [key, ...collectKeys(value)]);
}

function createRawPlanWithMinorDefects(): Record<string, unknown> {
  return {
    debugNote: 'extra-root-field-should-be-dropped',
    title: '  Noche de Synthwave y Rock  ',
    moodSummary: '  Selección nocturna sin letras explícitas con clásicos y texturas suaves.  ',
    constraints: {
      targetDurationSec: null,
      targetTrackCount: 4,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['  nocturnal ', 'synthwave', 'rock'],
      seedArtists: [],
      excludedArtists: ['Drake'],
      extraConstraintField: true,
    },
    proposedTracks: [
      {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'R'.repeat(MAX_TRACK_REASON_LENGTH + 35),
        extraTrackField: 'drop-me',
      },
      {
        artist: '',
        title: 'Invalid Entry',
        reason: 'Malformed entry that should be dropped during repair.',
      },
      {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build that fits the late-night pulse.',
      },
      {
        artist: 'Soda Stereo',
        title: 'De Musica Ligera',
        reason: 'Iconic studio rock anthem.',
      },
      {
        artist: '  SODA STEREO  ',
        title: 'De Música Ligera',
        reason: 'Duplicate proposal that must be deduplicated.',
      },
      {
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        reason: 'Distinct live rendition that must be preserved.',
      },
      {
        artist: 'Khruangbin',
        title: 'Time (You and I)',
        reason: 'Warm groove-driven guitar line balancing the sequence.',
      },
      {
        artist: 'Julieta Venegas',
        title: 'Limón y Sal',
        reason: 'Bright acoustic phrasing to close the set.',
      },
    ],
  };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('plan_and_propose barrel exports and StateGraph offline integration', () => {
  let moduleRef: TestingModule | undefined;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline plan_and_propose integration');
    });
  });

  afterEach(async () => {
    try {
      await moduleRef?.close();
    } finally {
      moduleRef = undefined;
      vi.restoreAllMocks();
    }
  });

  async function compileTestGraph(
    harness: MockFactoryHarness,
    options: PlanAndProposeNodeOptions = { now: () => FIXED_NOW_MS },
  ) {
    @Module({
      providers: [
        { provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN, useValue: harness.modelFactory },
        { provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider },
      ],
      exports: [LLM_PROVIDER_TOKEN],
    })
    class TestLlmModule {}

    moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, TestLlmModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(
        parseEnv({
          NODE_ENV: 'test',
          GEMINI_API_KEY: DEFAULT_API_KEY,
          GEMINI_MODEL: DEFAULT_MODEL,
          HTTP_TIMEOUT_MS: String(DEFAULT_TIMEOUT_MS),
        }),
      )
      .compile();

    const llmProvider = moduleRef.get<LlmProvider>(LLM_PROVIDER_TOKEN);
    expect(llmProvider).toBeInstanceOf(GeminiLlmProvider);

    const node = agentBarrel.createPlanAndProposeNode(llmProvider, options);
    const nodeName = agentBarrel.PLAN_AND_PROPOSE_NODE_NAME;

    return new StateGraph(PlaylistGraphState)
      .addNode(nodeName, node)
      .addEdge(START, nodeName)
      .addEdge(nodeName, END)
      .compile();
  }

  describe('CA-4: public barrel exports (src/agent/index.ts)', () => {
    it('CA-4: re-exports all prompt and node values and types from src/agent/index.ts', () => {
      expect(agentBarrel.CANDIDATE_BUFFER_RATIO).toBe(promptModule.CANDIDATE_BUFFER_RATIO);
      expect(agentBarrel.ESTIMATED_AVG_TRACK_DURATION_SEC).toBe(
        promptModule.ESTIMATED_AVG_TRACK_DURATION_SEC,
      );
      expect(agentBarrel.MAX_USER_PROMPT_LENGTH).toBe(promptModule.MAX_USER_PROMPT_LENGTH);
      expect(agentBarrel.MAX_SYSTEM_PROMPT_CHARS).toBe(promptModule.MAX_SYSTEM_PROMPT_CHARS);
      expect(agentBarrel.PLAN_AND_PROPOSE_SCHEMA_NAME).toBe(
        promptModule.PLAN_AND_PROPOSE_SCHEMA_NAME,
      );
      expect(agentBarrel.PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE).toBe(
        promptModule.PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE,
      );
      expect(agentBarrel.calculateBufferedCandidateCount).toBe(
        promptModule.calculateBufferedCandidateCount,
      );
      expect(agentBarrel.buildPlanAndProposeSystemPrompt).toBe(
        promptModule.buildPlanAndProposeSystemPrompt,
      );
      expect(agentBarrel.buildPlanAndProposeUserPrompt).toBe(
        promptModule.buildPlanAndProposeUserPrompt,
      );
      expect(agentBarrel.buildPlanAndProposePrompt).toBe(promptModule.buildPlanAndProposePrompt);

      expect(agentBarrel.PLAN_AND_PROPOSE_NODE_NAME).toBe(nodeModule.PLAN_AND_PROPOSE_NODE_NAME);
      expect(agentBarrel.createPlanAndProposeNode).toBe(nodeModule.createPlanAndProposeNode);

      expectTypeOf<PlanAndProposePrompt>().toEqualTypeOf<{
        systemPrompt: string;
        userPrompt: string;
      }>();
      expectTypeOf<PlanAndProposeNodeOptions>().toEqualTypeOf<{
        temperature?: number;
        timeoutMs?: number;
        now?: () => number;
        metrics?: PipelineMetricsRecorder;
        geminiBudget?: GeminiBudgetConsumer;
      }>();
      expectTypeOf<PlanAndProposeNodeFn>().toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          config?: LangGraphRunnableConfig,
        ) => Promise<PlaylistGraphUpdateType>
      >();
    });
  });

  describe('CA-1, CA-2, CA-4: offline StateGraph execution with GeminiLlmProvider', () => {
    it('CA-1: executes prompt -> Gemini JSON Schema -> parsePlanAndProposeOutput -> reduced state in a single call', async () => {
      const prompt = '  4 canciones nocturnas sin letras explícitas ni Drake  ';
      const harness = createMockFactory(() => Promise.resolve(createRawPlanWithMinorDefects()));
      const graph = await compileTestGraph(harness);

      const finalState = await graph.invoke({ prompt });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(harness.modelFactory).toHaveBeenCalledTimes(1);
      expect(harness.modelFactory).toHaveBeenCalledWith({
        apiKey: DEFAULT_API_KEY,
        model: DEFAULT_MODEL,
        maxRetries: 0,
        temperature: promptModule.PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE,
      });

      expect(harness.withStructuredOutput).toHaveBeenCalledTimes(1);
      const [sentSchema, sentSchemaConfig] = harness.withStructuredOutput.mock.calls[0] ?? [];
      expect(sentSchemaConfig).toEqual({ name: promptModule.PLAN_AND_PROPOSE_SCHEMA_NAME });
      expect(collectKeys(sentSchema)).not.toContain('$schema');
      expect(collectKeys(sentSchema)).not.toContain('additionalProperties');
      expect(collectKeys(sentSchema)).not.toContain('anyOf');

      expect(harness.invoke).toHaveBeenCalledTimes(1);
      const [sentMessages, sentInvokeOptions] = harness.invoke.mock.calls[0] ?? [];
      expect(sentMessages).toEqual([
        { role: 'system', content: promptModule.buildPlanAndProposeSystemPrompt() },
        { role: 'user', content: promptModule.buildPlanAndProposeUserPrompt(prompt.trim()) },
      ]);
      expect(sentInvokeOptions?.maxRetries).toBe(0);
      expect(sentInvokeOptions?.signal).toBeInstanceOf(AbortSignal);

      expect(finalState.title).toBe('Noche de Synthwave y Rock');
      expect(finalState.moodSummary).toBe(
        'Selección nocturna sin letras explícitas con clásicos y texturas suaves.',
      );
      const { constraints } = finalState;
      expect(constraints).toBeDefined();
      expect(constraints).toEqual({
        targetTrackCount: 4,
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['nocturnal', 'synthwave', 'rock'],
        excludedArtists: ['Drake'],
      });
      if (!constraints) {
        throw new Error('Expected constraints to be defined');
      }
      expect('targetDurationSec' in constraints).toBe(false);
      expect('seedArtists' in constraints).toBe(false);

      expect(finalState.pendingProposals).toHaveLength(6);
      expect(finalState.proposedTracks).toEqual(finalState.pendingProposals);
      expect(finalState.pendingProposals).not.toBe(finalState.proposedTracks);
      expect(finalState.pendingProposals[0]?.reason).toHaveLength(MAX_TRACK_REASON_LENGTH);
      expect(
        finalState.pendingProposals.map((track) => `${track.artist} - ${track.title}`),
      ).toEqual([
        'Daft Punk - Instant Crush',
        'Tame Impala - Let It Happen',
        'Soda Stereo - De Musica Ligera',
        'Soda Stereo - De Música Ligera (En Vivo)',
        'Khruangbin - Time (You and I)',
        'Julieta Venegas - Limón y Sal',
      ]);

      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 0,
        startedAtMs: FIXED_NOW_MS,
      });
    });

    it('CA-2: preserves an already-positive metrics.startedAtMs passed into graph.invoke', async () => {
      const existingStartedAtMs = 1_700_000_000_123;
      const now = vi.fn(() => FIXED_NOW_MS);
      const harness = createMockFactory(() => Promise.resolve(createRawPlanWithMinorDefects()));
      const graph = await compileTestGraph(harness, { now });

      const finalState = await graph.invoke({
        prompt: '4 canciones nocturnas',
        metrics: { startedAtMs: existingStartedAtMs },
      });

      expect(now).not.toHaveBeenCalled();
      expect(finalState.metrics).toEqual({
        llmCalls: 1,
        fallbackUsedCount: 0,
        startedAtMs: existingStartedAtMs,
      });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-3: error and AbortSignal propagation through StateGraph', () => {
    it('CA-3: propagates LLM_QUOTA_EXCEEDED (429) unchanged through graph.invoke without retrying', async () => {
      const harness = createMockFactory(() =>
        Promise.reject(
          Object.assign(new Error('Rate limit exceeded'), {
            response: {
              status: HttpStatus.TOO_MANY_REQUESTS,
              headers: { 'retry-after': '30' },
            },
          }),
        ),
      );
      const graph = await compileTestGraph(harness);

      const error = await captureRejection(graph.invoke({ prompt: 'indie rock for coding' }));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('LLM_QUOTA_EXCEEDED');
      expect(domainError.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(domainError.details).toEqual({ retryAfterSec: 30 });
      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-3: propagates LLM_UNAVAILABLE (504) on provider timeout through graph.invoke without retrying', async () => {
      const harness = createMockFactory(() => new Promise(() => undefined));
      const graph = await compileTestGraph(harness, { timeoutMs: 25 });

      const error = await captureRejection(graph.invoke({ prompt: 'indie rock for coding' }));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('LLM_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(domainError.message).toBe('LLM request timed out');
      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-3: propagates LLM_UNAVAILABLE (503) on unusable structured output through graph.invoke without retrying', async () => {
      const harness = createMockFactory(() =>
        Promise.resolve({
          ...createRawPlanWithMinorDefects(),
          proposedTracks: [],
        }),
      );
      const graph = await compileTestGraph(harness);

      const error = await captureRejection(graph.invoke({ prompt: 'indie rock for coding' }));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('LLM_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(domainError.message).toBe('LLM returned invalid structured output');
      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-3: forwards AbortSignal passed to graph.invoke and aborts the in-flight LLM invocation', async () => {
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const harness = createMockFactory((_input, options?: StructuredInvokeOptions) => {
        receivedSignal = options?.signal;
        queueMicrotask(() => controller.abort());
        return new Promise(() => undefined);
      });
      const graph = await compileTestGraph(harness);

      const error = await captureRejection(
        graph.invoke({ prompt: 'late-night synthwave drive' }, { signal: controller.signal }),
      );

      // LangGraph aborts graph.invoke with AbortError while propagating the signal to the node and LLM.
      expect(error).toBeInstanceOf(Error);
      const isAbortOrTimeout =
        (error as Error).name === 'AbortError' ||
        (error instanceof DomainException &&
          error.code === 'LLM_UNAVAILABLE' &&
          error.getStatus() === Number(HttpStatus.GATEWAY_TIMEOUT));
      expect(isAbortOrTimeout).toBe(true);
      expect(receivedSignal).toBeInstanceOf(AbortSignal);
      expect(receivedSignal?.aborted).toBe(true);
      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-4: local prompt validation through graph.invoke', () => {
    it('CA-4: rejects empty whitespace prompt with VALIDATION_ERROR (400) and zero model calls', async () => {
      const harness = createMockFactory(() => Promise.resolve(createRawPlanWithMinorDefects()));
      const graph = await compileTestGraph(harness);

      const error = await captureRejection(graph.invoke({ prompt: '   ' }));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('VALIDATION_ERROR');
      expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(domainError.message).toBe('Prompt must not be empty');
      expect(harness.modelFactory).not.toHaveBeenCalled();
      expect(harness.invoke).not.toHaveBeenCalled();
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('CA-4: rejects overlong prompt with VALIDATION_ERROR (400) and zero model calls', async () => {
      const harness = createMockFactory(() => Promise.resolve(createRawPlanWithMinorDefects()));
      const graph = await compileTestGraph(harness);
      const tooLong = 'a'.repeat(promptModule.MAX_USER_PROMPT_LENGTH + 1);

      const error = await captureRejection(graph.invoke({ prompt: tooLong }));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('VALIDATION_ERROR');
      expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(domainError.message).toBe(
        `Prompt must not exceed ${promptModule.MAX_USER_PROMPT_LENGTH} characters`,
      );
      expect(harness.modelFactory).not.toHaveBeenCalled();
      expect(harness.invoke).not.toHaveBeenCalled();
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });
});
