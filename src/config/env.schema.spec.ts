import { describe, expect, it } from 'vitest';
import { AppConfigService } from './app-config.service';
import { parseEnv } from './env.schema';

describe('parseEnv', () => {
  it('applies safe defaults when optional variables are omitted', () => {
    const env = parseEnv({});

    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 3001,
      GEMINI_API_KEY: '',
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      CORS_ORIGINS: ['http://localhost:3000'],
      HTTP_TIMEOUT_MS: 8000,
      CATALOG_CONCURRENCY: 5,
      RATE_LIMIT_TTL_MS: 60000,
      RATE_LIMIT_MAX: 10,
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
      CATALOG_CONCURRENCY: 8,
      RATE_LIMIT_TTL_MS: 30000,
      RATE_LIMIT_MAX: 25,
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
});

describe('AppConfigService', () => {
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
  });
});
