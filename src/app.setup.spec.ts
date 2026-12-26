import type { INestApplication } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { describe, expect, it, vi } from 'vitest';
import { configureApp } from './app.setup';
import { REQUEST_ID_HEADER } from './common';
import type { AppConfigService } from './config';

type StaticOrigin = boolean | string | RegExp | (boolean | string | RegExp)[];

function createFakeApp(instance: Record<string, unknown>) {
  const enableCors = vi.fn<(options: CorsOptions) => void>();
  const getInstance = vi.fn(() => instance);
  const getHttpAdapter = vi.fn(() => ({ getInstance }));

  const app = {
    enableCors,
    getHttpAdapter,
  } as unknown as INestApplication;

  return { app, enableCors, getHttpAdapter, getInstance };
}

function createFakeConfig(
  overrides: Partial<
    Pick<AppConfigService, 'isProduction' | 'corsOrigins' | 'trustProxyHops'>
  > = {},
) {
  return {
    isProduction: false,
    corsOrigins: ['https://feltlist.app', 'https://preview.feltlist.app'],
    trustProxyHops: 0,
    ...overrides,
  } as AppConfigService;
}

describe('configureApp', () => {
  it('CA-2: enables CORS using config.corsOrigins and expected security settings', () => {
    const set = vi.fn();
    const { app, enableCors } = createFakeApp({ set });
    const config = createFakeConfig({
      isProduction: false,
      corsOrigins: ['https://feltlist.app', 'https://preview.feltlist.app'],
    });

    configureApp(app, config);

    expect(enableCors).toHaveBeenCalledTimes(1);
    const corsOptions = enableCors.mock.calls[0]?.[0];
    if (!corsOptions || typeof corsOptions.origin !== 'function') {
      throw new Error('Expected enableCors to receive CorsOptions with an origin callback');
    }

    expect(corsOptions.methods).toEqual(['GET', 'POST', 'OPTIONS']);
    expect(corsOptions.allowedHeaders).toEqual(['Content-Type', 'Accept', REQUEST_ID_HEADER]);
    expect(corsOptions.exposedHeaders).toEqual([REQUEST_ID_HEADER, 'Retry-After']);
    expect(corsOptions.credentials).toBe(false);
    expect(corsOptions.optionsSuccessStatus).toBe(204);

    const callback = vi.fn<(err: Error | null, allow?: StaticOrigin) => void>();
    corsOptions.origin('https://feltlist.app', callback);
    corsOptions.origin('https://preview.feltlist.app', callback);
    corsOptions.origin('https://feltlist.app.evil.com', callback);
    corsOptions.origin(undefined, callback);

    expect(callback.mock.calls).toEqual([
      [null, true],
      [null, true],
      [null, false],
      [null, true],
    ]);
  });

  it('CA-3: configures Express trust proxy to 1 when trustProxyHops is 1', () => {
    const set = vi.fn();
    const { app, enableCors } = createFakeApp({ set });
    const config = createFakeConfig({ isProduction: false, trustProxyHops: 1 });

    configureApp(app, config);

    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith('trust proxy', 1);
    expect(enableCors).toHaveBeenCalledTimes(1);
  });

  it('CA-3: configures Express trust proxy to 2 when trustProxyHops is 2', () => {
    const set = vi.fn();
    const { app, enableCors } = createFakeApp({ set });
    const config = createFakeConfig({ isProduction: true, trustProxyHops: 2 });

    configureApp(app, config);

    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith('trust proxy', 2);
    expect(enableCors).toHaveBeenCalledTimes(1);
  });

  it('CA-3: does not configure trust proxy when trustProxyHops is 0 even in production', () => {
    const set = vi.fn();
    const { app, enableCors } = createFakeApp({ set });
    const config = createFakeConfig({ isProduction: true, trustProxyHops: 0 });

    configureApp(app, config);

    expect(set).not.toHaveBeenCalled();
    expect(enableCors).toHaveBeenCalledTimes(1);
  });

  it('CA-3: does not configure trust proxy when trustProxyHops is 0 in non-production', () => {
    const set = vi.fn();
    const { app, enableCors } = createFakeApp({ set });
    const config = createFakeConfig({ isProduction: false, trustProxyHops: 0 });

    configureApp(app, config);

    expect(set).not.toHaveBeenCalled();
    expect(enableCors).toHaveBeenCalledTimes(1);
  });

  it('CA-3: still enables CORS when the underlying HTTP instance does not expose set()', () => {
    const { app, enableCors } = createFakeApp({});
    const config = createFakeConfig({ isProduction: true, trustProxyHops: 1 });

    expect(() => configureApp(app, config)).not.toThrow();
    expect(enableCors).toHaveBeenCalledTimes(1);
  });
});
