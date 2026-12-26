import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { describe, expect, it, vi } from 'vitest';
import {
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS,
  CORS_EXPOSED_HEADERS,
  createCorsOptions,
} from './cors';
import { REQUEST_ID_HEADER } from './request-id.middleware';

type StaticOrigin = boolean | string | RegExp | (boolean | string | RegExp)[];

function evaluateOrigin(
  options: CorsOptions,
  origin: string | undefined,
): { err: Error | null; allowed: StaticOrigin | undefined } {
  if (typeof options.origin !== 'function') {
    throw new Error('Expected options.origin to be a function');
  }

  const callback = vi.fn<(err: Error | null, allow?: StaticOrigin) => void>();
  options.origin(origin, callback);

  expect(callback).toHaveBeenCalledTimes(1);
  const call = callback.mock.calls[0];
  if (!call) {
    throw new Error('Expected origin callback to be called');
  }

  return { err: call[0], allowed: call[1] };
}

describe('createCorsOptions', () => {
  it('CA-2: exposes expected methods, allowedHeaders, exposedHeaders, credentials and optionsSuccessStatus', () => {
    const options = createCorsOptions(['https://feltlist.app']);

    expect(CORS_ALLOWED_METHODS).toEqual(['GET', 'POST', 'OPTIONS']);
    expect(CORS_ALLOWED_HEADERS).toEqual(['Content-Type', 'Accept', REQUEST_ID_HEADER]);
    expect(CORS_EXPOSED_HEADERS).toEqual([REQUEST_ID_HEADER, 'Retry-After']);

    expect(options.methods).toEqual(['GET', 'POST', 'OPTIONS']);
    expect(options.allowedHeaders).toEqual(['Content-Type', 'Accept', REQUEST_ID_HEADER]);
    expect(options.exposedHeaders).toEqual([REQUEST_ID_HEADER, 'Retry-After']);
    expect(options.credentials).toBe(false);
    expect(options.optionsSuccessStatus).toBe(204);
  });

  it('CA-2: allows exact configured origins after trimming whitespace and discarding empty entries', () => {
    const options = createCorsOptions([
      ' https://feltlist.app ',
      '',
      '   ',
      'https://preview.feltlist.app',
    ]);

    expect(evaluateOrigin(options, 'https://feltlist.app')).toEqual({
      err: null,
      allowed: true,
    });
    expect(evaluateOrigin(options, 'https://preview.feltlist.app')).toEqual({
      err: null,
      allowed: true,
    });
  });

  it('CA-2: allows requests without an Origin header', () => {
    const options = createCorsOptions(['https://feltlist.app']);

    expect(evaluateOrigin(options, undefined)).toEqual({
      err: null,
      allowed: true,
    });
    expect(evaluateOrigin(options, '')).toEqual({
      err: null,
      allowed: true,
    });
  });

  it('CA-2: rejects unlisted origins, deceptive prefixes, and mismatched schemes', () => {
    const options = createCorsOptions(['https://feltlist.app']);

    expect(evaluateOrigin(options, 'https://evil.example')).toEqual({
      err: null,
      allowed: false,
    });
    expect(evaluateOrigin(options, 'https://feltlist.app.evil.com')).toEqual({
      err: null,
      allowed: false,
    });
    expect(evaluateOrigin(options, 'http://feltlist.app')).toEqual({
      err: null,
      allowed: false,
    });
    expect(evaluateOrigin(options, 'https://feltlist.app/')).toEqual({
      err: null,
      allowed: false,
    });
    expect(evaluateOrigin(options, 'https://sub.feltlist.app')).toEqual({
      err: null,
      allowed: false,
    });
  });

  it('CA-3: rejects any Origin when allowedOrigins contains only empty entries while still allowing no Origin', () => {
    const options = createCorsOptions(['', '   ']);

    expect(evaluateOrigin(options, 'https://feltlist.app')).toEqual({
      err: null,
      allowed: false,
    });
    expect(evaluateOrigin(options, undefined)).toEqual({
      err: null,
      allowed: true,
    });
  });
});
