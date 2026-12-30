import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AppShutdownService } from '@/common';
import { AppConfigService, parseEnv } from '@/config';
import { GenerationLimiterService } from './generation-limiter.service';

function createLimiter(
  maxConcurrentGenerations?: number,
  shutdown?: AppShutdownService,
): GenerationLimiterService {
  const env = parseEnv(
    maxConcurrentGenerations !== undefined
      ? { MAX_CONCURRENT_GENERATIONS: String(maxConcurrentGenerations) }
      : {},
  );
  return new GenerationLimiterService(new AppConfigService(env), shutdown);
}

function createShutdown(drainTimeoutMs = 500): AppShutdownService {
  return new AppShutdownService(
    new AppConfigService(parseEnv({ SHUTDOWN_DRAIN_TIMEOUT_MS: String(drainTimeoutMs) })),
  );
}

describe('GenerationLimiterService', () => {
  it('CA-1: exposes maxConcurrent from AppConfigService and starts with inFlight = 0', () => {
    const limiter = createLimiter(4);

    expect(limiter.maxConcurrent).toBe(4);
    expect(limiter.inFlight).toBe(0);
  });

  it('CA-1: allows acquiring up to maxConcurrent permits and rejects further attempts with null', () => {
    const limiter = createLimiter(2);

    const release1 = limiter.tryAcquire();
    const release2 = limiter.tryAcquire();
    const release3 = limiter.tryAcquire();

    expect(release1).toBeTypeOf('function');
    expect(release2).toBeTypeOf('function');
    expect(release3).toBeNull();
    expect(limiter.inFlight).toBe(2);

    release1?.();
    release2?.();
    expect(limiter.inFlight).toBe(0);
  });

  it('CA-1: admits a new request immediately after an active permit is released', () => {
    const limiter = createLimiter(2);

    const release1 = limiter.tryAcquire();
    const release2 = limiter.tryAcquire();
    expect(limiter.tryAcquire()).toBeNull();

    release1?.();
    expect(limiter.inFlight).toBe(1);

    const release3 = limiter.tryAcquire();
    expect(release3).toBeTypeOf('function');
    expect(limiter.inFlight).toBe(2);
    expect(limiter.tryAcquire()).toBeNull();

    release2?.();
    release3?.();
    expect(limiter.inFlight).toBe(0);
  });

  it('CA-1: makes each release callback idempotent so repeated calls never over-decrement inFlight', () => {
    const limiter = createLimiter(2);

    const release1 = limiter.tryAcquire();
    const release2 = limiter.tryAcquire();
    expect(limiter.inFlight).toBe(2);

    release1?.();
    release1?.();
    release1?.();
    expect(limiter.inFlight).toBe(1);

    release2?.();
    release2?.();
    expect(limiter.inFlight).toBe(0);
  });

  it('CA-1: enforces strict single-flight capacity when maxConcurrent is 1 across multiple cycles', () => {
    const limiter = createLimiter(1);

    const first = limiter.tryAcquire();
    expect(first).toBeTypeOf('function');
    expect(limiter.inFlight).toBe(1);
    expect(limiter.tryAcquire()).toBeNull();

    first?.();
    expect(limiter.inFlight).toBe(0);

    const second = limiter.tryAcquire();
    expect(second).toBeTypeOf('function');
    expect(limiter.inFlight).toBe(1);
    expect(limiter.tryAcquire()).toBeNull();

    second?.();
    expect(limiter.inFlight).toBe(0);
  });

  it('CA-3: coordinates inFlight count with AppShutdownService across acquire and idempotent release', () => {
    const shutdown = createShutdown();
    const limiter = createLimiter(2, shutdown);

    const release1 = limiter.tryAcquire();
    const release2 = limiter.tryAcquire();

    expect(release1).toBeTypeOf('function');
    expect(release2).toBeTypeOf('function');
    expect(limiter.inFlight).toBe(2);
    expect(shutdown.inFlight).toBe(2);

    release1?.();
    release1?.();
    expect(limiter.inFlight).toBe(1);
    expect(shutdown.inFlight).toBe(1);

    release2?.();
    release2?.();
    expect(limiter.inFlight).toBe(0);
    expect(shutdown.inFlight).toBe(0);
  });

  it('CA-3: returns null from tryAcquire once shutdown has started without incrementing inFlight', async () => {
    const shutdown = createShutdown();
    const limiter = createLimiter(2, shutdown);

    await shutdown.beginShutdown('SIGTERM');

    expect(limiter.tryAcquire()).toBeNull();
    expect(limiter.inFlight).toBe(0);
    expect(shutdown.inFlight).toBe(0);
  });

  it('CA-3: rejects new permits during active drain while allowing in-flight permits to complete drain', async () => {
    const shutdown = createShutdown(500);
    const limiter = createLimiter(2, shutdown);

    const release1 = limiter.tryAcquire();
    expect(release1).toBeTypeOf('function');
    expect(limiter.inFlight).toBe(1);
    expect(shutdown.inFlight).toBe(1);

    const drainPromise = shutdown.beginShutdown('SIGTERM');

    expect(limiter.tryAcquire()).toBeNull();
    expect(limiter.inFlight).toBe(1);
    expect(shutdown.inFlight).toBe(1);

    release1?.();
    await drainPromise;

    expect(limiter.inFlight).toBe(0);
    expect(shutdown.inFlight).toBe(0);
    expect(shutdown.abortSignal.aborted).toBe(false);
  });
});
