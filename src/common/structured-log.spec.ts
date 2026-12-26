import { describe, expect, it } from 'vitest';
import { getRequestId, runWithRequestContext } from './request-context';
import {
  LOG_PROVIDERS,
  LOG_STAGES,
  formatStructuredLog,
  stripQueryFromUrl,
  type StructuredLogEntry,
} from './structured-log';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('request-context', () => {
  it('CA-2: returns undefined when called outside any request context', () => {
    expect(getRequestId()).toBeUndefined();
  });

  it('CA-2: propagates requestId across async operations and isolates concurrent contexts', async () => {
    const firstReady = createDeferred();
    const secondReady = createDeferred();
    const releaseFirst = createDeferred();
    const releaseSecond = createDeferred();

    const first = runWithRequestContext({ requestId: 'req-alpha' }, async () => {
      const before = getRequestId();
      firstReady.resolve();
      await releaseFirst.promise;
      const after = getRequestId();
      const nested = await runWithRequestContext({ requestId: 'req-nested' }, async () => {
        await Promise.resolve();
        return getRequestId();
      });
      const restored = getRequestId();
      return { before, after, nested, restored };
    });

    const second = runWithRequestContext({ requestId: 'req-beta' }, async () => {
      await firstReady.promise;
      const before = getRequestId();
      secondReady.resolve();
      await releaseSecond.promise;
      const after = getRequestId();
      return { before, after };
    });

    await secondReady.promise;
    releaseSecond.resolve();
    releaseFirst.resolve();

    await expect(first).resolves.toEqual({
      before: 'req-alpha',
      after: 'req-alpha',
      nested: 'req-nested',
      restored: 'req-alpha',
    });
    await expect(second).resolves.toEqual({
      before: 'req-beta',
      after: 'req-beta',
    });
    expect(getRequestId()).toBeUndefined();
  });
});

describe('stripQueryFromUrl', () => {
  it('CA-1: strips query strings and fragments from request URLs', () => {
    expect(stripQueryFromUrl('/playlists/generate?token=SECRET&mood=MARKER#hash')).toBe(
      '/playlists/generate',
    );
  });

  it('CA-1: strips everything from the first question mark or fragment when multiple exist', () => {
    expect(stripQueryFromUrl('/playlists/generate?a=1?b=2#sec')).toBe('/playlists/generate');
    expect(stripQueryFromUrl('/playlists/generate#sec?a=1')).toBe('/playlists/generate');
  });

  it('CA-1: trims whitespace and preserves clean paths', () => {
    expect(stripQueryFromUrl('  /health  ')).toBe('/health');
    expect(stripQueryFromUrl('/playlists/generate')).toBe('/playlists/generate');
  });

  it('CA-1: falls back to sanitized fallbackPath or slash when input is empty or query-only', () => {
    expect(stripQueryFromUrl(undefined, '/health?debug=1#top')).toBe('/health');
    expect(stripQueryFromUrl('', '/playlists/generate?secret=1')).toBe('/playlists/generate');
    expect(stripQueryFromUrl('   ', '/playlists/generate#frag')).toBe('/playlists/generate');
    expect(stripQueryFromUrl(undefined)).toBe('/');
    expect(stripQueryFromUrl('')).toBe('/');
    expect(stripQueryFromUrl('   ')).toBe('/');
    expect(stripQueryFromUrl('?only=query')).toBe('/');
    expect(stripQueryFromUrl('#only-fragment')).toBe('/');
  });
});

describe('formatStructuredLog', () => {
  it('CA-1: exports closed allowlists for log stages and providers', () => {
    expect(LOG_STAGES).toEqual([
      'http',
      'plan_and_propose',
      'resolve_catalog',
      'validate_and_fit',
      'fill_gaps',
      'assemble_response',
    ]);
    expect(LOG_PROVIDERS).toEqual(['gemini', 'deezer', 'itunes']);
  });

  it('CA-1: serializes only allowed fields and drops unexpected properties', () => {
    const rawEntry = {
      event: 'provider_degradation',
      requestId: 'req-allowlist',
      stage: 'resolve_catalog',
      provider: 'deezer',
      code: 'RATE_LIMITED',
      status: 429,
      method: 'POST',
      path: '/playlists/generate',
      durationMs: 123,
      errorName: 'DeezerClientError',
      prompt: 'PROMPT_MARKER',
      artist: 'ARTIST_MARKER',
      title: 'TITLE_MARKER',
      isrc: 'ISRC_MARKER',
      extra: 'EXTRA_MARKER',
    } as unknown as StructuredLogEntry;

    const serialized = formatStructuredLog(rawEntry);
    const parsed = JSON.parse(serialized) as Record<string, unknown>;

    expect(parsed).toEqual({
      event: 'provider_degradation',
      requestId: 'req-allowlist',
      stage: 'resolve_catalog',
      provider: 'deezer',
      code: 'RATE_LIMITED',
      status: 429,
      method: 'POST',
      path: '/playlists/generate',
      durationMs: 123,
      errorName: 'DeezerClientError',
    });
    expect(serialized).not.toContain('PROMPT_MARKER');
    expect(serialized).not.toContain('ARTIST_MARKER');
    expect(serialized).not.toContain('TITLE_MARKER');
    expect(serialized).not.toContain('ISRC_MARKER');
    expect(serialized).not.toContain('EXTRA_MARKER');
  });

  it('CA-1: omits undefined properties and normalizes finite durationMs to non-negative integers', () => {
    const rounded = JSON.parse(
      formatStructuredLog({
        event: 'http_request',
        stage: 'http',
        code: undefined,
        durationMs: 12.6,
      }),
    ) as Record<string, unknown>;
    expect(rounded).toEqual({ event: 'http_request', stage: 'http', durationMs: 13 });
    expect('code' in rounded).toBe(false);

    const clamped = JSON.parse(
      formatStructuredLog({
        event: 'http_request',
        durationMs: -5.4,
      }),
    ) as Record<string, unknown>;
    expect(clamped).toEqual({ event: 'http_request', durationMs: 0 });

    const nonFinite = JSON.parse(
      formatStructuredLog({
        event: 'http_request',
        durationMs: Number.NaN,
      }),
    ) as Record<string, unknown>;
    expect(nonFinite).toEqual({ event: 'http_request' });
    expect('durationMs' in nonFinite).toBe(false);

    const infinite = JSON.parse(
      formatStructuredLog({
        event: 'http_request',
        durationMs: Number.POSITIVE_INFINITY,
      }),
    ) as Record<string, unknown>;
    expect(infinite).toEqual({ event: 'http_request' });
    expect('durationMs' in infinite).toBe(false);
  });

  it('CA-1: includes error and stack only when explicitly provided', () => {
    const withoutErrorDetails = JSON.parse(
      formatStructuredLog({
        event: 'http_error',
        stage: 'http',
        errorName: 'Error',
      }),
    ) as Record<string, unknown>;
    expect('error' in withoutErrorDetails).toBe(false);
    expect('stack' in withoutErrorDetails).toBe(false);

    const withErrorDetails = JSON.parse(
      formatStructuredLog({
        event: 'http_error',
        stage: 'http',
        errorName: 'Error',
        error: 'local debug message',
        stack: 'Error: local debug message\n    at line',
      }),
    ) as Record<string, unknown>;
    expect(withErrorDetails).toMatchObject({
      event: 'http_error',
      stage: 'http',
      errorName: 'Error',
      error: 'local debug message',
      stack: 'Error: local debug message\n    at line',
    });
  });

  it('CA-2: attaches requestId from active context when omitted and prefers explicit requestId', () => {
    const outside = JSON.parse(formatStructuredLog({ event: 'standalone' })) as Record<
      string,
      unknown
    >;
    expect('requestId' in outside).toBe(false);

    runWithRequestContext({ requestId: 'req-from-context' }, () => {
      const inherited = JSON.parse(formatStructuredLog({ event: 'inside_context' })) as Record<
        string,
        unknown
      >;
      expect(inherited).toEqual({ event: 'inside_context', requestId: 'req-from-context' });

      const overridden = JSON.parse(
        formatStructuredLog({ event: 'explicit_id', requestId: 'req-explicit' }),
      ) as Record<string, unknown>;
      expect(overridden).toEqual({ event: 'explicit_id', requestId: 'req-explicit' });
    });
  });
});
