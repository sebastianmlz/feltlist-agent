import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { APP_ENV_TOKEN, AppConfigModule, AppConfigService, parseEnv } from '@/config';
import { ObservabilityModule } from './observability.module';
import { AppShutdownService, SHUTDOWN_DRAIN_SETTLE_MS } from './shutdown.service';

function createConfig(shutdownDrainTimeoutMs = 500): AppConfigService {
  return new AppConfigService(
    parseEnv({
      SHUTDOWN_DRAIN_TIMEOUT_MS: String(shutdownDrainTimeoutMs),
    }),
  );
}

describe('AppShutdownService', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in shutdown.service.spec.ts'));
  });

  afterEach(() => {
    vi.useRealTimers();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1: starts ready with zero in-flight operations, configured timeout, and non-aborted signal', () => {
    const service = new AppShutdownService(createConfig(1200));

    expect(SHUTDOWN_DRAIN_SETTLE_MS).toBe(50);
    expect(service.isShuttingDown).toBe(false);
    expect(service.isReady).toBe(true);
    expect(service.inFlight).toBe(0);
    expect(service.drainTimeoutMs).toBe(1200);
    expect(service.abortSignal.aborted).toBe(false);
  });

  it('CA-1: resolves immediately when shutting down with zero in-flight operations and leaves no active timers', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(500));

    await service.beforeApplicationShutdown('SIGTERM');

    expect(service.isShuttingDown).toBe(true);
    expect(service.isReady).toBe(false);
    expect(service.inFlight).toBe(0);
    expect(service.abortSignal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-1: waits for active operations to drain and resolves immediately upon release without aborting or leaking timers', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(500));

    const releaseFirst = service.beginOperation();
    const releaseSecond = service.beginOperation();
    expect(releaseFirst).not.toBeNull();
    expect(releaseSecond).not.toBeNull();
    expect(service.inFlight).toBe(2);

    let settled = false;
    const shutdownPromise = service.beforeApplicationShutdown('SIGTERM').then(() => {
      settled = true;
    });

    expect(service.isShuttingDown).toBe(true);
    expect(service.isReady).toBe(false);
    expect(service.abortSignal.aborted).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseFirst!();
    expect(service.inFlight).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    expect(service.abortSignal.aborted).toBe(false);

    releaseSecond!();
    expect(service.inFlight).toBe(0);
    await shutdownPromise;

    expect(settled).toBe(true);
    expect(service.abortSignal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-1: reuses the same drain promise across repeated or concurrent shutdown calls without duplicating timers', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(500));
    const release = service.beginOperation();
    expect(release).not.toBeNull();

    const first = service.beginShutdown('SIGTERM');
    const second = service.beginShutdown('SIGINT');
    const third = service.beforeApplicationShutdown('SIGTERM');

    expect(first).toBe(second);
    expect(vi.getTimerCount()).toBe(1);

    release!();
    await Promise.all([first, second, third]);

    expect(service.inFlight).toBe(0);
    expect(service.isShuttingDown).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    await service.beforeApplicationShutdown('SIGTERM');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: rejects new operations with null once shutdown has started', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(500));
    const releaseActive = service.beginOperation();
    expect(releaseActive).not.toBeNull();

    const shutdownPromise = service.beginShutdown('SIGTERM');

    expect(service.beginOperation()).toBeNull();
    expect(service.inFlight).toBe(1);

    releaseActive!();
    await shutdownPromise;

    expect(service.beginOperation()).toBeNull();
    expect(service.inFlight).toBe(0);
  });

  it('CA-3: keeps inFlight accurate and never negative when release callbacks are invoked multiple times', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(500));

    const releaseFirst = service.beginOperation();
    const releaseSecond = service.beginOperation();
    expect(releaseFirst).not.toBeNull();
    expect(releaseSecond).not.toBeNull();
    expect(service.inFlight).toBe(2);

    let settled = false;
    const shutdownPromise = service.beginShutdown('SIGTERM').then(() => {
      settled = true;
    });

    releaseFirst!();
    releaseFirst!();
    expect(service.inFlight).toBe(1);
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseSecond!();
    releaseSecond!();
    releaseSecond!();
    await shutdownPromise;

    expect(settled).toBe(true);
    expect(service.inFlight).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: aborts abortSignal when drain timeout elapses and finishes after bounded settle margin', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(200));
    const releaseStuck = service.beginOperation();
    expect(releaseStuck).not.toBeNull();

    const onAbort = vi.fn();
    service.abortSignal.addEventListener('abort', onAbort, { once: true });

    let settled = false;
    const shutdownPromise = service.beginShutdown('SIGTERM').then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(199);
    expect(service.abortSignal.aborted).toBe(false);
    expect(onAbort).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(service.abortSignal.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(service.abortSignal.reason).toBeInstanceOf(Error);
    expect((service.abortSignal.reason as Error).name).toBe('AbortError');
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(SHUTDOWN_DRAIN_SETTLE_MS);
    await shutdownPromise;

    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    releaseStuck!();
    expect(service.inFlight).toBe(0);
  });

  it('CA-3: resolves promptly when an aborted operation releases during the settle window without leaking timers', async () => {
    vi.useFakeTimers();
    const service = new AppShutdownService(createConfig(200));
    const release = service.beginOperation();
    expect(release).not.toBeNull();

    service.abortSignal.addEventListener(
      'abort',
      () => {
        release!();
      },
      { once: true },
    );

    const shutdownPromise = service.beginShutdown('SIGTERM');

    await vi.advanceTimersByTimeAsync(200);
    await shutdownPromise;

    expect(service.abortSignal.aborted).toBe(true);
    expect(service.inFlight).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-1: is provided and exported by ObservabilityModule and invoked by Nest app.close()', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppConfigModule, ObservabilityModule],
    })
      .overrideProvider(APP_ENV_TOKEN)
      .useValue(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: '250' }))
      .compile();

    const app = moduleRef.createNestApplication();
    await app.init();

    const shutdown = app.get(AppShutdownService);
    expect(shutdown.isReady).toBe(true);
    expect(shutdown.isShuttingDown).toBe(false);
    expect(shutdown.drainTimeoutMs).toBe(250);

    await app.close();

    expect(shutdown.isShuttingDown).toBe(true);
    expect(shutdown.isReady).toBe(false);
  });
});
