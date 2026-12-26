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

export interface MapWithConcurrencyOptions {
  signal?: AbortSignal;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

export function createRequestTimeout(timeoutMs: number, external?: AbortSignal) {
  const controller = new AbortController();
  if (external?.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  const abort = () => controller.abort();
  external?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', abort);
    },
  };
}

export class AsyncSemaphore {
  readonly limit: number;
  private active = 0;
  private readonly waiters = new Set<() => void>();

  constructor(limit: number) {
    this.limit = normalizeConcurrency(limit);
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiters.size;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      throwIfAborted(signal);
      if (this.active < this.limit) {
        this.active++;
        resolve(this.createRelease());
        return;
      }

      const grant = () => {
        signal?.removeEventListener('abort', cancel);
        resolve(this.createRelease());
      };
      const cancel = () => {
        this.waiters.delete(grant);
        signal?.removeEventListener('abort', cancel);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      this.waiters.add(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Transferir el permiso al primero de la cola sin dejarlo libre entre turnos.
      const next = this.waiters.values().next().value;
      if (next) {
        this.waiters.delete(next);
        next();
      } else {
        this.active--;
      }
    };
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  { signal }: MapWithConcurrencyOptions = {},
): Promise<R[]> {
  const workerCount = Math.min(normalizeConcurrency(concurrency), items.length);
  const pending = items.entries();
  const results: R[] = [];
  let failure: { error: unknown } | undefined;

  async function run(): Promise<void> {
    while (!failure && !signal?.aborted) {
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
  throwIfAborted(signal);
  if (failure) throw failure.error;
  return results;
}
