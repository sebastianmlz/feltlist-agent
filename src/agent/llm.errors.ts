import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';
import { DomainException } from '@/common';
import type { LlmStructuredRequestWithParser, LlmStructuredRequestWithSchema } from './llm.types';
import { AgentSchemaError } from './schemas';

export const DEFAULT_LLM_SCHEMA_NAME = 'structured_output';

export interface LlmErrorContext {
  timedOut?: boolean;
  aborted?: boolean;
  schemaName?: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  return isRecord(value) ? normalizeObject(value) : value;
}

// Gemini's constrained decoding rejects schemas whose length/range/pattern bounds explode FSM states;
// all of these bounds are still enforced locally by Zod in validateStructuredOutput.
const GEMINI_STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  'additionalProperties',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'pattern',
  'format',
]);

function normalizeObject(node: JsonRecord): JsonRecord {
  const normalized = Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !GEMINI_STRIPPED_SCHEMA_KEYS.has(key))
      .map(([key, value]) => [key, normalize(value)] as const),
  );
  const { anyOf, type } = normalized;
  if (Array.isArray(anyOf) && anyOf.length === 2 && anyOf.every(isRecord)) {
    const branch = anyOf.find((item) => item.type !== 'null');
    if (branch && anyOf.some((item) => item.type === 'null')) {
      delete normalized.anyOf;
      return { ...branch, ...normalized, nullable: true };
    }
  }
  if (Array.isArray(type) && type.length === 2 && type.includes('null')) {
    const other: unknown = type.find((item) => item !== 'null');
    if (typeof other === 'string') return { ...normalized, type: other, nullable: true };
  }
  return normalized;
}

export function toGeminiJsonSchema(schema: z.ZodType<unknown>): JsonRecord {
  return normalizeObject(z.toJSONSchema(schema));
}

// Aplicar Pick por rama conserva la relación entre el parser y el tipo de salida.
type OutputValidation<T> =
  | Pick<LlmStructuredRequestWithSchema<T>, 'schema' | 'parse'>
  | Pick<LlmStructuredRequestWithParser<T>, 'schema' | 'parse'>;

export function validateStructuredOutput<T>(
  raw: unknown,
  request: Pick<LlmStructuredRequestWithParser<T>, 'schema' | 'parse'>,
): T;
export function validateStructuredOutput<T>(raw: unknown, request: OutputValidation<T>): T;
export function validateStructuredOutput<T>(raw: unknown, request: OutputValidation<T>): T {
  if (request.parse) return request.parse(raw);
  const result = request.schema.safeParse(raw);
  if (!result.success) throw result.error;
  return result.data;
}

function errorChain(error: unknown): JsonRecord[] {
  const chain: JsonRecord[] = [];
  for (let depth = 0; depth <= 5 && isRecord(error) && !chain.includes(error); depth++) {
    chain.push(error);
    if (isRecord(error.error)) chain.push(error.error);
    error = error.cause;
  }
  return chain;
}

function isInvalidOutput(error: JsonRecord): boolean {
  return (
    error instanceof AgentSchemaError ||
    error instanceof z.ZodError ||
    error instanceof SyntaxError ||
    error.name === 'OutputParserException'
  );
}

function statusCodes(error: JsonRecord): string[] {
  const responseStatus = isRecord(error.response) ? error.response.status : undefined;
  return [error.status, error.statusCode, error.code, responseStatus]
    .filter((value) => typeof value === 'string' || typeof value === 'number')
    .map((value) => String(value).trim().toUpperCase());
}

function classifyFailure(
  chain: JsonRecord[],
  context?: LlmErrorContext,
): 'timeout' | 'quota' | 'other' {
  if (
    context?.timedOut ||
    context?.aborted ||
    chain.some(({ name }) => name === 'AbortError' || name === 'TimeoutError')
  )
    return 'timeout';

  const codes = chain.flatMap(statusCodes);
  if (codes.includes('429') || codes.includes('RESOURCE_EXHAUSTED')) return 'quota';
  if (
    codes.some((code) => /^(408|504|ETIMEDOUT|DEADLINE_EXCEEDED|UND_ERR_\w+_TIMEOUT)$/.test(code))
  ) {
    return 'timeout';
  }
  if (codes.some((code) => /^(?:[45]\d\d|ECONNREFUSED|ENOTFOUND)$/.test(code))) return 'other';

  // Un número aislado dentro del texto puede ser un conteo de tokens.
  const messages = chain.map(({ message }) => message).filter((value) => typeof value === 'string');
  const timeout = /\b(ETIMEDOUT|DEADLINE_EXCEEDED|UND_ERR_\w+_TIMEOUT|timeout|timed out)\b/i;
  const quota = /\b(RESOURCE_EXHAUSTED|too many requests|quota exceeded|rate limit)\b/i;
  const httpStatus =
    /(?:\b(?:HTTP|status(?: code)?)[: ]+|\[)(429|408|504)\b|^\s*(429|408|504)\s*$/i;
  for (const message of messages) {
    const match = httpStatus.exec(message);
    if (match) return (match[1] ?? match[2]) === '429' ? 'quota' : 'timeout';
  }
  if (messages.some((message) => timeout.test(message))) return 'timeout';
  return messages.some((message) => quota.test(message)) ? 'quota' : 'other';
}

function positiveSeconds(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function retryAfter(chain: JsonRecord[]): number | undefined {
  for (const error of chain) {
    const headers = isRecord(error.response) ? error.response.headers : error.headers;
    const header =
      headers instanceof Headers
        ? headers.get('retry-after')
        : isRecord(headers)
          ? Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1]
          : undefined;
    const seconds = positiveSeconds(header);
    if (seconds) return seconds;

    const details = error.errorDetails ?? error.details;
    const entries: unknown[] = Array.isArray(details) ? details : [];
    for (const item of [error, ...entries]) {
      if (isRecord(item) && typeof item.retryDelay === 'string') {
        const delay = positiveSeconds(/^(\d+)s$/.exec(item.retryDelay)?.[1]);
        if (delay) return delay;
      }
    }
  }
  return undefined;
}

export function mapLlmError(error: unknown, context?: LlmErrorContext): DomainException {
  if (error instanceof DomainException) return error;
  const chain = errorChain(error);
  if (chain.some(isInvalidOutput)) {
    return new DomainException(
      'LLM_UNAVAILABLE',
      'LLM returned invalid structured output',
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
  const failure = classifyFailure(chain, context);
  if (failure === 'timeout') {
    return new DomainException(
      'LLM_UNAVAILABLE',
      'LLM request timed out',
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
  if (failure === 'quota') {
    const retryAfterSec = retryAfter(chain);
    return new DomainException(
      'LLM_QUOTA_EXCEEDED',
      'LLM quota exceeded',
      HttpStatus.TOO_MANY_REQUESTS,
      retryAfterSec ? { retryAfterSec } : undefined,
    );
  }
  return new DomainException(
    'LLM_UNAVAILABLE',
    'LLM provider is currently unavailable',
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}
