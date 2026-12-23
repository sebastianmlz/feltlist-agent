import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { DomainException } from '@/common';
import { AppConfigService, parseEnv } from '@/config';
import { DEFAULT_LLM_SCHEMA_NAME, toGeminiJsonSchema } from './llm.errors';
import {
  GeminiLlmProvider,
  createGeminiChatModel,
  defaultGeminiChatModelFactory,
} from './llm.provider';
import type {
  ChatModelLike,
  GeminiChatModelFactory,
  GeminiChatModelFactoryConfig,
  LlmMessage,
  StructuredInvokeOptions,
  StructuredRunnableLike,
} from './llm.types';
import {
  fillGapsOutputSchema,
  parseFillGapsOutput,
  parsePlanAndProposeOutput,
  planAndProposeOutputSchema,
} from './schemas';
import type { FillGapsOutput, PlanAndProposeOutput } from './schemas';

type JsonRecord = Record<string, unknown>;

const DEFAULT_API_KEY = 'test-key-offline';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TIMEOUT_MS = 8000;

function createConfig(overrides: Partial<Record<string, string>> = {}): AppConfigService {
  return new AppConfigService(
    parseEnv({
      NODE_ENV: 'test',
      GEMINI_API_KEY: DEFAULT_API_KEY,
      GEMINI_MODEL: DEFAULT_MODEL,
      HTTP_TIMEOUT_MS: String(DEFAULT_TIMEOUT_MS),
      ...overrides,
    }),
  );
}

interface MockFactoryHarness {
  modelFactory: ReturnType<typeof vi.fn<GeminiChatModelFactory>>;
  withStructuredOutput: ReturnType<typeof vi.fn<ChatModelLike['withStructuredOutput']>>;
  invoke: ReturnType<typeof vi.fn<StructuredRunnableLike['invoke']>>;
}

function createMockFactory(
  impl: StructuredRunnableLike['invoke'] = () => Promise.resolve({}),
): MockFactoryHarness {
  const invoke = vi.fn<StructuredRunnableLike['invoke']>(impl);
  const withStructuredOutput = vi.fn<ChatModelLike['withStructuredOutput']>(() => ({ invoke }));
  const modelFactory = vi.fn<GeminiChatModelFactory>(() => ({ withStructuredOutput }));
  return { modelFactory, withStructuredOutput, invoke };
}

function createValidTrack(overrides: JsonRecord = {}): JsonRecord {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Warm nostalgic synth-pop groove matching the reflective late-night mood.',
    ...overrides,
  };
}

function createValidPlanPayload(overrides: JsonRecord = {}): JsonRecord {
  return {
    title: 'Midnight Neon Drive',
    moodSummary: 'Atmospheric synth-pop and indie electronic tracks for a calm late-night drive.',
    constraints: {
      targetDurationSec: 2700,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['melancholic', 'nocturnal', 'synthwave'],
      seedArtists: ['Daft Punk', 'Tame Impala'],
      excludedArtists: ['Drake'],
    },
    proposedTracks: [
      createValidTrack(),
      createValidTrack({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build that keeps momentum gentle and immersive.',
      }),
      createValidTrack({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Iconic guitar hook that lifts the energy cleanly without harsh vocals.',
      }),
    ],
    ...overrides,
  };
}

async function expectDomainRejection(
  promise: Promise<unknown>,
  expected: { code: string; status: HttpStatus; message?: string },
): Promise<DomainException> {
  try {
    await promise;
    expect.unreachable(`Expected DomainException(${expected.code}, ${expected.status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainException);
    const exception = error as DomainException;
    expect(exception.code).toBe(expected.code);
    expect(exception.getStatus()).toBe(expected.status);
    if (expected.message !== undefined) {
      expect(exception.message).toBe(expected.message);
    }
    return exception;
  }
}

function isRecord(value: unknown): value is JsonRecord {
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

describe('GeminiLlmProvider', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('CA-1: validates custom Zod schema directly, passes normalized JSON Schema and messages with maxRetries: 0', async () => {
    const customSchema = z.object({
      mood: z.string().trim().min(1),
      trackCount: z.number().int().min(1),
    });
    const harness = createMockFactory(() =>
      Promise.resolve({ mood: '  late-night synthwave  ', trackCount: 12 }),
    );
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const result = await provider.generateStructured({
      systemPrompt: '  You are a music curator.  ',
      userPrompt: '  Give me a calm synthwave drive.  ',
      schema: customSchema,
      schemaName: 'CustomPlan',
    });

    expectTypeOf(result).toEqualTypeOf<{ mood: string; trackCount: number }>();
    expect(result).toEqual({ mood: 'late-night synthwave', trackCount: 12 });

    expect(harness.modelFactory).toHaveBeenCalledTimes(1);
    const factoryConfig: GeminiChatModelFactoryConfig | undefined =
      harness.modelFactory.mock.calls[0]?.[0];
    expect(factoryConfig).toEqual({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
    });
    expect(factoryConfig && 'temperature' in factoryConfig).toBe(false);

    expect(harness.withStructuredOutput).toHaveBeenCalledTimes(1);
    const [passedSchema, schemaConfig] = harness.withStructuredOutput.mock.calls[0] ?? [];
    expect(passedSchema).not.toBe(customSchema);
    expect(passedSchema).toEqual({
      type: 'object',
      properties: {
        mood: { type: 'string', minLength: 1 },
        trackCount: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ['mood', 'trackCount'],
    });
    expect(collectKeys(passedSchema)).not.toContain('$schema');
    expect(collectKeys(passedSchema)).not.toContain('additionalProperties');
    expect(schemaConfig).toEqual({ name: 'CustomPlan' });

    expect(harness.invoke).toHaveBeenCalledTimes(1);
    const [messages, invokeOptions] = harness.invoke.mock.calls[0] ?? [];
    expect(messages).toEqual<readonly LlmMessage[]>([
      { role: 'system', content: 'You are a music curator.' },
      { role: 'user', content: 'Give me a calm synthwave drive.' },
    ]);
    expect(invokeOptions?.maxRetries).toBe(0);
    expect(invokeOptions?.signal).toBeInstanceOf(AbortSignal);
  });

  it('CA-1: defaults schemaName to DEFAULT_LLM_SCHEMA_NAME when omitted or blank', async () => {
    const schema = z.object({ tag: z.string() });
    const harness = createMockFactory(() => Promise.resolve({ tag: 'chill' }));
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    await provider.generateStructured({ userPrompt: 'Calm prompt', schema });
    await provider.generateStructured({ userPrompt: 'Another prompt', schema, schemaName: '   ' });

    expect(harness.withStructuredOutput.mock.calls[0]?.[1]).toEqual({
      name: DEFAULT_LLM_SCHEMA_NAME,
    });
    expect(harness.withStructuredOutput.mock.calls[1]?.[1]).toEqual({
      name: DEFAULT_LLM_SCHEMA_NAME,
    });
  });

  it('CA-1: supports tolerant parsePlanAndProposeOutput repairing minor defects in a single call', async () => {
    const longReason = 'R'.repeat(240);
    const rawPayload = createValidPlanPayload({
      debugNote: 'extra field emitted by Gemini',
      constraints: {
        targetDurationSec: null,
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['melancholic', 'nocturnal'],
        seedArtists: [],
        excludedArtists: ['Drake'],
      },
      proposedTracks: [
        createValidTrack({ reason: longReason, extraTrackField: true }),
        createValidTrack({
          artist: 'Tame Impala',
          title: 'Let It Happen',
          reason: 'Hypnotic psychedelic build.',
        }),
        createValidTrack({
          artist: 'Soda Stereo',
          title: 'De Música Ligera',
          reason: 'Classic guitar hook for momentum.',
        }),
      ],
    });
    const harness = createMockFactory(() => Promise.resolve(rawPayload));
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const parsed = await provider.generateStructured({
      userPrompt: 'Late night synth-pop drive',
      schema: planAndProposeOutputSchema,
      schemaName: 'PlanAndProposeOutput',
      parse: parsePlanAndProposeOutput,
    });

    expectTypeOf(parsed).toEqualTypeOf<PlanAndProposeOutput>();
    expect(harness.invoke).toHaveBeenCalledTimes(1);

    const passedSchema = harness.withStructuredOutput.mock.calls[0]?.[0];
    expect(passedSchema).not.toBe(planAndProposeOutputSchema);
    expect(collectKeys(passedSchema)).not.toContain('$schema');
    expect(collectKeys(passedSchema)).not.toContain('additionalProperties');
    expect(collectKeys(passedSchema)).not.toContain('anyOf');

    expect('debugNote' in parsed).toBe(false);
    expect('targetDurationSec' in parsed.constraints).toBe(false);
    expect('seedArtists' in parsed.constraints).toBe(false);
    expect(parsed.proposedTracks).toHaveLength(3);
    expect(parsed.proposedTracks[0]?.reason).toHaveLength(200);
    expect(parsed.proposedTracks[1]?.artist).toBe('Tame Impala');
    expect(parsed.proposedTracks[2]?.artist).toBe('Soda Stereo');
  });

  it('CA-1: supports tolerant parseFillGapsOutput in a single call', async () => {
    const rawPayload = {
      unexpected: 'ignore-me',
      proposedTracks: [
        createValidTrack({
          artist: 'Soda Stereo',
          title: 'De Música Ligera',
          reason: 'Classic energy lift for gap fill.',
        }),
      ],
    };
    const harness = createMockFactory(() => Promise.resolve(rawPayload));
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const parsed = await provider.generateStructured({
      userPrompt: 'Need one more rock anthem',
      schema: fillGapsOutputSchema,
      schemaName: 'FillGapsOutput',
      parse: parseFillGapsOutput,
    });

    expectTypeOf(parsed).toEqualTypeOf<FillGapsOutput>();
    expect(harness.invoke).toHaveBeenCalledTimes(1);
    expect(parsed.proposedTracks).toHaveLength(1);
    expect(parsed.proposedTracks[0]?.title).toBe('De Música Ligera');
  });

  it('CA-1: omits system message when systemPrompt is missing or blank and caches models by temperature', async () => {
    const schema = z.object({ title: z.string() });
    const harness = createMockFactory(() => Promise.resolve({ title: 'Night Drive' }));
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    expect(harness.modelFactory).not.toHaveBeenCalled();

    await provider.generateStructured({ userPrompt: 'First call', schema });
    await provider.generateStructured({
      systemPrompt: '   ',
      userPrompt: 'Second call',
      schema,
    });
    await provider.generateStructured({
      userPrompt: 'Warm call 1',
      schema,
      temperature: 0.4,
    });
    await provider.generateStructured({
      userPrompt: 'Warm call 2',
      schema,
      temperature: 0.4,
    });
    await provider.generateStructured({
      userPrompt: 'Creative call',
      schema,
      temperature: 0.9,
    });

    expect(harness.invoke.mock.calls[0]?.[0]).toEqual([{ role: 'user', content: 'First call' }]);
    expect(harness.invoke.mock.calls[1]?.[0]).toEqual([{ role: 'user', content: 'Second call' }]);
    expect(harness.modelFactory).toHaveBeenCalledTimes(3);
    expect(harness.modelFactory.mock.calls[0]?.[0]).toEqual({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
    });
    expect(harness.modelFactory.mock.calls[1]?.[0]).toEqual({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
      temperature: 0.4,
    });
    expect(harness.modelFactory.mock.calls[2]?.[0]).toEqual({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
      temperature: 0.9,
    });
  });

  it('CA-3: performs exactly one invoke with no hidden retries on 429 quota error', async () => {
    const secretPrompt = 'ultra secret user playlist mood';
    const harness = createMockFactory(() =>
      Promise.reject(
        Object.assign(
          new Error(`Rate limit for key ${DEFAULT_API_KEY} and prompt ${secretPrompt}`),
          {
            response: {
              status: 429,
              headers: { 'retry-after': '30' },
            },
          },
        ),
      ),
    );
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const exception = await expectDomainRejection(
      provider.generateStructured({
        userPrompt: secretPrompt,
        schema: z.object({ title: z.string() }),
      }),
      {
        code: 'LLM_QUOTA_EXCEEDED',
        status: HttpStatus.TOO_MANY_REQUESTS,
        message: 'LLM quota exceeded',
      },
    );

    expect(exception.details).toEqual({ retryAfterSec: 30 });
    expect(exception.message).not.toContain(DEFAULT_API_KEY);
    expect(exception.message).not.toContain(secretPrompt);
    expect(harness.invoke).toHaveBeenCalledTimes(1);
    expect(harness.invoke.mock.calls[0]?.[1]?.maxRetries).toBe(0);
  });

  it('CA-3: performs exactly one invoke with no hidden retries on 500 server error', async () => {
    const secretPrompt = 'sensitive rainy drive prompt';
    const harness = createMockFactory(() =>
      Promise.reject(
        Object.assign(
          new Error(`Internal error leaking ${DEFAULT_API_KEY} and ${secretPrompt}`),
          { status: 500 },
        ),
      ),
    );
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const exception = await expectDomainRejection(
      provider.generateStructured({
        userPrompt: secretPrompt,
        schema: z.object({ title: z.string() }),
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM provider is currently unavailable',
      },
    );

    expect(exception.details).toBeUndefined();
    expect(exception.message).not.toContain(DEFAULT_API_KEY);
    expect(exception.message).not.toContain(secretPrompt);
    expect(harness.invoke).toHaveBeenCalledTimes(1);
  });

  it('CA-3: performs exactly one invoke when parsePlanAndProposeOutput or schema.safeParse rejects payload', async () => {
    const parseHarness = createMockFactory(() =>
      Promise.resolve(createValidPlanPayload({ proposedTracks: [] })),
    );
    const parseProvider = new GeminiLlmProvider(createConfig(), parseHarness.modelFactory);

    await expectDomainRejection(
      parseProvider.generateStructured({
        userPrompt: 'Plan playlist',
        schema: planAndProposeOutputSchema,
        parse: parsePlanAndProposeOutput,
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM returned invalid structured output',
      },
    );
    expect(parseHarness.invoke).toHaveBeenCalledTimes(1);

    const schemaHarness = createMockFactory(() => Promise.resolve({ mood: '   ', trackCount: 0 }));
    const schemaProvider = new GeminiLlmProvider(createConfig(), schemaHarness.modelFactory);

    await expectDomainRejection(
      schemaProvider.generateStructured({
        userPrompt: 'Plan mood',
        schema: z.object({
          mood: z.string().trim().min(1),
          trackCount: z.number().int().min(1),
        }),
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM returned invalid structured output',
      },
    );
    expect(schemaHarness.invoke).toHaveBeenCalledTimes(1);
  });

  it('CA-2: rejects hanging invoke with 504, aborts internal signal, and leaves no unhandled rejection', async () => {
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    let rejectHanging: ((reason?: unknown) => void) | undefined;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const harness = createMockFactory((_input, options?: StructuredInvokeOptions) => {
        receivedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectHanging = reject;
        });
      });
      const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

      const promise = provider.generateStructured({
        userPrompt: 'Hanging prompt',
        schema: z.object({ title: z.string() }),
        timeoutMs: 25,
      });
      const assertion = expectDomainRejection(promise, {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.GATEWAY_TIMEOUT,
        message: 'LLM request timed out',
      });

      await vi.advanceTimersByTimeAsync(25);
      await assertion;

      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(receivedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Un rechazo tardío de la promesa perdedora no debe quedar sin manejar.
      rejectHanging?.(new Error('late SDK failure'));
      await Promise.resolve();
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each([0, -10, Number.NaN, Number.POSITIVE_INFINITY])(
    'CA-2: falls back to AppConfigService.httpTimeoutMs when timeoutMs is invalid (%s)',
    async (invalidTimeoutMs) => {
      vi.useFakeTimers();
      const harness = createMockFactory(() => new Promise(() => undefined));
      const provider = new GeminiLlmProvider(
        createConfig({ HTTP_TIMEOUT_MS: '5000' }),
        harness.modelFactory,
      );

      let settled = false;
      const promise = provider.generateStructured({
        userPrompt: 'Timeout fallback prompt',
        schema: z.object({ title: z.string() }),
        timeoutMs: invalidTimeoutMs,
      });
      void promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      const assertion = expectDomainRejection(promise, {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.GATEWAY_TIMEOUT,
        message: 'LLM request timed out',
      });

      await vi.advanceTimersByTimeAsync(4999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(harness.invoke).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('CA-3: fails fast with 0 calls when geminiApiKey is empty or blank', async () => {
    const harness = createMockFactory();
    const provider = new GeminiLlmProvider(
      createConfig({ GEMINI_API_KEY: '' }),
      harness.modelFactory,
    );

    await expectDomainRejection(
      provider.generateStructured({
        userPrompt: 'Indie drive',
        schema: z.object({ title: z.string() }),
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'Gemini API key is not configured',
      },
    );

    expect(harness.modelFactory).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled();
  });

  it('CA-3: fails fast with 0 calls when userPrompt is empty or whitespace', async () => {
    const harness = createMockFactory();
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    await expectDomainRejection(
      provider.generateStructured({
        userPrompt: '   ',
        schema: z.object({ title: z.string() }),
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM prompt must not be empty',
      },
    );

    expect(harness.modelFactory).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled();
  });

  it('CA-3: fails fast with 504 and 0 calls when request.signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const harness = createMockFactory();
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    await expectDomainRejection(
      provider.generateStructured({
        userPrompt: 'Already cancelled',
        schema: z.object({ title: z.string() }),
        signal: controller.signal,
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.GATEWAY_TIMEOUT,
        message: 'LLM request timed out',
      },
    );

    expect(harness.modelFactory).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled();
  });

  it('CA-2: aborts in-flight call with 504 and removes abort listener on cleanup', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const removeListenerSpy = vi.spyOn(controller.signal, 'removeEventListener');
    let receivedSignal: AbortSignal | undefined;

    const harness = createMockFactory((_input, options?: StructuredInvokeOptions) => {
      receivedSignal = options?.signal;
      return new Promise(() => undefined);
    });
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const promise = provider.generateStructured({
      userPrompt: 'Cancel mid-flight',
      schema: z.object({ title: z.string() }),
      signal: controller.signal,
    });
    const assertion = expectDomainRejection(promise, {
      code: 'LLM_UNAVAILABLE',
      status: HttpStatus.GATEWAY_TIMEOUT,
      message: 'LLM request timed out',
    });

    await Promise.resolve();
    controller.abort();
    await assertion;

    expect(harness.invoke).toHaveBeenCalledTimes(1);
    expect(receivedSignal?.aborted).toBe(true);
    expect(removeListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: fails with 503 and 0 calls when schema cannot be converted to JSON Schema', async () => {
    const transformSchema = z.object({
      label: z.string().transform((value) => value.toUpperCase()),
    });
    const harness = createMockFactory();
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    await expectDomainRejection(
      provider.generateStructured({
        userPrompt: 'Unserializable schema',
        schema: transformSchema,
      }),
      {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM provider is currently unavailable',
      },
    );

    expect(harness.modelFactory).not.toHaveBeenCalled();
    expect(harness.invoke).not.toHaveBeenCalled();
  });

  it('CA-3: cleans up timeout timer when invoke resolves before timeout', async () => {
    vi.useFakeTimers();
    const harness = createMockFactory(() => Promise.resolve({ title: 'Fast Track' }));
    const provider = new GeminiLlmProvider(createConfig(), harness.modelFactory);

    const result = await provider.generateStructured({
      userPrompt: 'Fast response',
      schema: z.object({ title: z.string() }),
      timeoutMs: 5000,
    });

    expect(result).toEqual({ title: 'Fast Track' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createGeminiChatModel and defaultGeminiChatModelFactory', () => {
  it('CA-4: constructs ChatGoogleGenerativeAI offline with maxRetries set to 0 and optional temperature', () => {
    const model = createGeminiChatModel({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
      temperature: 0.3,
    });

    expect(model.model).toBe(DEFAULT_MODEL);
    expect(model.caller).toMatchObject({ maxRetries: 0 });
    expect(model.temperature).toBe(0.3);

    const defaultTempModel = createGeminiChatModel({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
    });
    expect(defaultTempModel.model).toBe(DEFAULT_MODEL);
    expect(defaultTempModel.caller).toMatchObject({ maxRetries: 0 });
    expect(defaultTempModel.temperature).toBeUndefined();
    expect(typeof defaultGeminiChatModelFactory).toBe('function');
  });

  it('CA-4: wraps withStructuredOutput offline via defaultGeminiChatModelFactory without network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected network call while building structured runnable offline');
    });

    const chatModel = defaultGeminiChatModelFactory({
      apiKey: DEFAULT_API_KEY,
      model: DEFAULT_MODEL,
      maxRetries: 0,
      temperature: 0.3,
    });
    const jsonSchema = toGeminiJsonSchema(planAndProposeOutputSchema);
    const realRunnable = chatModel.withStructuredOutput(jsonSchema, {
      name: 'PlanAndProposeOutput',
    });

    expect(typeof realRunnable.invoke).toBe('function');
    expect(fetchSpy).not.toHaveBeenCalled();

    const innerInvoke = vi.fn().mockResolvedValue({ title: 'Instant Crush' });
    const withStructuredOutputSpy = vi
      .spyOn(ChatGoogleGenerativeAI.prototype, 'withStructuredOutput')
      .mockReturnValue({ invoke: innerInvoke } as unknown as ReturnType<
        ChatGoogleGenerativeAI['withStructuredOutput']
      >);

    const wrappedRunnable = chatModel.withStructuredOutput(jsonSchema, {
      name: 'PlanAndProposeOutput',
    });
    const messages: readonly LlmMessage[] = [
      { role: 'system', content: 'Curate real songs.' },
      { role: 'user', content: 'Late-night synthwave drive.' },
    ];
    const controller = new AbortController();
    const result = await wrappedRunnable.invoke(messages, {
      signal: controller.signal,
      maxRetries: 0,
    });

    expect(withStructuredOutputSpy).toHaveBeenCalledWith(jsonSchema, {
      name: 'PlanAndProposeOutput',
    });
    expect(innerInvoke).toHaveBeenCalledTimes(1);
    expect(innerInvoke).toHaveBeenCalledWith(
      [
        { role: 'system', content: 'Curate real songs.' },
        { role: 'user', content: 'Late-night synthwave drive.' },
      ],
      { signal: controller.signal, maxRetries: 0 },
    );
    expect(innerInvoke.mock.calls[0]?.[0]).not.toBe(messages);
    expect(result).toEqual({ title: 'Instant Crush' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
