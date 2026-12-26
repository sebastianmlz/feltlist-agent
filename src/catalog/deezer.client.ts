import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfigService } from '@/config';
import { AsyncSemaphore, createRequestTimeout, throwIfAborted } from './concurrency';
import { parseDeezerSearchResponse } from './deezer.schema';
import {
  DEEZER_BASE_URL_TOKEN,
  DEEZER_DEFAULT_BASE_URL,
  DEEZER_DEFAULT_SEARCH_LIMIT,
  DEEZER_FETCH_TOKEN,
  DEEZER_MAX_SEARCH_LIMIT,
  DeezerClientError,
  type DeezerSearchOptions,
  type DeezerSearchQuery,
  type DeezerTrack,
  type FetchLike,
} from './deezer.types';

function normalizeLimit(limit = DEEZER_DEFAULT_SEARCH_LIMIT): number {
  return Number.isFinite(limit)
    ? Math.min(DEEZER_MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEEZER_DEFAULT_SEARCH_LIMIT;
}

@Injectable()
export class DeezerClient {
  private readonly semaphore: AsyncSemaphore;

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(DEEZER_FETCH_TOKEN)
    private readonly fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
    @Optional()
    @Inject(DEEZER_BASE_URL_TOKEN)
    private readonly baseUrl: string = DEEZER_DEFAULT_BASE_URL,
  ) {
    this.semaphore = new AsyncSemaphore(this.config.catalogConcurrency);
  }

  async searchTracks(
    query: DeezerSearchQuery,
    options: DeezerSearchOptions = {},
  ): Promise<DeezerTrack[]> {
    throwIfAborted(options.signal);
    const q = [query.artist.trim(), query.title.trim()].filter(Boolean).join(' ');
    if (!q) return [];

    const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/search`);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(normalizeLimit(options.limit)));

    const { timeoutMs } = options;
    const delay =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.config.httpTimeoutMs;
    return this.semaphore.run(async () => {
      const { signal, dispose } = createRequestTimeout(delay, options.signal);
      try {
        return await this.fetchTracks(url, signal);
      } catch (cause) {
        throwIfAborted(options.signal);
        if (cause instanceof DeezerClientError) throw cause;
        if (signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
          throw new DeezerClientError('TIMEOUT', 'Deezer search timed out', { cause });
        }
        throw new DeezerClientError('NETWORK_ERROR', 'Deezer request failed', { cause });
      } finally {
        dispose();
      }
    }, options.signal);
  }

  private async fetchTracks(url: URL, signal: AbortSignal): Promise<DeezerTrack[]> {
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!response.ok) {
      const reason = response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
      throw new DeezerClientError(reason, `Deezer returned HTTP ${response.status}`, {
        statusCode: response.status,
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (cause) {
      if (signal.aborted) throw cause;
      throw new DeezerClientError('INVALID_RESPONSE', 'Invalid JSON from Deezer', {
        statusCode: response.status,
        cause,
      });
    }
    signal.throwIfAborted();
    return parseDeezerSearchResponse(payload);
  }
}
