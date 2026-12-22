import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppConfigService } from '@/config';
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
  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(DEEZER_FETCH_TOKEN)
    private readonly fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
    @Optional()
    @Inject(DEEZER_BASE_URL_TOKEN)
    private readonly baseUrl: string = DEEZER_DEFAULT_BASE_URL,
  ) {}

  async searchTracks(
    query: DeezerSearchQuery,
    options: DeezerSearchOptions = {},
  ): Promise<DeezerTrack[]> {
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), delay);
    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        const reason = response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
        throw new DeezerClientError(reason, `Deezer returned HTTP ${response.status}`, {
          statusCode: response.status,
        });
      }

      const payload: unknown = await response.json().catch((cause: unknown) => {
        if (controller.signal.aborted) throw cause;
        throw new DeezerClientError('INVALID_RESPONSE', 'Invalid JSON from Deezer', {
          statusCode: response.status,
          cause,
        });
      });
      return parseDeezerSearchResponse(payload);
    } catch (cause) {
      if (cause instanceof DeezerClientError) throw cause;
      if (controller.signal.aborted || (cause instanceof Error && cause.name === 'AbortError')) {
        throw new DeezerClientError('TIMEOUT', 'Deezer search timed out', { cause });
      }
      throw new DeezerClientError('NETWORK_ERROR', 'Deezer request failed', { cause });
    } finally {
      clearTimeout(timer);
    }
  }
}
