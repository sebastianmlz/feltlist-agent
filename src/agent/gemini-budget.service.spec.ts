import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { AppConfigService, parseEnv } from '@/config';
import { GEMINI_BUDGET_NOW_TOKEN, GeminiBudgetService } from './gemini-budget.service';

const BASE_TIME_MS = 1_700_000_000_000;

function createConfig(overrides: { windowMs?: number; maxCalls?: number } = {}): AppConfigService {
  return new AppConfigService(
    parseEnv({
      ...(overrides.windowMs !== undefined
        ? { GEMINI_BUDGET_WINDOW_MS: String(overrides.windowMs) }
        : {}),
      ...(overrides.maxCalls !== undefined
        ? { GEMINI_BUDGET_MAX_CALLS: String(overrides.maxCalls) }
        : {}),
    }),
  );
}

describe('GeminiBudgetService', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in gemini-budget.service.spec.ts'));
  });

  afterEach(() => {
    vi.useRealTimers();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-2: exports GEMINI_BUDGET_NOW_TOKEN symbol and exposes configured windowMs and maxCalls', () => {
    expect(typeof GEMINI_BUDGET_NOW_TOKEN).toBe('symbol');

    const service = new GeminiBudgetService(
      createConfig({ windowMs: 30_000, maxCalls: 4 }),
      () => BASE_TIME_MS,
    );

    expect(service.windowMs).toBe(30_000);
    expect(service.maxCalls).toBe(4);
  });

  it('CA-2: allows calls up to maxCalls and rejects with retryAfterSec once exhausted', () => {
    let nowMs = BASE_TIME_MS;
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 60_000, maxCalls: 3 }),
      () => nowMs,
    );

    expect(service.tryConsume()).toEqual({ allowed: true });
    nowMs += 5_000;
    expect(service.tryConsume()).toEqual({ allowed: true });
    nowMs += 5_000;
    expect(service.tryConsume()).toEqual({ allowed: true });

    // Oldest call at BASE_TIME_MS expires at BASE_TIME_MS + 60_000; 50_000 ms left -> 50 s.
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 50 });
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 50 });
  });

  it('CA-2: checkAvailability is non-destructive and reports retryAfterSec without consuming a slot', () => {
    let nowMs = BASE_TIME_MS;
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 10_000, maxCalls: 2 }),
      () => nowMs,
    );

    expect(service.checkAvailability()).toEqual({ available: true });
    expect(service.checkAvailability()).toEqual({ available: true });
    expect(service.tryConsume()).toEqual({ allowed: true });
    expect(service.checkAvailability()).toEqual({ available: true });
    expect(service.tryConsume()).toEqual({ allowed: true });

    nowMs += 2_500;
    expect(service.checkAvailability()).toEqual({ available: false, retryAfterSec: 8 });
    expect(service.checkAvailability()).toEqual({ available: false, retryAfterSec: 8 });
  });

  it('CA-2: computes retryAfterSec rounded up to at least 1 second from the oldest active call', () => {
    let nowMs = BASE_TIME_MS;
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 10_000, maxCalls: 1 }),
      () => nowMs,
    );

    expect(service.tryConsume()).toEqual({ allowed: true });

    // 1 ms remaining in the window must still round up to 1 second.
    nowMs = BASE_TIME_MS + 9_999;
    expect(service.checkAvailability()).toEqual({ available: false, retryAfterSec: 1 });
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 1 });

    // 1_001 ms remaining rounds up to 2 seconds.
    nowMs = BASE_TIME_MS + 8_999;
    expect(service.checkAvailability()).toEqual({ available: false, retryAfterSec: 2 });
  });

  it('CA-2: slides the window strictly so timestamps <= now - windowMs expire and free slots', () => {
    let nowMs = BASE_TIME_MS;
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 10_000, maxCalls: 2 }),
      () => nowMs,
    );

    expect(service.tryConsume()).toEqual({ allowed: true }); // t = 0
    nowMs = BASE_TIME_MS + 4_000;
    expect(service.tryConsume()).toEqual({ allowed: true }); // t = 4_000

    // At t = 9_999 neither timestamp has expired.
    nowMs = BASE_TIME_MS + 9_999;
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 1 });

    // At t = 10_000 the first timestamp expires (0 <= 10_000 - 10_000), freeing 1 slot.
    nowMs = BASE_TIME_MS + 10_000;
    expect(service.checkAvailability()).toEqual({ available: true });
    expect(service.tryConsume()).toEqual({ allowed: true }); // t = 10_000

    // Now active timestamps are [4_000, 10_000]; oldest expires at t = 14_000 (4 s left).
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 4 });

    // Advancing to t = 14_000 frees the second call's slot.
    nowMs = BASE_TIME_MS + 14_000;
    expect(service.tryConsume()).toEqual({ allowed: true });
  });

  it('CA-2: consumes synchronously and prevents oversubscription on the last slot across concurrent callers', async () => {
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 60_000, maxCalls: 2 }),
      () => BASE_TIME_MS,
    );

    const results = await Promise.all(
      Array.from({ length: 5 }, () => Promise.resolve().then(() => service.tryConsume())),
    );

    const allowedCount = results.filter((result) => result.allowed).length;
    const rejected = results.filter((result) => !result.allowed);

    expect(allowedCount).toBe(2);
    expect(rejected).toHaveLength(3);
    for (const item of rejected) {
      expect(item).toEqual({ allowed: false, retryAfterSec: 60 });
    }
  });

  it('CA-2: reset clears recorded timestamps and restores full availability', () => {
    const service = new GeminiBudgetService(
      createConfig({ windowMs: 60_000, maxCalls: 1 }),
      () => BASE_TIME_MS,
    );

    expect(service.tryConsume()).toEqual({ allowed: true });
    expect(service.checkAvailability()).toEqual({ available: false, retryAfterSec: 60 });

    service.reset();

    expect(service.checkAvailability()).toEqual({ available: true });
    expect(service.tryConsume()).toEqual({ allowed: true });
  });

  it('CA-2: defaults to Date.now when no clock function is injected', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME_MS);

    const service = new GeminiBudgetService(createConfig({ windowMs: 10_000, maxCalls: 1 }));

    expect(service.tryConsume()).toEqual({ allowed: true });
    expect(service.tryConsume()).toEqual({ allowed: false, retryAfterSec: 10 });

    vi.advanceTimersByTime(10_000);
    expect(service.tryConsume()).toEqual({ allowed: true });
  });
});
