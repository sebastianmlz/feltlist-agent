import {
  CATALOG_DEFAULT_CONCURRENCY,
  CATALOG_MAX_CONCURRENCY,
  CATALOG_MIN_CONCURRENCY,
} from './catalog.types';

function positiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeConcurrency(
  value: number | undefined,
  fallback = CATALOG_DEFAULT_CONCURRENCY,
): number {
  const limit = positiveFinite(value) ?? positiveFinite(fallback) ?? CATALOG_DEFAULT_CONCURRENCY;
  return Math.min(CATALOG_MAX_CONCURRENCY, Math.max(CATALOG_MIN_CONCURRENCY, Math.trunc(limit)));
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const workerCount = Math.min(normalizeConcurrency(concurrency), items.length);
  const pending = items.entries();
  const results: R[] = [];
  let failure: { error: unknown } | undefined;

  async function run(): Promise<void> {
    while (!failure) {
      const next = pending.next();
      if (next.done) return;
      const [index, item] = next.value;
      try {
        results[index] = await worker(item, index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, run));
  if (failure) throw failure.error;
  return results;
}
