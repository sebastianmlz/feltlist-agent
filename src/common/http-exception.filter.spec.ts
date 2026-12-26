import {
  type ArgumentsHost,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '@/config';
import { DomainException, ERROR_CODES } from './errors';
import { HttpExceptionFilter } from './http-exception.filter';
import { REQUEST_ID_HEADER } from './request-id.middleware';

function createMockHost(
  requestId?: string,
  resFlags: Partial<{ destroyed: boolean; writableEnded: boolean; headersSent: boolean }> = {},
  reqOverrides: Partial<{ method: string; originalUrl: string; path: string }> = {},
) {
  const setHeader = vi.fn();
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });

  const host = {
    switchToHttp: () => ({
      getRequest: () => ({
        requestId,
        method: 'POST',
        originalUrl: '/playlists/generate?token=SECRET_QUERY#hash',
        path: '/playlists/generate',
        ...reqOverrides,
      }),
      getResponse: () => ({ setHeader, status, ...resFlags }),
    }),
  } as unknown as ArgumentsHost;

  return { host, setHeader, status, json };
}

function createFilter(isProduction = false) {
  return new HttpExceptionFilter({ isProduction } as AppConfigService);
}

describe('HttpExceptionFilter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps DomainException preserving code, status, message and details', () => {
    const filter = createFilter();
    const { host, setHeader, status, json } = createMockHost('req-123');

    filter.catch(
      new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'Gemini daily quota exhausted',
        HttpStatus.TOO_MANY_REQUESTS,
        { retryAfterSec: 60 },
      ),
      host,
    );

    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-123');
    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'LLM_QUOTA_EXCEEDED',
        message: 'Gemini daily quota exhausted',
        requestId: 'req-123',
        details: { retryAfterSec: 60 },
      },
    });
  });

  it('CA-2: sets Retry-After header when DomainException provides retryAfterSec >= 1', () => {
    const filter = createFilter();
    const { host, setHeader, status, json } = createMockHost('req-retry-after');
    const exception = new DomainException(
      'LLM_QUOTA_EXCEEDED',
      'Shared Gemini call budget exceeded',
      HttpStatus.TOO_MANY_REQUESTS,
      undefined,
      12,
    );

    expect(exception.retryAfterSec).toBe(12);

    filter.catch(exception, host);

    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-retry-after');
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '12');
    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'LLM_QUOTA_EXCEEDED',
        message: 'Shared Gemini call budget exceeded',
        requestId: 'req-retry-after',
      },
    });
  });

  it('CA-3: includes CAPACITY_EXCEEDED in ERROR_CODES and maps DomainException 503 to ErrorEnvelope without Retry-After', () => {
    expect(ERROR_CODES).toContain('CAPACITY_EXCEEDED');

    const filter = createFilter();
    const { host, setHeader, status, json } = createMockHost('req-capacity');

    filter.catch(
      new DomainException(
        'CAPACITY_EXCEEDED',
        'Too many concurrent playlist generations in progress',
        HttpStatus.SERVICE_UNAVAILABLE,
      ),
      host,
    );

    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-capacity');
    expect(setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'CAPACITY_EXCEEDED',
        message: 'Too many concurrent playlist generations in progress',
        requestId: 'req-capacity',
      },
    });
  });

  it('CA-2: truncates finite decimal retryAfterSec >= 1 when setting Retry-After header', () => {
    const filter = createFilter();
    const { host, setHeader, status } = createMockHost('req-retry-decimal');

    filter.catch(
      new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'Shared Gemini call budget exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
        undefined,
        12.9,
      ),
      host,
    );

    expect(setHeader).toHaveBeenCalledWith('Retry-After', '12');
    expect(status).toHaveBeenCalledWith(429);
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: '0', value: 0 },
    { label: '-5', value: -5 },
    { label: '0.5', value: 0.5 },
    { label: 'NaN', value: Number.NaN },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
  ])('CA-2: omits Retry-After header when retryAfterSec is $label', ({ value }) => {
    const filter = createFilter();
    const { host, setHeader, status } = createMockHost('req-no-retry');

    filter.catch(
      new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'Quota exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
        undefined,
        value,
      ),
      host,
    );

    expect(setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
    expect(status).toHaveBeenCalledWith(429);
  });

  it('maps NestJS BadRequestException array messages to VALIDATION_ERROR with details', () => {
    const filter = createFilter();
    const { host, status, json } = createMockHost('req-val');

    filter.catch(new BadRequestException(['prompt must not be empty']), host);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        requestId: 'req-val',
        details: ['prompt must not be empty'],
      },
    });
  });

  it('maps NotFoundException to NOT_FOUND', () => {
    const filter = createFilter();
    const { host, status, json } = createMockHost('req-404');

    filter.catch(new NotFoundException('Route not found'), host);

    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
        requestId: 'req-404',
      },
    });
  });

  it('CA-2: maps HTTP 429 HttpException to RATE_LIMITED', () => {
    const filter = createFilter();
    const { host, status, json } = createMockHost('req-429');

    filter.catch(new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS), host);

    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests',
        requestId: 'req-429',
      },
    });
  });

  it.each([
    {
      label: '413 PayloadTooLargeException',
      exception: new PayloadTooLargeException('Payload too large'),
      expectedStatus: HttpStatus.PAYLOAD_TOO_LARGE,
      expectedMessage: 'Payload too large',
    },
    {
      label: '415 UnsupportedMediaTypeException',
      exception: new UnsupportedMediaTypeException('Unsupported media type'),
      expectedStatus: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      expectedMessage: 'Unsupported media type',
    },
  ])(
    'CA-2: maps remaining 4xx HttpExceptions ($label) to VALIDATION_ERROR',
    ({ exception, expectedStatus, expectedMessage }) => {
      const filter = createFilter();
      const { host, status, json } = createMockHost('req-4xx');

      filter.catch(exception, host);

      expect(status).toHaveBeenCalledWith(expectedStatus);
      expect(json).toHaveBeenCalledWith({
        error: {
          code: 'VALIDATION_ERROR',
          message: expectedMessage,
          requestId: 'req-4xx',
        },
      });
    },
  );

  it('CA-4: keeps 5xx HttpExceptions mapped to INTERNAL_ERROR', () => {
    const filter = createFilter();
    const { host, status, json } = createMockHost('req-503');

    filter.catch(new ServiceUnavailableException('Upstream unavailable'), host);

    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Upstream unavailable',
        requestId: 'req-503',
      },
    });
  });

  it('masks unexpected errors as generic INTERNAL_ERROR without leaking internals', () => {
    const filter = createFilter();
    const { host, status, json } = createMockHost('req-500');

    filter.catch(new Error('Sensitive DB connection string leaked'), host);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId: 'req-500',
      },
    });
  });

  it.each([
    { env: 'outside production', isProduction: false },
    { env: 'in production', isProduction: true },
  ])(
    'CA-1: logs unexpected errors with the right message and stack policy $env',
    ({ isProduction }) => {
      const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const { host, json } = createMockHost('req-stack');
      const error = new Error('boom');

      createFilter(isProduction).catch(error, host);

      const rawLog = String(logError.mock.calls[0]?.[0]);
      const entry = JSON.parse(rawLog) as Record<string, unknown>;
      expect(entry).toMatchObject({
        event: 'http_error',
        requestId: 'req-stack',
        stage: 'http',
        code: 'INTERNAL_ERROR',
        status: 500,
        method: 'POST',
        path: '/playlists/generate',
        errorName: 'Error',
      });
      expect(rawLog).not.toContain('SECRET_QUERY');
      expect(rawLog).not.toContain('#hash');

      if (isProduction) {
        expect('error' in entry).toBe(false);
        expect('stack' in entry).toBe(false);
        expect(rawLog).not.toContain('boom');
      } else {
        expect(entry.error).toBe('boom');
        expect(entry.stack).toBe(error.stack);
      }

      expect(JSON.stringify(json.mock.calls)).not.toContain('boom');
    },
  );

  it('CA-1: omits raw primitive thrown value in production and logs errorName as UnknownError', () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host, status, json } = createMockHost('req-primitive');

    createFilter(true).catch('SECRET_UPSTREAM_TEXT', host);

    const rawLog = String(logError.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;

    expect(entry).toEqual({
      event: 'http_error',
      requestId: 'req-primitive',
      stage: 'http',
      code: 'INTERNAL_ERROR',
      status: 500,
      method: 'POST',
      path: '/playlists/generate',
      errorName: 'UnknownError',
    });
    expect('error' in entry).toBe(false);
    expect('stack' in entry).toBe(false);
    expect(rawLog).not.toContain('SECRET_UPSTREAM_TEXT');
    expect(rawLog).not.toContain('SECRET_QUERY');
    expect(status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(json.mock.calls)).not.toContain('SECRET_UPSTREAM_TEXT');
  });

  it('CA-1: omits exception message and stack for 5xx HttpException in production', () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host } = createMockHost('req-503-prod');

    createFilter(true).catch(new ServiceUnavailableException('UPSTREAM_SECRET_503'), host);

    const rawLog = String(logError.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;

    expect(entry).toEqual({
      event: 'http_error',
      requestId: 'req-503-prod',
      stage: 'http',
      code: 'INTERNAL_ERROR',
      status: 503,
      method: 'POST',
      path: '/playlists/generate',
      errorName: 'ServiceUnavailableException',
    });
    expect(rawLog).not.toContain('UPSTREAM_SECRET_503');
  });

  it('CA-1: falls back to sanitized req.path when originalUrl is empty in error logs', () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host } = createMockHost(
      'req-fallback-err',
      {},
      { method: 'GET', originalUrl: '', path: '/health?probe=LEAK_PROBE#top' },
    );

    createFilter(true).catch(new Error('boom'), host);

    const rawLog = String(logError.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;

    expect(entry.method).toBe('GET');
    expect(entry.path).toBe('/health');
    expect(rawLog).not.toContain('LEAK_PROBE');
  });

  it('CA-2: keeps requestId consistent across header, response body, and structured 500 log', () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host, setHeader, json } = createMockHost('req-corr-500');

    createFilter(true).catch(new Error('DB_PASSWORD_LEAK'), host);

    const rawLog = String(logError.mock.calls[0]?.[0]);
    const entry = JSON.parse(rawLog) as Record<string, unknown>;

    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'req-corr-500');
    expect(entry.requestId).toBe('req-corr-500');
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId: 'req-corr-500',
      },
    });
    expect(rawLog).not.toContain('DB_PASSWORD_LEAK');
  });

  it.each([
    {
      label: 'res.destroyed is true',
      flags: { destroyed: true, writableEnded: false, headersSent: false },
    },
    {
      label: 'res.writableEnded is true',
      flags: { destroyed: false, writableEnded: true, headersSent: false },
    },
    {
      label: 'res.headersSent is true',
      flags: { destroyed: false, writableEnded: false, headersSent: true },
    },
  ])('CA-5: returns without writing response or logging errors when $label', ({ flags }) => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { host, setHeader, status, json } = createMockHost('req-closed', flags);

    createFilter().catch(new DOMException('Client disconnected', 'AbortError'), host);

    expect(setHeader).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });
});
