import { HttpStatus } from '@nestjs/common';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { DomainException } from '@/common';
import {
  DEFAULT_LLM_SCHEMA_NAME,
  mapLlmError,
  toGeminiJsonSchema,
  validateStructuredOutput,
} from './llm.errors';
import type { LlmErrorContext } from './llm.errors';
import { GEMINI_CHAT_MODEL_FACTORY_TOKEN, LLM_PROVIDER_TOKEN } from './llm.types';
import type {
  ChatModelLike,
  GeminiChatModelFactory,
  LlmMessage,
  LlmProvider,
  LlmStructuredRequest,
  LlmStructuredRequestWithParser,
  LlmStructuredRequestWithSchema,
  StructuredRunnableLike,
} from './llm.types';
import {
  AgentSchemaError,
  fillGapsOutputSchema,
  parseFillGapsOutput,
  parsePlanAndProposeOutput,
  planAndProposeOutputSchema,
} from './schemas';
import type { FillGapsOutput, PlanAndProposeOutput } from './schemas';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectForbiddenKeys(node: unknown, path = '$root'): string[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => collectForbiddenKeys(item, `${path}[${index}]`));
  }
  if (!isRecord(node)) {
    return [];
  }
  const found: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    const nextPath = `${path}.${key}`;
    if (key === '$schema' || key === 'additionalProperties') {
      found.push(nextPath);
    }
    found.push(...collectForbiddenKeys(value, nextPath));
  }
  return found;
}

function createValidTrack(overrides: JsonRecord = {}): JsonRecord {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Warm nostalgic synth-pop groove matching the reflective late-night mood.',
    ...overrides,
  };
}

function createValidConstraints(overrides: JsonRecord = {}): JsonRecord {
  return {
    targetDurationSec: 2700,
    allowExplicit: false,
    popularityBalance: 'balanced',
    moodTags: ['melancholic', 'nocturnal', 'synthwave'],
    seedArtists: ['Daft Punk', 'Tame Impala'],
    excludedArtists: ['Drake'],
    ...overrides,
  };
}

function createValidPlanPayload(overrides: JsonRecord = {}): JsonRecord {
  return {
    title: 'Midnight Neon Drive',
    moodSummary: 'Atmospheric synth-pop and indie electronic tracks for a calm late-night drive.',
    constraints: createValidConstraints(),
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

function expectDomainException(
  error: unknown,
  expected: { code: string; status: HttpStatus; message?: string },
): DomainException {
  expect(error).toBeInstanceOf(DomainException);
  const exception = error as DomainException;
  expect(exception.code).toBe(expected.code);
  expect(exception.getStatus()).toBe(expected.status);
  if (expected.message !== undefined) {
    expect(exception.message).toBe(expected.message);
  }
  return exception;
}

describe('LLM contracts and tokens (llm.types & llm.errors constants)', () => {
  it('CA-1: exposes symbolic DI tokens and default schema name constant', () => {
    expect(typeof LLM_PROVIDER_TOKEN).toBe('symbol');
    expect(typeof GEMINI_CHAT_MODEL_FACTORY_TOKEN).toBe('symbol');
    expect(LLM_PROVIDER_TOKEN).not.toBe(GEMINI_CHAT_MODEL_FACTORY_TOKEN);
    expect(DEFAULT_LLM_SCHEMA_NAME).toBe('structured_output');
  });

  it('CA-1: models LlmStructuredRequest as a discriminated union supporting schema-only and custom parser flows', () => {
    expectTypeOf<LlmMessage>().toEqualTypeOf<{ role: 'system' | 'user'; content: string }>();
    expectTypeOf<LlmStructuredRequestWithSchema<PlanAndProposeOutput>>().toExtend<
      LlmStructuredRequest<PlanAndProposeOutput>
    >();
    expectTypeOf<LlmStructuredRequestWithParser<PlanAndProposeOutput>>().toExtend<
      LlmStructuredRequest<PlanAndProposeOutput>
    >();
    expectTypeOf<LlmProvider['generateStructured']>().toBeFunction();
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

describe('toGeminiJsonSchema', () => {
  it('CA-1: converts planAndProposeOutputSchema and fillGapsOutputSchema without $schema or additionalProperties and collapses nullable anyOf', () => {
    const planSchema = toGeminiJsonSchema(planAndProposeOutputSchema);
    const fillGapsSchema = toGeminiJsonSchema(fillGapsOutputSchema);

    expect(collectForbiddenKeys(planSchema)).toEqual([]);
    expect(collectForbiddenKeys(fillGapsSchema)).toEqual([]);

    expect(planSchema['type']).toBe('object');
    expect(planSchema['required']).toEqual([
      'title',
      'moodSummary',
      'constraints',
      'proposedTracks',
    ]);

    const planProps = planSchema['properties'] as Record<string, JsonRecord>;
    const constraints = planProps['constraints'] as JsonRecord;
    expect(constraints['type']).toBe('object');
    expect(constraints['required']).toEqual(['allowExplicit', 'popularityBalance', 'moodTags']);

    const constraintProps = constraints['properties'] as Record<string, JsonRecord>;
    expect(constraintProps['targetDurationSec']).toEqual({
      type: 'integer',
      minimum: 180,
      maximum: 14_400,
      nullable: true,
    });
    expect(constraintProps['targetTrackCount']).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 50,
      nullable: true,
    });
    expect(constraintProps['seedArtists']).toEqual({
      type: 'array',
      maxItems: 10,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
      },
      nullable: true,
    });
    expect(constraintProps['excludedArtists']).toEqual({
      type: 'array',
      maxItems: 10,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
      },
      nullable: true,
    });
    for (const nullableKey of [
      'targetDurationSec',
      'targetTrackCount',
      'seedArtists',
      'excludedArtists',
    ]) {
      expect(constraintProps[nullableKey]?.['anyOf']).toBeUndefined();
      expect(constraintProps[nullableKey]?.['nullable']).toBe(true);
    }

    expect(constraintProps['popularityBalance']).toEqual({
      type: 'string',
      enum: ['hits', 'balanced', 'discovery'],
    });
    expect(constraintProps['moodTags']).toEqual({
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: 40,
      },
    });

    const proposedTracks = planProps['proposedTracks'] as JsonRecord;
    expect(proposedTracks['type']).toBe('array');
    expect(proposedTracks['minItems']).toBe(1);
    expect(proposedTracks['maxItems']).toBe(75);
    expect(proposedTracks['items']).toMatchObject({
      type: 'object',
      required: ['artist', 'title', 'reason'],
    });

    expect(fillGapsSchema['type']).toBe('object');
    expect(fillGapsSchema['required']).toEqual(['proposedTracks']);
    const fillGapsProps = fillGapsSchema['properties'] as Record<string, JsonRecord>;
    expect(fillGapsProps['proposedTracks']).toEqual(proposedTracks);
  });

  it('CA-1: normalizes simple schemas, inverted anyOf nullable unions, type arrays, and preserves sibling metadata', () => {
    const simpleSchema = z.object({
      playlistName: z.string().min(1),
      tags: z.array(z.string()),
      allowExplicit: z.boolean(),
      invertedAnyOf: z.union([z.null(), z.string().min(1)]),
      nullableTypeArray: z.union([z.null(), z.string()]),
      describedNullable: z.union([z.string().min(1), z.null()]).describe('Optional curator note'),
    });

    const normalized = toGeminiJsonSchema(simpleSchema);
    expect(collectForbiddenKeys(normalized)).toEqual([]);

    const props = normalized['properties'] as Record<string, JsonRecord>;
    expect(props['playlistName']).toEqual({ type: 'string', minLength: 1 });
    expect(props['tags']).toEqual({ type: 'array', items: { type: 'string' } });
    expect(props['allowExplicit']).toEqual({ type: 'boolean' });
    expect(props['invertedAnyOf']).toEqual({
      type: 'string',
      minLength: 1,
      nullable: true,
    });
    expect(props['nullableTypeArray']).toEqual({
      type: 'string',
      nullable: true,
    });
    expect(props['describedNullable']).toEqual({
      type: 'string',
      minLength: 1,
      nullable: true,
      description: 'Optional curator note',
    });
  });

  it('CA-1: returns a fresh normalized copy without mutating the original z.toJSONSchema output', () => {
    const original = z.toJSONSchema(planAndProposeOutputSchema) as JsonRecord;
    const snapshot = structuredClone(original);

    const normalized = toGeminiJsonSchema(planAndProposeOutputSchema);

    expect(normalized).not.toBe(original);
    expect(original).toEqual(snapshot);
    expect(original['$schema']).toBeDefined();
    expect(original['additionalProperties']).toBe(false);
    expect(collectForbiddenKeys(normalized)).toEqual([]);
  });

  it('CA-2: throws when schema contains a transform not representable in JSON Schema', () => {
    const transformSchema = z.object({
      label: z.string().transform((value) => value.trim().toUpperCase()),
    });

    expect(() => toGeminiJsonSchema(transformSchema)).toThrow();
  });
});

describe('validateStructuredOutput', () => {
  it('CA-1: validates against schema directly when parse is omitted and trims strings', () => {
    const customSchema = z.object({
      mood: z.string().trim().min(1),
      trackCount: z.number().int().min(1),
    });

    const result = validateStructuredOutput(
      { mood: '  late-night synthwave  ', trackCount: 12 },
      { schema: customSchema },
    );

    expect(result).toEqual({ mood: 'late-night synthwave', trackCount: 12 });
    expectTypeOf(result).toEqualTypeOf<{ mood: string; trackCount: number }>();
  });

  it('CA-2: throws ZodError when raw payload violates schema and parse is omitted', () => {
    const customSchema = z.object({
      mood: z.string().trim().min(1),
      trackCount: z.number().int().min(1),
    });

    expect(() =>
      validateStructuredOutput({ mood: '   ', trackCount: 0 }, { schema: customSchema }),
    ).toThrow(z.ZodError);
  });

  it('CA-1: delegates to tolerant parsePlanAndProposeOutput repairing minor defects before returning normalized output', () => {
    const longReason = 'R'.repeat(240);
    const raw = createValidPlanPayload({
      debugNote: 'extra field emitted by Gemini',
      constraints: createValidConstraints({
        targetDurationSec: null,
        seedArtists: [],
      }),
      proposedTracks: [
        createValidTrack({ reason: longReason, extraTrackField: true }),
        createValidTrack({
          artist: 'Tame Impala',
          title: 'Let It Happen',
          reason: 'Hypnotic psychedelic build.',
        }),
      ],
    });

    const parsed = validateStructuredOutput(raw, {
      schema: planAndProposeOutputSchema,
      parse: parsePlanAndProposeOutput,
    });

    expectTypeOf(parsed).toEqualTypeOf<PlanAndProposeOutput>();
    expect('debugNote' in parsed).toBe(false);
    expect('targetDurationSec' in parsed.constraints).toBe(false);
    expect('seedArtists' in parsed.constraints).toBe(false);
    expect(parsed.proposedTracks[0]?.reason).toHaveLength(200);
    expect(parsed.proposedTracks[1]?.artist).toBe('Tame Impala');
  });

  it('CA-2: throws AgentSchemaError when tolerant parse receives an unusable payload', () => {
    const unusable = createValidPlanPayload({ proposedTracks: [] });

    expect(() =>
      validateStructuredOutput(unusable, {
        schema: planAndProposeOutputSchema,
        parse: parsePlanAndProposeOutput,
      }),
    ).toThrow(AgentSchemaError);
  });

  it('CA-1: supports parseFillGapsOutput and throws AgentSchemaError for null or empty payload', () => {
    const valid = validateStructuredOutput(
      {
        extra: 'ignore-me',
        proposedTracks: [
          createValidTrack({
            artist: 'Soda Stereo',
            title: 'De Música Ligera',
            reason: 'Classic energy lift for gap fill.',
          }),
        ],
      },
      {
        schema: fillGapsOutputSchema,
        parse: parseFillGapsOutput,
      },
    );

    expectTypeOf(valid).toEqualTypeOf<FillGapsOutput>();
    expect(valid.proposedTracks).toHaveLength(1);
    expect(valid.proposedTracks[0]?.artist).toBe('Soda Stereo');

    expect(() =>
      validateStructuredOutput(null, {
        schema: fillGapsOutputSchema,
        parse: parseFillGapsOutput,
      }),
    ).toThrow(AgentSchemaError);
  });
});

describe('mapLlmError', () => {
  it('CA-2: returns an existing DomainException unchanged (idempotency)', () => {
    const original = new DomainException(
      'LLM_QUOTA_EXCEEDED',
      'Already mapped quota error',
      HttpStatus.TOO_MANY_REQUESTS,
      { retryAfterSec: 15 },
    );

    const mapped = mapLlmError(original, { timedOut: true });

    expect(mapped).toBe(original);
    expect(mapped.code).toBe('LLM_QUOTA_EXCEEDED');
    expect(mapped.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(mapped.details).toEqual({ retryAfterSec: 15 });
  });

  it('CA-2: maps quota and rate limit errors across shapes to LLM_QUOTA_EXCEEDED 429', () => {
    const quotaInputs: unknown[] = [
      { status: 429 },
      { statusCode: 429 },
      { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } },
      new Error('[GoogleGenerativeAI Error]: [429 Too Many Requests] Quota exceeded'),
      new Error('outer failure', { cause: { status: 429 } }),
      new Error('Rate limit hit while calling Gemini'),
    ];

    for (const input of quotaInputs) {
      const exception = expectDomainException(mapLlmError(input), {
        code: 'LLM_QUOTA_EXCEEDED',
        status: HttpStatus.TOO_MANY_REQUESTS,
        message: 'LLM quota exceeded',
      });
      expect(exception.details).toBeUndefined();
    }

    const withRetryAfter = expectDomainException(
      mapLlmError({ response: { status: 429, headers: { 'retry-after': '45' } } }),
      {
        code: 'LLM_QUOTA_EXCEEDED',
        status: HttpStatus.TOO_MANY_REQUESTS,
        message: 'LLM quota exceeded',
      },
    );
    expect(withRetryAfter.details).toEqual({ retryAfterSec: 45 });
  });

  it.each(['abc', '0', '-5', '   ', '  -5  ', ' 0 '])(
    'CA-2: omits details when retry-after header is invalid (%s)',
    (headerValue) => {
      const exception = expectDomainException(
        mapLlmError({ response: { status: 429, headers: { 'retry-after': headerValue } } }),
        {
          code: 'LLM_QUOTA_EXCEEDED',
          status: HttpStatus.TOO_MANY_REQUESTS,
          message: 'LLM quota exceeded',
        },
      );
      expect(exception.details).toBeUndefined();
    },
  );

  it.each([
    ['RETRY-AFTER', '30', 30],
    ['ReTrY-aFtEr', '12', 12],
    ['Retry-After', '  45  ', 45],
    ['retry-after', ' 60 ', 60],
  ])(
    'CA-2: parses case-insensitive Retry-After header (%s: %s) and trims whitespace',
    (headerName, headerValue, expectedSeconds) => {
      const exception = expectDomainException(
        mapLlmError({ response: { status: 429, headers: { [headerName]: headerValue } } }),
        {
          code: 'LLM_QUOTA_EXCEEDED',
          status: HttpStatus.TOO_MANY_REQUESTS,
          message: 'LLM quota exceeded',
        },
      );
      expect(exception.details).toEqual({ retryAfterSec: expectedSeconds });
    },
  );

  it('CA-2: prioritizes explicit structured 429 quota status over timeout keywords in message', () => {
    const cases: Array<{ error: unknown; expectedRetryAfterSec?: number }> = [
      { error: { status: 429, message: 'Quota exceeded before request timeout' } },
      { error: { statusCode: 429, message: 'Rate limit wait hit deadline' } },
      {
        error: {
          response: { status: 429, headers: { 'Retry-After': ' 20 ' } },
          message: 'Upstream timed out while throttling',
        },
        expectedRetryAfterSec: 20,
      },
      {
        error: {
          error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'DEADLINE_EXCEEDED' },
        },
      },
      { error: new Error('Request timeout while retrying', { cause: { status: 429 } }) },
    ];

    for (const testCase of cases) {
      const exception = expectDomainException(mapLlmError(testCase.error), {
        code: 'LLM_QUOTA_EXCEEDED',
        status: HttpStatus.TOO_MANY_REQUESTS,
        message: 'LLM quota exceeded',
      });
      expect(exception.details).toEqual(
        testCase.expectedRetryAfterSec !== undefined
          ? { retryAfterSec: testCase.expectedRetryAfterSec }
          : undefined,
      );
    }
  });

  it('CA-2: prioritizes structured timeout status over quota keywords in message', () => {
    const cases: unknown[] = [
      { status: 504, message: 'Gateway timeout after rate limit check' },
      { statusCode: 408, message: 'Quota exceeded message in timeout body' },
    ];

    for (const input of cases) {
      const exception = expectDomainException(mapLlmError(input), {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.GATEWAY_TIMEOUT,
        message: 'LLM request timed out',
      });
      expect(exception.details).toBeUndefined();
    }
  });

  it('CA-2: does not misclassify "429 tokens" messages as quota errors', () => {
    const cases: unknown[] = [
      { status: 500, message: 'Failed after processing 429 tokens' },
      { status: 400, message: 'Prompt exceeded 429 tokens limit' },
      new Error('Unexpected finish after 429 tokens'),
    ];

    for (const input of cases) {
      const exception = expectDomainException(mapLlmError(input), {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM provider is currently unavailable',
      });
      expect(exception.details).toBeUndefined();
    }
  });

  it('CA-2: maps timeout and abort contexts/errors to LLM_UNAVAILABLE 504', () => {
    const timeoutError = new Error('Request expired');
    timeoutError.name = 'TimeoutError';

    const cases: Array<{ error: unknown; context?: LlmErrorContext }> = [
      { error: new Error('downstream wait'), context: { timedOut: true } },
      { error: new Error('cancelled by caller'), context: { aborted: true } },
      { error: new DOMException('Aborted', 'AbortError') },
      { error: timeoutError },
      { error: { code: 'ETIMEDOUT' } },
      { error: { status: 504 } },
      { error: { status: 408 } },
      { error: new Error('DEADLINE_EXCEEDED') },
    ];

    for (const testCase of cases) {
      const exception = expectDomainException(mapLlmError(testCase.error, testCase.context), {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.GATEWAY_TIMEOUT,
        message: 'LLM request timed out',
      });
      expect(exception.details).toBeUndefined();
    }
  });

  it('CA-2: maps invalid structured output errors to LLM_UNAVAILABLE 503', () => {
    const schemaError = new AgentSchemaError('PlanAndProposeOutput', [
      { path: 'proposedTracks', message: 'Too small', code: 'too_small' },
    ]);
    const zodResult = z.object({ title: z.string() }).safeParse({ title: 123 });
    if (zodResult.success) {
      throw new Error('Expected Zod validation failure');
    }
    const outputParserError = new Error('Failed to parse JSON');
    outputParserError.name = 'OutputParserException';

    const cases: unknown[] = [
      schemaError,
      zodResult.error,
      new SyntaxError('Unexpected token'),
      outputParserError,
    ];

    for (const input of cases) {
      const exception = expectDomainException(mapLlmError(input), {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM returned invalid structured output',
      });
      expect(exception.details).toBeUndefined();
    }
  });

  it('CA-2: maps auth, server, network, cyclic, and primitive errors to LLM_UNAVAILABLE 503 without leaking secrets or prompts', () => {
    const fakeApiKey = 'AIzaSyFakeSecretKey987654321';
    const fakePrompt = 'secret user prompt for rainy indie drive';

    const cyclic: { message: string; cause?: unknown } = {
      message: `upstream failure with key ${fakeApiKey} and prompt "${fakePrompt}"`,
    };
    cyclic.cause = cyclic;

    const cases: unknown[] = [
      Object.assign(new Error(`401 API key invalid: ${fakeApiKey}`), { status: 401 }),
      { status: 403, message: `Forbidden for key ${fakeApiKey}` },
      { status: 500, message: `Internal error echoing ${fakePrompt}` },
      { status: 503, message: 'Service Unavailable' },
      { code: 'ECONNREFUSED', message: `connect failed for ${fakeApiKey}` },
      cyclic,
      'boom',
    ];

    for (const input of cases) {
      const exception = expectDomainException(mapLlmError(input), {
        code: 'LLM_UNAVAILABLE',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'LLM provider is currently unavailable',
      });
      expect(exception.details).toBeUndefined();
      expect(exception.message).not.toContain(fakeApiKey);
      expect(exception.message).not.toContain(fakePrompt);
      expect(exception.message).not.toContain('boom');
    }
  });
});
