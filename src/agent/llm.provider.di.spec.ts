import { Inject, Injectable, Module } from '@nestjs/common';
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
import { DomainException } from '@/common';
import { APP_ENV_TOKEN, AppConfigModule, AppConfigService, parseEnv } from '@/config';
import * as agentBarrel from './index';
import type {
  ChatModelLike,
  GeminiChatModelFactory,
  GeminiChatModelFactoryConfig,
  LlmErrorContext,
  LlmMessage,
  LlmMessageRole,
  LlmProvider,
  LlmStructuredRequest,
  LlmStructuredRequestWithParser,
  LlmStructuredRequestWithSchema,
  StructuredInvokeOptions,
  StructuredRunnableLike,
} from './index';
import {
  DEFAULT_LLM_SCHEMA_NAME,
  mapLlmError,
  toGeminiJsonSchema,
  validateStructuredOutput,
} from './llm.errors';
import {
  GeminiLlmProvider,
  createGeminiChatModel,
  defaultGeminiChatModelFactory,
} from './llm.provider';
import { GEMINI_CHAT_MODEL_FACTORY_TOKEN, LLM_PROVIDER_TOKEN } from './llm.types';
import {
  AgentSchemaError,
  MAX_TRACK_REASON_LENGTH,
  fillGapsOutputSchema,
  parseFillGapsOutput,
  parseParsedConstraints,
  parsePlanAndProposeOutput,
  parsedConstraintsSchema,
  planAndProposeOutputSchema,
} from './schemas';
import type { PlanAndProposeOutput } from './schemas';

const DEFAULT_API_KEY = 'test-key-offline';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 8000;

@Injectable()
class LlmConsumer {
  constructor(
    @Inject(LLM_PROVIDER_TOKEN) readonly llmProvider: LlmProvider,
    @Inject(AppConfigService) readonly config: AppConfigService,
  ) {}
}

@Injectable()
class FakeOnlyConsumer {
  constructor(@Inject(LLM_PROVIDER_TOKEN) readonly llmProvider: LlmProvider) {}
}

function createMockFactory(impl: StructuredRunnableLike['invoke']) {
  const invoke = vi.fn<StructuredRunnableLike['invoke']>(impl);
  const withStructuredOutput = vi.fn<ChatModelLike['withStructuredOutput']>(() => ({ invoke }));
  const modelFactory = vi.fn<GeminiChatModelFactory>(() => ({ withStructuredOutput }));
  return { modelFactory, withStructuredOutput, invoke };
}

function createRawPlanWithMinorDefects(): Record<string, unknown> {
  return {
    debugNote: 'extra-root-key-to-drop',
    title: '  Midnight Synth Drive  ',
    moodSummary: 'Atmospheric synth-pop and indie electronic picks for a calm night drive.',
    constraints: {
      targetDurationSec: null,
      targetTrackCount: null,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['synthwave', 'nocturnal'],
      seedArtists: [],
      excludedArtists: ['Drake'],
    },
    proposedTracks: [
      {
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'R'.repeat(MAX_TRACK_REASON_LENGTH + 40),
      },
      {
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build that keeps momentum gentle and immersive.',
      },
      {
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Iconic guitar hook that lifts the energy cleanly without harsh vocals.',
      },
    ],
  };
}

describe('Agent barrel & GeminiLlmProvider NestJS DI (offline)', () => {
  let moduleRef: TestingModule | undefined;
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call during offline LLM DI test');
    });
  });

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
    vi.restoreAllMocks();
  });

  describe('CA-4: public barrel exports (src/agent/index.ts)', () => {
    it('CA-4: re-exports llm.types, llm.errors, and llm.provider alongside existing agent exports', () => {
      expect(agentBarrel.LLM_PROVIDER_TOKEN).toBe(LLM_PROVIDER_TOKEN);
      expect(agentBarrel.GEMINI_CHAT_MODEL_FACTORY_TOKEN).toBe(GEMINI_CHAT_MODEL_FACTORY_TOKEN);

      expect(agentBarrel.DEFAULT_LLM_SCHEMA_NAME).toBe(DEFAULT_LLM_SCHEMA_NAME);
      expect(agentBarrel.toGeminiJsonSchema).toBe(toGeminiJsonSchema);
      expect(agentBarrel.validateStructuredOutput).toBe(validateStructuredOutput);
      expect(agentBarrel.mapLlmError).toBe(mapLlmError);

      expect(agentBarrel.GeminiLlmProvider).toBe(GeminiLlmProvider);
      expect(agentBarrel.createGeminiChatModel).toBe(createGeminiChatModel);
      expect(agentBarrel.defaultGeminiChatModelFactory).toBe(defaultGeminiChatModelFactory);

      expect(agentBarrel.AgentSchemaError).toBe(AgentSchemaError);
      expect(agentBarrel.parsedConstraintsSchema).toBe(parsedConstraintsSchema);
      expect(agentBarrel.planAndProposeOutputSchema).toBe(planAndProposeOutputSchema);
      expect(agentBarrel.fillGapsOutputSchema).toBe(fillGapsOutputSchema);
      expect(agentBarrel.parseParsedConstraints).toBe(parseParsedConstraints);
      expect(agentBarrel.parsePlanAndProposeOutput).toBe(parsePlanAndProposeOutput);
      expect(agentBarrel.parseFillGapsOutput).toBe(parseFillGapsOutput);

      // Verifica en compilación la re-exportación de los tipos públicos de llm.types y llm.errors.
      expectTypeOf<LlmMessageRole>().toEqualTypeOf<'system' | 'user'>();
      expectTypeOf<LlmMessage>().toEqualTypeOf<{ role: LlmMessageRole; content: string }>();
      expectTypeOf<LlmStructuredRequestWithSchema<PlanAndProposeOutput>>().toExtend<
        LlmStructuredRequest<PlanAndProposeOutput>
      >();
      expectTypeOf<LlmStructuredRequestWithParser<PlanAndProposeOutput>>().toExtend<
        LlmStructuredRequest<PlanAndProposeOutput>
      >();
      expectTypeOf<LlmProvider['generateStructured']>().toBeFunction();
      expectTypeOf<GeminiChatModelFactoryConfig>().toExtend<{
        apiKey: string;
        model: string;
        maxRetries: 0;
        temperature?: number;
      }>();
      expectTypeOf<StructuredInvokeOptions>().toExtend<{
        signal?: AbortSignal;
        maxRetries?: number;
      }>();
      expectTypeOf<StructuredRunnableLike['invoke']>().toBeFunction();
      expectTypeOf<
        ChatModelLike['withStructuredOutput']
      >().returns.toEqualTypeOf<StructuredRunnableLike>();
      expectTypeOf<GeminiChatModelFactory>().returns.toEqualTypeOf<ChatModelLike>();
      expectTypeOf<LlmErrorContext>().toExtend<{
        timedOut?: boolean;
        aborted?: boolean;
        schemaName?: string;
      }>();
    });
  });

  describe('CA-1, CA-3, CA-4: NestJS DI wiring for LLM_PROVIDER_TOKEN', () => {
    it('CA-1, CA-3, CA-4: resolves LLM_PROVIDER_TOKEN to GeminiLlmProvider using AppConfigModule and fake model factory', async () => {
      const harness = createMockFactory(() => Promise.resolve(createRawPlanWithMinorDefects()));

      @Module({
        providers: [
          { provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN, useValue: harness.modelFactory },
          { provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider },
          LlmConsumer,
        ],
        exports: [LlmConsumer, LLM_PROVIDER_TOKEN],
      })
      class LlmConsumerModule {}

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, LlmConsumerModule],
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

      const provider = moduleRef.get<LlmProvider>(LLM_PROVIDER_TOKEN);
      const consumer = moduleRef.get(LlmConsumer);

      expect(provider).toBeInstanceOf(GeminiLlmProvider);
      expect(consumer.llmProvider).toBe(provider);
      expect(consumer.config).toBeInstanceOf(AppConfigService);
      expect(harness.modelFactory).not.toHaveBeenCalled();

      const result = await consumer.llmProvider.generateStructured({
        systemPrompt: 'Curate real songs matching the requested mood.',
        userPrompt: 'Calm late-night synth-pop drive, no explicit lyrics.',
        schema: planAndProposeOutputSchema,
        schemaName: 'PlanAndProposeOutput',
        parse: parsePlanAndProposeOutput,
      });

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(harness.modelFactory).toHaveBeenCalledTimes(1);
      expect(harness.modelFactory).toHaveBeenCalledWith({
        apiKey: DEFAULT_API_KEY,
        model: DEFAULT_MODEL,
        maxRetries: 0,
      });

      expect(harness.withStructuredOutput).toHaveBeenCalledTimes(1);
      const [sentSchema, sentOptions] = harness.withStructuredOutput.mock.calls[0] ?? [];
      expect(sentSchema).not.toBe(planAndProposeOutputSchema);
      expect(sentSchema).toMatchObject({ type: 'object' });
      expect(sentSchema).not.toHaveProperty('$schema');
      expect(sentSchema).not.toHaveProperty('additionalProperties');
      expect(sentOptions).toEqual({ name: 'PlanAndProposeOutput' });

      expect(harness.invoke).toHaveBeenCalledTimes(1);
      const [sentMessages, sentInvokeOptions] = harness.invoke.mock.calls[0] ?? [];
      expect(sentMessages).toEqual([
        { role: 'system', content: 'Curate real songs matching the requested mood.' },
        { role: 'user', content: 'Calm late-night synth-pop drive, no explicit lyrics.' },
      ]);
      expect(sentInvokeOptions).toMatchObject({ maxRetries: 0 });
      expect(sentInvokeOptions?.signal).toBeInstanceOf(AbortSignal);

      expect(result.title).toBe('Midnight Synth Drive');
      expect('targetDurationSec' in result.constraints).toBe(false);
      expect('targetTrackCount' in result.constraints).toBe(false);
      expect('seedArtists' in result.constraints).toBe(false);
      expect(result.constraints.excludedArtists).toEqual(['Drake']);
      expect(result.proposedTracks).toHaveLength(3);
      expect(result.proposedTracks[0]?.reason).toBe('R'.repeat(MAX_TRACK_REASON_LENGTH));
    });

    it('CA-3, CA-4: boots safely with empty GEMINI_API_KEY in test and rejects with LLM_UNAVAILABLE (503) only on invoke', async () => {
      const harness = createMockFactory(() => {
        throw new Error('Model invoke must not be called when GEMINI_API_KEY is empty');
      });

      @Module({
        providers: [
          { provide: GEMINI_CHAT_MODEL_FACTORY_TOKEN, useValue: harness.modelFactory },
          { provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider },
        ],
        exports: [LLM_PROVIDER_TOKEN],
      })
      class EmptyKeyLlmModule {}

      moduleRef = await Test.createTestingModule({
        imports: [AppConfigModule, EmptyKeyLlmModule],
      })
        .overrideProvider(APP_ENV_TOKEN)
        .useValue(
          parseEnv({
            NODE_ENV: 'test',
            GEMINI_API_KEY: '',
            GEMINI_MODEL: DEFAULT_MODEL,
            HTTP_TIMEOUT_MS: String(DEFAULT_TIMEOUT_MS),
          }),
        )
        .compile();

      const provider = moduleRef.get<LlmProvider>(LLM_PROVIDER_TOKEN);
      expect(provider).toBeInstanceOf(GeminiLlmProvider);
      expect(harness.modelFactory).not.toHaveBeenCalled();

      await expect(
        provider.generateStructured({
          userPrompt: 'Upbeat indie rock morning playlist.',
          schema: fillGapsOutputSchema,
          parse: parseFillGapsOutput,
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof DomainException &&
          error.code === 'LLM_UNAVAILABLE' &&
          error.getStatus() === 503,
      );

      expect(globalFetchSpy).not.toHaveBeenCalled();
      expect(harness.modelFactory).not.toHaveBeenCalled();
      expect(harness.invoke).not.toHaveBeenCalled();
    });

    it('CA-4: allows replacing LLM_PROVIDER_TOKEN with a deterministic fake LlmProvider', async () => {
      const expectedOutput: PlanAndProposeOutput = {
        title: 'Fake Deterministic Mix',
        moodSummary: 'Stable fixture returned directly by the fake LlmProvider.',
        constraints: {
          allowExplicit: false,
          popularityBalance: 'discovery',
          moodTags: ['indie', 'dreamy'],
        },
        proposedTracks: [
          {
            artist: 'Tame Impala',
            title: 'Let It Happen',
            reason: 'Matches the dreamy indie energy.',
          },
        ],
      };

      const onGenerateStructured = vi.fn<(request: LlmStructuredRequest<unknown>) => void>();
      const fakeProvider: LlmProvider = {
        generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
          onGenerateStructured(request);
          return Promise.resolve(validateStructuredOutput<T>(expectedOutput, request));
        },
      };

      @Module({
        providers: [{ provide: LLM_PROVIDER_TOKEN, useValue: fakeProvider }, FakeOnlyConsumer],
        exports: [FakeOnlyConsumer],
      })
      class FakeProviderModule {}

      moduleRef = await Test.createTestingModule({
        imports: [FakeProviderModule],
      }).compile();

      const consumer = moduleRef.get(FakeOnlyConsumer);
      expect(consumer.llmProvider).toBe(fakeProvider);

      const request = {
        userPrompt: 'Dreamy indie playlist.',
        schema: planAndProposeOutputSchema,
        schemaName: 'PlanAndProposeOutput',
        parse: parsePlanAndProposeOutput,
      };
      const result = await consumer.llmProvider.generateStructured(request);

      expect(result).toEqual(expectedOutput);
      expect(onGenerateStructured).toHaveBeenCalledTimes(1);
      expect(onGenerateStructured).toHaveBeenCalledWith(request);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });
});
