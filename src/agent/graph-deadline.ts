import { HttpStatus } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import type { PlaylistGraphRunOptions } from './playlist.graph';
import type { PlaylistGraphStateType } from './state';

export const DEFAULT_REQUEST_TIMEOUT_MS = 25_000;

export interface GraphDeadlineExecutor {
  run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>;
}

interface GraphDeadlineOptions {
  timeoutMs: number | null;
  signal?: AbortSignal;
  now?: () => number;
  runOptions?: Omit<PlaylistGraphRunOptions, 'signal' | 'deadlineAtMs'>;
}

function clientDisconnected(): DOMException {
  return new DOMException('Client disconnected', 'AbortError');
}

export function validateRequestTimeout(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new RangeError('timeoutMs must be an integer between 1 and 2147483647');
  }
}

export async function runPlaylistGraphWithDeadline(
  executor: GraphDeadlineExecutor,
  prompt: string,
  { timeoutMs, signal, now = Date.now, runOptions }: GraphDeadlineOptions,
): Promise<PlaylistGraphStateType> {
  if (signal?.aborted) throw clientDisconnected();
  if (timeoutMs === null) {
    const options = signal ? { ...runOptions, signal } : runOptions;
    return options && Object.keys(options).length > 0
      ? executor.run(prompt, options)
      : executor.run(prompt);
  }
  validateRequestTimeout(timeoutMs);

  const controller = new AbortController();
  const deadlineAtMs = now() + timeoutMs;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort!: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    onExternalAbort = () => {
      reject(clientDisconnected());
      controller.abort();
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      // Rechazar primero para que el error de cancelación del grafo no gane la carrera.
      reject(
        new DomainException(
          'REQUEST_TIMEOUT',
          'Playlist generation timed out',
          HttpStatus.GATEWAY_TIMEOUT,
        ),
      );
      controller.abort();
    }, timeoutMs);
  });
  try {
    const run = executor.run(prompt, { ...runOptions, signal: controller.signal, deadlineAtMs });
    void run.catch(() => undefined);
    return await Promise.race([run, cancellation]);
  } catch (error) {
    if (signal?.aborted && !timedOut) throw clientDisconnected();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
