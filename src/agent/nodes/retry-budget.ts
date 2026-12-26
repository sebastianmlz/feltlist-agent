import { createRequestTimeout, throwIfAborted } from '@/catalog/concurrency';

export const RETRY_DEADLINE_RESERVE_MS = 1_000;

export type RetryBudgetResult<T> = { timedOut: false; value: T } | { timedOut: true };

export function resolveFiniteDeadline(deadlineAtMs: unknown): number | undefined {
  return typeof deadlineAtMs === 'number' && Number.isFinite(deadlineAtMs)
    ? deadlineAtMs
    : undefined;
}

export function computeRetryDeadline(
  deadlineAtMs: number,
  reserveMs = RETRY_DEADLINE_RESERVE_MS,
): number {
  return deadlineAtMs - reserveMs;
}

export async function runWithRetryBudget<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
  externalSignal?: AbortSignal,
): Promise<RetryBudgetResult<T>> {
  throwIfAborted(externalSignal);
  if (budgetMs <= 0) return { timedOut: true };

  const { signal, dispose } = createRequestTimeout(budgetMs, externalSignal);
  // La carrera permite salir incluso si el proveedor ignora la cancelación.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<RetryBudgetResult<T>>((resolve) => {
    onAbort = () => resolve({ timedOut: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const work = fn(signal).then((value) => ({ timedOut: false as const, value }));
    void work.catch(() => undefined);
    const result = await Promise.race([aborted, work]);
    throwIfAborted(externalSignal);
    return result;
  } catch (error) {
    throwIfAborted(externalSignal);
    if (signal.aborted) return { timedOut: true };
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    dispose();
  }
}
