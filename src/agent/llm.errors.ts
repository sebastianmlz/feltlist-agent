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

function normalizeObject(node: JsonRecord): JsonRecord {
  const normalized = Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => key !== '$schema' && key !== 'additionalProperties')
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

function matchesError(error: JsonRecord, pattern: RegExp): boolean {
  const responseStatus = isRecord(error.response) ? error.response.status : undefined;
  return [error.status, error.statusCode, error.code, responseStatus, error.message].some(
    (value) =>
      (typeof value === 'string' || typeof value === 'number') && pattern.test(String(value)),
  );
}

function isTimeout(error: JsonRecord): boolean {
  return (
    error.name === 'AbortError' ||
    error.name === 'TimeoutError' ||
    matchesError(
      error,
      /\b(?:408|504|ETIMEDOUT|DEADLINE_EXCEEDED|UND_ERR_\w+_TIMEOUT|timeout|timed out)\b/i,
    )
  );
}

function isQuota(error: JsonRecord): boolean {
  return matchesError(
    error,
    /\b(?:429|RESOURCE_EXHAUSTED|too many requests|quota exceeded|rate limit)\b/i,
  );
}

function positiveSeconds(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function retryAfter(chain: JsonRecord[]): number | undefined {
  for (const error of chain) {
    const headers = isRecord(error.response) ? error.response.headers : error.headers;
    const header =
      headers instanceof Headers
        ? headers.get('retry-after')
        : isRecord(headers)
          ? (headers['retry-after'] ?? headers['Retry-After'])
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
  if (context?.timedOut || context?.aborted || chain.some(isTimeout)) {
    return new DomainException(
      'LLM_UNAVAILABLE',
      'LLM request timed out',
      HttpStatus.GATEWAY_TIMEOUT,
    );
  }
  if (chain.some(isQuota)) {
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
