import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { AppConfigService, disableLangChainAutoTracing } from './app-config.service';
import { canonicalizeCorsOrigin, parseEnv } from './env.schema';

describe('parseEnv', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in env.schema.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('applies safe defaults when optional variables are omitted', () => {
    const env = parseEnv({});

    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 3001,
      GEMINI_API_KEY: '',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      CORS_ORIGINS: ['http://localhost:3000'],
      HTTP_TIMEOUT_MS: 8000,
      REQUEST_TIMEOUT_MS: 25000,
      SHUTDOWN_DRAIN_TIMEOUT_MS: 15000,
      CATALOG_CONCURRENCY: 5,
      RATE_LIMIT_TTL_MS: 60000,
      RATE_LIMIT_MAX: 10,
      MAX_CONCURRENT_GENERATIONS: 3,
      GEMINI_BUDGET_WINDOW_MS: 60000,
      GEMINI_BUDGET_MAX_CALLS: 5,
      TRUST_PROXY_HOPS: 0,
      LANGSMITH_TRACING: false,
      LANGSMITH_API_KEY: '',
      LANGSMITH_PROJECT: 'feltlist-agent-evals',
      LANGSMITH_ENDPOINT: '',
    });
  });

  it('parses custom typed values and comma-separated CORS origins', () => {
    const env = parseEnv({
      NODE_ENV: 'production',
      PORT: '8080',
      GEMINI_API_KEY: 'test-key-value',
      GEMINI_MODEL: 'gemini-2.5-pro',
      CORS_ORIGINS: 'https://feltlist.app, https://preview.feltlist.app ',
      HTTP_TIMEOUT_MS: '12000',
      CATALOG_CONCURRENCY: '8',
      RATE_LIMIT_TTL_MS: '30000',
      RATE_LIMIT_MAX: '25',
    });

    expect(env).toEqual({
      NODE_ENV: 'production',
      PORT: 8080,
      GEMINI_API_KEY: 'test-key-value',
      GEMINI_MODEL: 'gemini-2.5-pro',
      CORS_ORIGINS: ['https://feltlist.app', 'https://preview.feltlist.app'],
      HTTP_TIMEOUT_MS: 12000,
      REQUEST_TIMEOUT_MS: 25000,
      SHUTDOWN_DRAIN_TIMEOUT_MS: 15000,
      CATALOG_CONCURRENCY: 8,
      RATE_LIMIT_TTL_MS: 30000,
      RATE_LIMIT_MAX: 25,
      MAX_CONCURRENT_GENERATIONS: 3,
      GEMINI_BUDGET_WINDOW_MS: 60000,
      GEMINI_BUDGET_MAX_CALLS: 5,
      TRUST_PROXY_HOPS: 1,
      LANGSMITH_TRACING: false,
      LANGSMITH_API_KEY: '',
      LANGSMITH_PROJECT: 'feltlist-agent-evals',
      LANGSMITH_ENDPOINT: '',
    });
  });

  it('fails fast in production when GEMINI_API_KEY is missing', () => {
    expect(() => parseEnv({ NODE_ENV: 'production' })).toThrow(/GEMINI_API_KEY/);
  });

  it('fails fast with readable messages on invalid numeric or enum values', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'staging',
        PORT: '99999',
        CATALOG_CONCURRENCY: '0',
      }),
    ).toThrow(
      /Invalid environment configuration:[\s\S]*NODE_ENV[\s\S]*PORT[\s\S]*CATALOG_CONCURRENCY/,
    );
  });

  it('rejects empty CORS_ORIGINS list', () => {
    expect(() => parseEnv({ CORS_ORIGINS: ' ,  ' })).toThrow(/CORS_ORIGINS/);
  });

  it('CA-4: canonicalizes CORS_ORIGINS entries and deduplicates equivalent origins preserving order', () => {
    const env = parseEnv({
      CORS_ORIGINS:
        'HTTPS://FeltList.App:443/, http://localhost:3000/, https://feltlist.app, http://preview.feltlist.app:80/, http://LOCALHOST:3000',
    });

    expect(env.CORS_ORIGINS).toEqual([
      'https://feltlist.app',
      'http://localhost:3000',
      'http://preview.feltlist.app',
    ]);
  });

  it('CA-4: rejects empty, invalid, or ambiguous CORS_ORIGINS entries citing CORS_ORIGINS', () => {
    const invalidLists = [
      '',
      '   ',
      ',,,',
      '*',
      'ftp://feltlist.app',
      'https://feltlist.app/app',
      'https://feltlist.app//',
      'https://user:pass@feltlist.app',
      'https://user@feltlist.app',
      'https://@feltlist.app',
      'https://feltlist.app?foo=bar',
      'https://feltlist.app?',
      'https://feltlist.app#section',
      'https://feltlist.app#',
      'feltlist.app',
    ];

    for (const value of invalidLists) {
      expect(() => parseEnv({ CORS_ORIGINS: value }), `expected rejection for "${value}"`).toThrow(
        /Invalid environment configuration:[\s\S]*CORS_ORIGINS/,
      );
    }
  });

  it('CA-4: rejects mixed CORS_ORIGINS lists when at least one entry is invalid', () => {
    const mixedLists = [
      'https://feltlist.app, https://evil.example/path',
      'https://feltlist.app, *',
      'https://feltlist.app, https://app.example?',
      'https://feltlist.app, https://app.example#',
      'https://feltlist.app, https://@app.example',
      'https://feltlist.app, ftp://app.example',
    ];

    for (const value of mixedLists) {
      expect(() => parseEnv({ CORS_ORIGINS: value }), `expected rejection for "${value}"`).toThrow(
        /Invalid environment configuration:[\s\S]*CORS_ORIGINS/,
      );
    }
  });

  it('CA-3: applies safe LangSmith defaults when LANGSMITH_* variables are omitted', () => {
    const env = parseEnv({});

    expect(env.LANGSMITH_TRACING).toBe(false);
    expect(env.LANGSMITH_API_KEY).toBe('');
    expect(env.LANGSMITH_PROJECT).toBe('feltlist-agent-evals');
    expect(env.LANGSMITH_ENDPOINT).toBe('');
  });

  it('CA-3: treats empty string and false LANGSMITH_TRACING values as disabled', () => {
    expect(parseEnv({ LANGSMITH_TRACING: '' }).LANGSMITH_TRACING).toBe(false);
    expect(parseEnv({ LANGSMITH_TRACING: '   ' }).LANGSMITH_TRACING).toBe(false);
    expect(parseEnv({ LANGSMITH_TRACING: 'false' }).LANGSMITH_TRACING).toBe(false);
    expect(parseEnv({ LANGSMITH_TRACING: ' FALSE ' }).LANGSMITH_TRACING).toBe(false);
  });

  it('CA-3: parses valid LangSmith configuration in development and test', () => {
    const devEnv = parseEnv({
      NODE_ENV: 'development',
      LANGSMITH_TRACING: 'true',
      LANGSMITH_API_KEY: ' ls_test ',
      LANGSMITH_PROJECT: ' custom ',
      LANGSMITH_ENDPOINT: ' https://eu.api.smith.langchain.com ',
    });

    expect(devEnv.LANGSMITH_TRACING).toBe(true);
    expect(devEnv.LANGSMITH_API_KEY).toBe('ls_test');
    expect(devEnv.LANGSMITH_PROJECT).toBe('custom');
    expect(devEnv.LANGSMITH_ENDPOINT).toBe('https://eu.api.smith.langchain.com');

    const testEnv = parseEnv({
      NODE_ENV: 'test',
      LANGSMITH_TRACING: ' TRUE ',
      LANGSMITH_API_KEY: 'ls_test',
      LANGSMITH_ENDPOINT: 'http://localhost:1984',
    });

    expect(testEnv.LANGSMITH_TRACING).toBe(true);
    expect(testEnv.LANGSMITH_API_KEY).toBe('ls_test');
    expect(testEnv.LANGSMITH_PROJECT).toBe('feltlist-agent-evals');
    expect(testEnv.LANGSMITH_ENDPOINT).toBe('http://localhost:1984');
  });

  it('CA-3: allows NODE_ENV=production when LANGSMITH_TRACING is false', () => {
    const env = parseEnv({
      NODE_ENV: 'production',
      GEMINI_API_KEY: 'test-key-value',
      LANGSMITH_TRACING: 'false',
    });

    expect(env.LANGSMITH_TRACING).toBe(false);
  });

  it('CA-3: fails fast when LANGSMITH_TRACING is enabled without LANGSMITH_API_KEY', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'development',
        LANGSMITH_TRACING: 'true',
      }),
    ).toThrow(/LANGSMITH_API_KEY/);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        LANGSMITH_TRACING: 'true',
        LANGSMITH_API_KEY: '   ',
      }),
    ).toThrow(/LANGSMITH_API_KEY/);
  });

  it('CA-3: fails fast when LANGSMITH_TRACING is enabled in production', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        GEMINI_API_KEY: 'test-key-value',
        LANGSMITH_TRACING: 'true',
        LANGSMITH_API_KEY: 'ls_test',
      }),
    ).toThrow(/LANGSMITH_TRACING[\s\S]*production/);
  });

  it('CA-3: fails fast when LANGSMITH_TRACING is not a boolean string', () => {
    expect(() => parseEnv({ LANGSMITH_TRACING: 'yes' })).toThrow(/LANGSMITH_TRACING/);
    expect(() => parseEnv({ LANGSMITH_TRACING: '1' })).toThrow(/LANGSMITH_TRACING/);
  });

  it('CA-3: fails fast when LANGSMITH_ENDPOINT is not a valid http(s) URL', () => {
    expect(() => parseEnv({ LANGSMITH_ENDPOINT: 'not-a-url' })).toThrow(/LANGSMITH_ENDPOINT/);
    expect(() => parseEnv({ LANGSMITH_ENDPOINT: 'ftp://example.com' })).toThrow(
      /LANGSMITH_ENDPOINT/,
    );
  });

  it('CA-3: defaults TRUST_PROXY_HOPS based on NODE_ENV when omitted or empty', () => {
    expect(parseEnv({ NODE_ENV: 'development' }).TRUST_PROXY_HOPS).toBe(0);
    expect(parseEnv({ NODE_ENV: 'test' }).TRUST_PROXY_HOPS).toBe(0);
    expect(parseEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'test-key' }).TRUST_PROXY_HOPS).toBe(
      1,
    );
    expect(
      parseEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'test-key', TRUST_PROXY_HOPS: '' })
        .TRUST_PROXY_HOPS,
    ).toBe(1);
    expect(parseEnv({ NODE_ENV: 'development', TRUST_PROXY_HOPS: '   ' }).TRUST_PROXY_HOPS).toBe(0);
    expect(parseEnv({ NODE_ENV: 'test', TRUST_PROXY_HOPS: '' }).TRUST_PROXY_HOPS).toBe(0);
  });

  it('CA-3: parses explicit TRUST_PROXY_HOPS overrides including 0, 2, and upper bound 10', () => {
    expect(
      parseEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'test-key', TRUST_PROXY_HOPS: '0' })
        .TRUST_PROXY_HOPS,
    ).toBe(0);
    expect(
      parseEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'test-key', TRUST_PROXY_HOPS: '2' })
        .TRUST_PROXY_HOPS,
    ).toBe(2);
    expect(parseEnv({ NODE_ENV: 'development', TRUST_PROXY_HOPS: '2' }).TRUST_PROXY_HOPS).toBe(2);
    expect(parseEnv({ NODE_ENV: 'test', TRUST_PROXY_HOPS: '10' }).TRUST_PROXY_HOPS).toBe(10);
  });

  it('CA-3: rejects negative, out-of-range, non-integer, or invalid TRUST_PROXY_HOPS values', () => {
    expect(() => parseEnv({ TRUST_PROXY_HOPS: '-1' })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => parseEnv({ TRUST_PROXY_HOPS: '11' })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => parseEnv({ TRUST_PROXY_HOPS: '1.5' })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => parseEnv({ TRUST_PROXY_HOPS: 'abc' })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it('CA-1: defaults REQUEST_TIMEOUT_MS to 25000 when omitted', () => {
    expect(parseEnv({}).REQUEST_TIMEOUT_MS).toBe(25000);
  });

  it('CA-1: parses valid REQUEST_TIMEOUT_MS overrides including boundaries 1000 and 120000', () => {
    expect(parseEnv({ REQUEST_TIMEOUT_MS: '1000' }).REQUEST_TIMEOUT_MS).toBe(1000);
    expect(parseEnv({ REQUEST_TIMEOUT_MS: '30000' }).REQUEST_TIMEOUT_MS).toBe(30000);
    expect(parseEnv({ REQUEST_TIMEOUT_MS: '120000' }).REQUEST_TIMEOUT_MS).toBe(120000);
  });

  it('CA-1: rejects out-of-range, non-integer, or invalid REQUEST_TIMEOUT_MS values', () => {
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: '999' })).toThrow(/REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: '120001' })).toThrow(/REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: '0' })).toThrow(/REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: '-1000' })).toThrow(/REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: '1500.5' })).toThrow(/REQUEST_TIMEOUT_MS/);
    expect(() => parseEnv({ REQUEST_TIMEOUT_MS: 'abc' })).toThrow(/REQUEST_TIMEOUT_MS/);
  });

  it('CA-1: defaults SHUTDOWN_DRAIN_TIMEOUT_MS to 15000 when omitted', () => {
    expect(parseEnv({}).SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(15000);
  });

  it('CA-1: parses valid SHUTDOWN_DRAIN_TIMEOUT_MS overrides including boundaries 100 and 120000', () => {
    expect(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '100' }).SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(100);
    expect(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '5000' }).SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(5000);
    expect(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '120000' }).SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(
      120000,
    );
  });

  it('CA-1: rejects out-of-range, non-integer, or invalid SHUTDOWN_DRAIN_TIMEOUT_MS values', () => {
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '99' })).toThrow(
      /SHUTDOWN_DRAIN_TIMEOUT_MS/,
    );
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '120001' })).toThrow(
      /SHUTDOWN_DRAIN_TIMEOUT_MS/,
    );
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '0' })).toThrow(/SHUTDOWN_DRAIN_TIMEOUT_MS/);
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '-100' })).toThrow(
      /SHUTDOWN_DRAIN_TIMEOUT_MS/,
    );
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '150.5' })).toThrow(
      /SHUTDOWN_DRAIN_TIMEOUT_MS/,
    );
    expect(() => parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: 'abc' })).toThrow(
      /SHUTDOWN_DRAIN_TIMEOUT_MS/,
    );
  });

  it('CA-1: defaults MAX_CONCURRENT_GENERATIONS, GEMINI_BUDGET_WINDOW_MS and GEMINI_BUDGET_MAX_CALLS when omitted', () => {
    const env = parseEnv({});

    expect(env.MAX_CONCURRENT_GENERATIONS).toBe(3);
    expect(env.GEMINI_BUDGET_WINDOW_MS).toBe(60000);
    expect(env.GEMINI_BUDGET_MAX_CALLS).toBe(5);
  });

  it('CA-1: parses valid MAX_CONCURRENT_GENERATIONS boundaries (1, 10, 50)', () => {
    expect(parseEnv({ MAX_CONCURRENT_GENERATIONS: '1' }).MAX_CONCURRENT_GENERATIONS).toBe(1);
    expect(parseEnv({ MAX_CONCURRENT_GENERATIONS: '10' }).MAX_CONCURRENT_GENERATIONS).toBe(10);
    expect(parseEnv({ MAX_CONCURRENT_GENERATIONS: '50' }).MAX_CONCURRENT_GENERATIONS).toBe(50);
  });

  it('CA-1: rejects invalid or out-of-range MAX_CONCURRENT_GENERATIONS values', () => {
    expect(() => parseEnv({ MAX_CONCURRENT_GENERATIONS: '0' })).toThrow(
      /MAX_CONCURRENT_GENERATIONS/,
    );
    expect(() => parseEnv({ MAX_CONCURRENT_GENERATIONS: '51' })).toThrow(
      /MAX_CONCURRENT_GENERATIONS/,
    );
    expect(() => parseEnv({ MAX_CONCURRENT_GENERATIONS: '-1' })).toThrow(
      /MAX_CONCURRENT_GENERATIONS/,
    );
    expect(() => parseEnv({ MAX_CONCURRENT_GENERATIONS: '1.5' })).toThrow(
      /MAX_CONCURRENT_GENERATIONS/,
    );
    expect(() => parseEnv({ MAX_CONCURRENT_GENERATIONS: 'abc' })).toThrow(
      /MAX_CONCURRENT_GENERATIONS/,
    );
  });

  it('CA-1: parses valid GEMINI_BUDGET_WINDOW_MS and GEMINI_BUDGET_MAX_CALLS values', () => {
    expect(parseEnv({ GEMINI_BUDGET_WINDOW_MS: '1000' }).GEMINI_BUDGET_WINDOW_MS).toBe(1000);
    expect(parseEnv({ GEMINI_BUDGET_WINDOW_MS: '120000' }).GEMINI_BUDGET_WINDOW_MS).toBe(120000);
    expect(parseEnv({ GEMINI_BUDGET_MAX_CALLS: '1' }).GEMINI_BUDGET_MAX_CALLS).toBe(1);
    expect(parseEnv({ GEMINI_BUDGET_MAX_CALLS: '25' }).GEMINI_BUDGET_MAX_CALLS).toBe(25);
  });

  it('CA-1: rejects invalid or out-of-range GEMINI_BUDGET_WINDOW_MS and GEMINI_BUDGET_MAX_CALLS values', () => {
    expect(() => parseEnv({ GEMINI_BUDGET_WINDOW_MS: '999' })).toThrow(/GEMINI_BUDGET_WINDOW_MS/);
    expect(() => parseEnv({ GEMINI_BUDGET_WINDOW_MS: '0' })).toThrow(/GEMINI_BUDGET_WINDOW_MS/);
    expect(() => parseEnv({ GEMINI_BUDGET_WINDOW_MS: '-1000' })).toThrow(/GEMINI_BUDGET_WINDOW_MS/);
    expect(() => parseEnv({ GEMINI_BUDGET_WINDOW_MS: '1500.5' })).toThrow(
      /GEMINI_BUDGET_WINDOW_MS/,
    );
    expect(() => parseEnv({ GEMINI_BUDGET_WINDOW_MS: 'abc' })).toThrow(/GEMINI_BUDGET_WINDOW_MS/);

    expect(() => parseEnv({ GEMINI_BUDGET_MAX_CALLS: '0' })).toThrow(/GEMINI_BUDGET_MAX_CALLS/);
    expect(() => parseEnv({ GEMINI_BUDGET_MAX_CALLS: '-2' })).toThrow(/GEMINI_BUDGET_MAX_CALLS/);
    expect(() => parseEnv({ GEMINI_BUDGET_MAX_CALLS: '2.5' })).toThrow(/GEMINI_BUDGET_MAX_CALLS/);
    expect(() => parseEnv({ GEMINI_BUDGET_MAX_CALLS: 'abc' })).toThrow(/GEMINI_BUDGET_MAX_CALLS/);
  });
});

describe('canonicalizeCorsOrigin', () => {
  it('CA-4: normalizes scheme and host casing, strips single trailing slash and default ports', () => {
    expect(canonicalizeCorsOrigin('https://app.example')).toBe('https://app.example');
    expect(canonicalizeCorsOrigin('https://app.example/')).toBe('https://app.example');
    expect(canonicalizeCorsOrigin('HTTPS://APP.EXAMPLE/')).toBe('https://app.example');
    expect(canonicalizeCorsOrigin('http://app.example:80')).toBe('http://app.example');
    expect(canonicalizeCorsOrigin('http://app.example:80/')).toBe('http://app.example');
    expect(canonicalizeCorsOrigin('https://app.example:443')).toBe('https://app.example');
    expect(canonicalizeCorsOrigin('https://app.example:443/')).toBe('https://app.example');
    expect(canonicalizeCorsOrigin('  HTTPS://FeltList.App:443/  ')).toBe('https://feltlist.app');
  });

  it('CA-4: preserves explicit non-default ports including localhost', () => {
    expect(canonicalizeCorsOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    expect(canonicalizeCorsOrigin('http://localhost:3000/')).toBe('http://localhost:3000');
    expect(canonicalizeCorsOrigin('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
    expect(canonicalizeCorsOrigin('https://app.example:8443/')).toBe('https://app.example:8443');
    expect(canonicalizeCorsOrigin('http://app.example:443')).toBe('http://app.example:443');
    expect(canonicalizeCorsOrigin('https://app.example:80')).toBe('https://app.example:80');
  });

  it('CA-4: rejects non-http(s) schemes, wildcards, empty strings, and malformed values', () => {
    const invalid = [
      '',
      '   ',
      '*',
      'https://*.example.com',
      'ftp://app.example',
      'javascript:alert(1)',
      'app.example',
      'not-a-url',
      'null',
    ];

    for (const value of invalid) {
      expect(canonicalizeCorsOrigin(value), `expected null for "${value}"`).toBeNull();
    }
  });

  it('CA-4: rejects non-root paths and double trailing slashes', () => {
    expect(canonicalizeCorsOrigin('https://app.example/app')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example/api/v1')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example//')).toBeNull();
  });

  it('CA-4: rejects credentials including empty @ authority marker', () => {
    expect(canonicalizeCorsOrigin('https://user:pass@app.example')).toBeNull();
    expect(canonicalizeCorsOrigin('https://user@app.example')).toBeNull();
    expect(canonicalizeCorsOrigin('https://@app.example')).toBeNull();
    expect(canonicalizeCorsOrigin('https://:@app.example')).toBeNull();
  });

  it('CA-4: rejects query strings and fragments including empty ? and # markers', () => {
    expect(canonicalizeCorsOrigin('https://app.example?foo=bar')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example?')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example/?')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example#section')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example#')).toBeNull();
    expect(canonicalizeCorsOrigin('https://app.example/#')).toBeNull();
  });
});

describe('AppConfigService', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in env.schema.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('exposes typed getters from parsed environment', () => {
    const service = new AppConfigService(
      parseEnv({
        NODE_ENV: 'production',
        PORT: '4000',
        GEMINI_API_KEY: 'secret-token',
        CORS_ORIGINS: 'https://feltlist.app',
      }),
    );

    expect(service.isProduction).toBe(true);
    expect(service.port).toBe(4000);
    expect(service.geminiApiKey).toBe('secret-token');
    expect(service.corsOrigins).toEqual(['https://feltlist.app']);
    expect(service.trustProxyHops).toBe(1);
  });

  it('CA-1: exposes requestTimeoutMs getter for default and configured values', () => {
    expect(new AppConfigService(parseEnv({})).requestTimeoutMs).toBe(25000);
    expect(new AppConfigService(parseEnv({ REQUEST_TIMEOUT_MS: '15000' })).requestTimeoutMs).toBe(
      15000,
    );
  });

  it('CA-1: exposes shutdownDrainTimeoutMs getter for default and configured values', () => {
    expect(new AppConfigService(parseEnv({})).shutdownDrainTimeoutMs).toBe(15000);
    expect(
      new AppConfigService(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '2500' })).shutdownDrainTimeoutMs,
    ).toBe(2500);
  });

  it('CA-1: exposes maxConcurrentGenerations, geminiBudgetWindowMs and geminiBudgetMaxCalls getters', () => {
    const defaults = new AppConfigService(parseEnv({}));
    expect(defaults.maxConcurrentGenerations).toBe(3);
    expect(defaults.geminiBudgetWindowMs).toBe(60000);
    expect(defaults.geminiBudgetMaxCalls).toBe(5);

    const configured = new AppConfigService(
      parseEnv({
        MAX_CONCURRENT_GENERATIONS: '7',
        GEMINI_BUDGET_WINDOW_MS: '30000',
        GEMINI_BUDGET_MAX_CALLS: '12',
      }),
    );
    expect(configured.maxConcurrentGenerations).toBe(7);
    expect(configured.geminiBudgetWindowMs).toBe(30000);
    expect(configured.geminiBudgetMaxCalls).toBe(12);
  });

  it('CA-3: exposes trustProxyHops getter from parsed environment defaults and overrides', () => {
    expect(new AppConfigService(parseEnv({})).trustProxyHops).toBe(0);
    expect(
      new AppConfigService(parseEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'secret-token' }))
        .trustProxyHops,
    ).toBe(1);
    expect(
      new AppConfigService(
        parseEnv({
          NODE_ENV: 'production',
          GEMINI_API_KEY: 'secret-token',
          TRUST_PROXY_HOPS: '0',
        }),
      ).trustProxyHops,
    ).toBe(0);
    expect(
      new AppConfigService(
        parseEnv({
          NODE_ENV: 'production',
          GEMINI_API_KEY: 'secret-token',
          TRUST_PROXY_HOPS: '2',
        }),
      ).trustProxyHops,
    ).toBe(2);
  });

  it('CA-3: exposes default LangSmith getters and returns undefined for empty endpoint', () => {
    const service = new AppConfigService(parseEnv({}));

    expect(service.langsmithTracing).toBe(false);
    expect(service.langsmithApiKey).toBe('');
    expect(service.langsmithProject).toBe('feltlist-agent-evals');
    expect(service.langsmithEndpoint).toBeUndefined();
  });

  it('CA-3: exposes configured LangSmith getters when enabled', () => {
    const service = new AppConfigService(
      parseEnv({
        NODE_ENV: 'test',
        LANGSMITH_TRACING: 'true',
        LANGSMITH_API_KEY: 'ls_test',
        LANGSMITH_PROJECT: 'custom-evals',
        LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com',
      }),
    );

    expect(service.langsmithTracing).toBe(true);
    expect(service.langsmithApiKey).toBe('ls_test');
    expect(service.langsmithProject).toBe('custom-evals');
    expect(service.langsmithEndpoint).toBe('https://eu.api.smith.langchain.com');
  });

  it('CA-3: disableLangChainAutoTracing sets active tracing flags to false without touching credentials', () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      LANGSMITH_TRACING: 'true',
      LANGCHAIN_TRACING_V2: '1',
      LANGSMITH_API_KEY: 'ls_test_key',
      LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com',
      LANGSMITH_PROJECT: 'custom-evals',
    };

    disableLangChainAutoTracing(fakeEnv);

    expect(fakeEnv.LANGSMITH_TRACING).toBe('false');
    expect(fakeEnv.LANGCHAIN_TRACING_V2).toBe('false');
    expect(fakeEnv.LANGSMITH_API_KEY).toBe('ls_test_key');
    expect(fakeEnv.LANGSMITH_ENDPOINT).toBe('https://eu.api.smith.langchain.com');
    expect(fakeEnv.LANGSMITH_PROJECT).toBe('custom-evals');

    const upperCaseEnv: NodeJS.ProcessEnv = {
      LANGSMITH_TRACING: 'TRUE',
      LANGCHAIN_TRACING_V2: 'TRUE',
    };

    disableLangChainAutoTracing(upperCaseEnv);

    expect(upperCaseEnv.LANGSMITH_TRACING).toBe('false');
    expect(upperCaseEnv.LANGCHAIN_TRACING_V2).toBe('false');
  });

  it('CA-3: disableLangChainAutoTracing leaves absent or false tracing flags untouched', () => {
    const absentEnv: NodeJS.ProcessEnv = {
      LANGSMITH_API_KEY: 'ls_test_key',
      LANGSMITH_PROJECT: 'feltlist-agent-evals',
    };

    disableLangChainAutoTracing(absentEnv);

    expect('LANGSMITH_TRACING' in absentEnv).toBe(false);
    expect('LANGCHAIN_TRACING_V2' in absentEnv).toBe(false);
    expect(absentEnv.LANGSMITH_API_KEY).toBe('ls_test_key');
    expect(absentEnv.LANGSMITH_PROJECT).toBe('feltlist-agent-evals');

    const falseEnv: NodeJS.ProcessEnv = {
      LANGSMITH_TRACING: 'false',
      LANGCHAIN_TRACING_V2: 'false',
      LANGSMITH_ENDPOINT: 'http://localhost:1984',
    };

    disableLangChainAutoTracing(falseEnv);

    expect(falseEnv.LANGSMITH_TRACING).toBe('false');
    expect(falseEnv.LANGCHAIN_TRACING_V2).toBe('false');
    expect(falseEnv.LANGSMITH_ENDPOINT).toBe('http://localhost:1984');
  });

  it('CA-3: constructor does not mutate process.env and preserves langsmithTracing', () => {
    const originalLangsmithTracing = process.env.LANGSMITH_TRACING;
    const originalLangchainTracingV2 = process.env.LANGCHAIN_TRACING_V2;
    const originalApiKey = process.env.LANGSMITH_API_KEY;
    const originalEndpoint = process.env.LANGSMITH_ENDPOINT;

    try {
      process.env.LANGSMITH_TRACING = 'true';
      process.env.LANGCHAIN_TRACING_V2 = '1';
      process.env.LANGSMITH_API_KEY = 'ls_test_key';
      process.env.LANGSMITH_ENDPOINT = 'https://eu.api.smith.langchain.com';

      const service = new AppConfigService(
        parseEnv({
          NODE_ENV: 'test',
          LANGSMITH_TRACING: 'true',
          LANGSMITH_API_KEY: 'ls_test_key',
          LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com',
        }),
      );

      expect(service.langsmithTracing).toBe(true);
      expect(process.env.LANGSMITH_TRACING).toBe('true');
      expect(process.env.LANGCHAIN_TRACING_V2).toBe('1');
      expect(process.env.LANGSMITH_API_KEY).toBe('ls_test_key');
      expect(process.env.LANGSMITH_ENDPOINT).toBe('https://eu.api.smith.langchain.com');
    } finally {
      if (originalLangsmithTracing === undefined) {
        delete process.env.LANGSMITH_TRACING;
      } else {
        process.env.LANGSMITH_TRACING = originalLangsmithTracing;
      }
      if (originalLangchainTracingV2 === undefined) {
        delete process.env.LANGCHAIN_TRACING_V2;
      } else {
        process.env.LANGCHAIN_TRACING_V2 = originalLangchainTracingV2;
      }
      if (originalApiKey === undefined) {
        delete process.env.LANGSMITH_API_KEY;
      } else {
        process.env.LANGSMITH_API_KEY = originalApiKey;
      }
      if (originalEndpoint === undefined) {
        delete process.env.LANGSMITH_ENDPOINT;
      } else {
        process.env.LANGSMITH_ENDPOINT = originalEndpoint;
      }
    }
  });

  it('CA-3: onModuleInit disables LangChain auto-tracing in process.env while keeping config and credentials', () => {
    const originalLangsmithTracing = process.env.LANGSMITH_TRACING;
    const originalLangchainTracingV2 = process.env.LANGCHAIN_TRACING_V2;
    const originalApiKey = process.env.LANGSMITH_API_KEY;
    const originalEndpoint = process.env.LANGSMITH_ENDPOINT;

    try {
      process.env.LANGSMITH_TRACING = 'true';
      process.env.LANGCHAIN_TRACING_V2 = 'TRUE';
      process.env.LANGSMITH_API_KEY = 'ls_test_key';
      process.env.LANGSMITH_ENDPOINT = 'https://eu.api.smith.langchain.com';

      const service = new AppConfigService(
        parseEnv({
          NODE_ENV: 'test',
          LANGSMITH_TRACING: 'true',
          LANGSMITH_API_KEY: 'ls_test_key',
          LANGSMITH_ENDPOINT: 'https://eu.api.smith.langchain.com',
        }),
      );

      service.onModuleInit();

      expect(service.langsmithTracing).toBe(true);
      expect(process.env.LANGSMITH_TRACING).toBe('false');
      expect(process.env.LANGCHAIN_TRACING_V2).toBe('false');
      expect(process.env.LANGSMITH_API_KEY).toBe('ls_test_key');
      expect(process.env.LANGSMITH_ENDPOINT).toBe('https://eu.api.smith.langchain.com');
    } finally {
      if (originalLangsmithTracing === undefined) {
        delete process.env.LANGSMITH_TRACING;
      } else {
        process.env.LANGSMITH_TRACING = originalLangsmithTracing;
      }
      if (originalLangchainTracingV2 === undefined) {
        delete process.env.LANGCHAIN_TRACING_V2;
      } else {
        process.env.LANGCHAIN_TRACING_V2 = originalLangchainTracingV2;
      }
      if (originalApiKey === undefined) {
        delete process.env.LANGSMITH_API_KEY;
      } else {
        process.env.LANGSMITH_API_KEY = originalApiKey;
      }
      if (originalEndpoint === undefined) {
        delete process.env.LANGSMITH_ENDPOINT;
      } else {
        process.env.LANGSMITH_ENDPOINT = originalEndpoint;
      }
    }
  });
});
