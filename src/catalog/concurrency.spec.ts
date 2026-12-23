import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  CATALOG_DEFAULT_CONCURRENCY,
  CATALOG_MAX_CONCURRENCY,
  CATALOG_MIN_CONCURRENCY,
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  PREVIEW_SOURCES,
  UNRESOLVED_CATALOG_REASONS,
} from './catalog.types';
import type {
  CatalogAttribution,
  CatalogDeezerAttribution,
  CatalogItunesAttribution,
  CatalogProvider,
  CatalogResolutionResult,
  CatalogResolutionStats,
  CatalogResolveOptions,
  CatalogTrackProposal,
  PreviewSource,
  ResolvedCatalogTrack,
  UnresolvedCatalogProposal,
  UnresolvedCatalogReason,
} from './catalog.types';
import { mapWithConcurrency, normalizeConcurrency } from './concurrency';
import type { DeezerSearchOptions } from './deezer.types';
import type { ItunesSearchOptions } from './itunes.types';
import type { TrackMatchOptions, TrackProposal } from './track-matcher.types';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('catalog.types', () => {
  it('CA-4: exposes documented concurrency bounds, enums, and ToS attribution constants', () => {
    expect(CATALOG_DEFAULT_CONCURRENCY).toBe(5);
    expect(CATALOG_MIN_CONCURRENCY).toBe(1);
    expect(CATALOG_MAX_CONCURRENCY).toBe(20);
    expect(PREVIEW_SOURCES).toEqual(['deezer', 'itunes', 'none']);
    expect(CATALOG_PROVIDERS).toEqual(['deezer', 'itunes']);
    expect(UNRESOLVED_CATALOG_REASONS).toEqual([
      'invalid_proposal',
      'not_found',
      'no_match',
      'deezer_error',
    ]);
    expect(DEEZER_ATTRIBUTION).toEqual({
      name: 'Deezer',
      url: 'https://www.deezer.com',
    });
    expect(ITUNES_ATTRIBUTION).toEqual({
      name: 'iTunes',
      notice: 'provided courtesy of iTunes',
      url: 'https://www.apple.com/itunes/',
    });
  });

  it('CA-4: defines public catalog service interfaces matching the design contract', () => {
    expectTypeOf<PreviewSource>().toEqualTypeOf<'deezer' | 'itunes' | 'none'>();
    expectTypeOf<CatalogProvider>().toEqualTypeOf<'deezer' | 'itunes'>();
    expectTypeOf<UnresolvedCatalogReason>().toEqualTypeOf<
      'invalid_proposal' | 'not_found' | 'no_match' | 'deezer_error'
    >();
    expectTypeOf<CatalogDeezerAttribution>().toEqualTypeOf<{
      name: 'Deezer';
      url: 'https://www.deezer.com';
    }>();
    expectTypeOf<CatalogItunesAttribution>().toEqualTypeOf<{
      name: 'iTunes';
      notice: 'provided courtesy of iTunes';
      url: 'https://www.apple.com/itunes/';
    }>();
    expectTypeOf<CatalogTrackProposal>().toExtend<TrackProposal>();
    expectTypeOf<CatalogResolveOptions>().toEqualTypeOf<{
      concurrency?: number;
      deezerOptions?: DeezerSearchOptions;
      itunesOptions?: ItunesSearchOptions;
      matchOptions?: TrackMatchOptions;
      allowExplicit?: boolean;
    }>();

    const proposal: CatalogTrackProposal = {
      artist: 'Soda Stereo',
      title: 'De Música Ligera',
      reason: 'High-energy classic rock anthem matching the requested mood',
    };

    const track: ResolvedCatalogTrack = {
      isrc: 'ARBB09000012',
      deezerTrackId: '123456',
      title: 'De Música Ligera',
      artist: 'Soda Stereo',
      album: 'Canción Animal',
      durationSec: 212,
      explicit: false,
      popularityRank: 850000,
      coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/abc/500x500-000000-80-0-0.jpg',
      previewUrl:
        'https://cdnt-preview.dzcdn.net/api/1/1/a/b/c/0/abc.mp3?hdnea=exp=1700000000~hmac=123',
      previewSource: 'deezer',
      externalUrl: 'https://www.deezer.com/track/123456',
      reason: proposal.reason,
    };

    const unresolved: UnresolvedCatalogProposal = {
      proposal: { artist: 'Unknown Artist', title: 'Missing Song' },
      reason: 'not_found',
    };

    const stats: CatalogResolutionStats = {
      proposedCount: 2,
      resolvedCount: 1,
      fallbackUsedCount: 0,
      missingPreviewCount: 0,
    };

    const attribution: CatalogAttribution = {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    };

    const result: CatalogResolutionResult = {
      tracks: [track],
      unresolved: [unresolved],
      stats,
      attribution,
    };

    expect(result.tracks).toHaveLength(1);
    expect(result.unresolved[0]?.reason).toBe('not_found');
    expect(result.attribution.itunes).toBeUndefined();
  });
});

describe('normalizeConcurrency', () => {
  it('CA-1: truncates and preserves valid finite positive integers within 1..20', () => {
    expect(normalizeConcurrency(1)).toBe(1);
    expect(normalizeConcurrency(5)).toBe(5);
    expect(normalizeConcurrency(20)).toBe(20);
    expect(normalizeConcurrency(3.9)).toBe(3);
    expect(normalizeConcurrency(7.1)).toBe(7);
    expect(normalizeConcurrency(0.5)).toBe(1);
  });

  it('CA-1: clamps values above CATALOG_MAX_CONCURRENCY to 20', () => {
    expect(normalizeConcurrency(21)).toBe(20);
    expect(normalizeConcurrency(99)).toBe(20);
    expect(normalizeConcurrency(1000.8)).toBe(20);
  });

  it('CA-1: falls back to the provided fallback when value is undefined, non-positive, or non-finite', () => {
    expect(normalizeConcurrency(undefined, 8)).toBe(8);
    expect(normalizeConcurrency(0, 8)).toBe(8);
    expect(normalizeConcurrency(-3, 8)).toBe(8);
    expect(normalizeConcurrency(Number.NaN, 8)).toBe(8);
    expect(normalizeConcurrency(Number.POSITIVE_INFINITY, 8)).toBe(8);
    expect(normalizeConcurrency(Number.NEGATIVE_INFINITY, 8)).toBe(8);
  });

  it('CA-1: sanitizes invalid fallback values and defaults to CATALOG_DEFAULT_CONCURRENCY (5)', () => {
    expect(normalizeConcurrency(undefined)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(normalizeConcurrency(Number.NaN, 0)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(normalizeConcurrency(0, -10)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(normalizeConcurrency(undefined, Number.POSITIVE_INFINITY)).toBe(
      CATALOG_DEFAULT_CONCURRENCY,
    );
    expect(normalizeConcurrency(undefined, 50)).toBe(CATALOG_MAX_CONCURRENCY);
    expect(normalizeConcurrency(undefined, 3.7)).toBe(3);
  });
});

describe('mapWithConcurrency', () => {
  it('CA-1: returns an empty array without invoking worker for empty input', async () => {
    const worker = vi.fn((item: number) => Promise.resolve(item * 2));

    const results = await mapWithConcurrency([], 5, worker);

    expect(results).toEqual([]);
    expect(worker).not.toHaveBeenCalled();
  });

  it('CA-1: processes 25 items with concurrency 5 peaking at 5 in flight and preserving order', async () => {
    const items = Array.from({ length: 25 }, (_, i) => `track-${i}`);
    const deferredByIndex = new Map<number, Deferred<string>>();
    const startedIndices: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const pending = mapWithConcurrency(items, 5, async (item, index) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      startedIndices.push(index);

      const deferred = createDeferred<string>();
      deferredByIndex.set(index, deferred);
      try {
        return await deferred.promise;
      } finally {
        inFlight -= 1;
      }
    });

    await flushMicrotasks();
    expect(inFlight).toBe(5);
    expect(maxInFlight).toBe(5);

    while (deferredByIndex.size > 0) {
      // Resolve currently in-flight tasks in reverse index order to stress order preservation.
      const activeIndices = [...deferredByIndex.keys()].sort((a, b) => b - a);
      for (const index of activeIndices) {
        const deferred = deferredByIndex.get(index);
        deferredByIndex.delete(index);
        deferred?.resolve(`resolved-${index}`);
      }
      await flushMicrotasks();
      expect(inFlight).toBeLessThanOrEqual(5);
    }

    const results = await pending;

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBe(5);
    expect(startedIndices).toHaveLength(25);
    expect(results).toEqual(items.map((_, index) => `resolved-${index}`));
  });

  it('CA-1: executes strictly sequentially when concurrency is 1', async () => {
    const items = [10, 20, 30, 40];
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await mapWithConcurrency(items, 1, async (item, index) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`start-${index}`);
      await Promise.resolve();
      events.push(`end-${index}`);
      inFlight -= 1;
      return item + index;
    });

    expect(maxInFlight).toBe(1);
    expect(events).toEqual([
      'start-0',
      'end-0',
      'start-1',
      'end-1',
      'start-2',
      'end-2',
      'start-3',
      'end-3',
    ]);
    expect(results).toEqual([10, 21, 32, 43]);
  });

  it('CA-1: caps active workers at items.length when fewer items than concurrency limit', async () => {
    const deferreds = [createDeferred<string>(), createDeferred<string>()];
    let inFlight = 0;
    let maxInFlight = 0;

    const pending = mapWithConcurrency(['a', 'b'], 5, async (item, index) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = deferreds[index]!;
      try {
        return await deferred.promise;
      } finally {
        inFlight -= 1;
      }
    });

    await flushMicrotasks();
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBeLessThanOrEqual(2);

    deferreds[1]!.resolve('second');
    deferreds[0]!.resolve('first');

    const results = await pending;
    expect(results).toEqual(['first', 'second']);
  });

  it('CA-1: normalizes invalid and out-of-range concurrency values (0, -3, NaN, 99)', async () => {
    const measureMaxInFlight = async (itemCount: number, limit: number): Promise<number> => {
      const items = Array.from({ length: itemCount }, (_, i) => i);
      const deferreds = new Map<number, Deferred<number>>();
      let inFlight = 0;
      let maxInFlight = 0;

      const pending = mapWithConcurrency(items, limit, async (item) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const deferred = createDeferred<number>();
        deferreds.set(item, deferred);
        try {
          return await deferred.promise;
        } finally {
          inFlight -= 1;
        }
      });

      await flushMicrotasks();
      while (deferreds.size > 0) {
        const batch = [...deferreds.entries()];
        deferreds.clear();
        for (const [item, deferred] of batch) {
          deferred.resolve(item);
        }
        await flushMicrotasks();
      }

      await pending;
      return maxInFlight;
    };

    expect(await measureMaxInFlight(10, 0)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(await measureMaxInFlight(10, -3)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(await measureMaxInFlight(10, Number.NaN)).toBe(CATALOG_DEFAULT_CONCURRENCY);
    expect(await measureMaxInFlight(25, 99)).toBe(CATALOG_MAX_CONCURRENCY);
  });

  it('CA-1: stops scheduling new work on rejection, waits for in-flight workers, and rethrows first error', async () => {
    const items = [0, 1, 2, 3, 4];
    const deferreds = items.map(() => createDeferred<string>());
    const started: number[] = [];
    let worker2Finished = false;
    const firstError = new Error('boom-first');
    const secondError = new Error('boom-second');

    const pending = mapWithConcurrency(items, 2, async (_item, index) => {
      started.push(index);
      const deferred = deferreds[index]!;
      try {
        return await deferred.promise;
      } finally {
        if (index === 1) {
          worker2Finished = true;
        }
      }
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);

    // Reject first task while task 1 is still in flight.
    deferreds[0]!.reject(firstError);
    await flushMicrotasks();

    let settled = false;
    const caught = pending.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );

    await flushMicrotasks();
    // Should wait for in-flight worker 1 before settling, and never start indices 2, 3, 4.
    expect(started).toEqual([0, 1]);
    expect(settled).toBe(false);
    expect(worker2Finished).toBe(false);

    // Rejecting the second in-flight worker must not trigger unhandledRejection and firstError wins.
    deferreds[1]!.reject(secondError);

    const error = await caught;
    expect(worker2Finished).toBe(true);
    expect(started).toEqual([0, 1]);
    expect(error).toBe(firstError);
  });

  it('CA-5: does not mutate the input array and passes each item with its original index', async () => {
    const items = Object.freeze(['first', 'second', 'third']);
    const seen: Array<{ item: string; index: number }> = [];

    const results = await mapWithConcurrency(items, 2, (item, index) => {
      seen.push({ item, index });
      return Promise.resolve(`${index}:${item}`);
    });

    expect(results).toEqual(['0:first', '1:second', '2:third']);
    expect(seen).toHaveLength(3);
    expect(seen).toContainEqual({ item: 'first', index: 0 });
    expect(seen).toContainEqual({ item: 'second', index: 1 });
    expect(seen).toContainEqual({ item: 'third', index: 2 });
  });
});
