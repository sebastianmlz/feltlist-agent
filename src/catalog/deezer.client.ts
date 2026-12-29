import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PIPELINE_METRICS_TOKEN, type PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import { formatStructuredLog } from '@/common/structured-log';
import { AppConfigService } from '@/config';
import { AsyncSemaphore, createRequestTimeout, throwIfAborted } from './concurrency';
import { parseDeezerSearchResponseWithStats } from './deezer.schema';
import {
  DEEZER_BASE_URL_TOKEN,
  DEEZER_DEFAULT_BASE_URL,
  DEEZER_DEFAULT_COOLDOWN_MS,
  DEEZER_DEFAULT_SEARCH_LIMIT,
  DEEZER_FETCH_TOKEN,
  DEEZER_MAX_COOLDOWN_MS,
  DEEZER_MAX_SEARCH_LIMIT,
  DEEZER_MIN_COOLDOWN_MS,
  DEEZER_NOW_TOKEN,
  DEEZER_RATE_LIMIT_OPTIONS_TOKEN,
  DeezerClientError,
  type DeezerRateLimitOptions,
  type DeezerSearchOptions,
  type DeezerSearchQuery,
  type DeezerTrack,
  type FetchLike,
} from './deezer.types';
import type { NowLike } from './itunes.types';
import { parseRetryAfterMs } from './retry-after';

function normalizeLimit(limit = DEEZER_DEFAULT_SEARCH_LIMIT): number {
  return Number.isFinite(limit)
    ? Math.min(DEEZER_MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEEZER_DEFAULT_SEARCH_LIMIT;
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

@Injectable()
export class DeezerClient {
  private readonly logger = new Logger(DeezerClient.name);
  private readonly semaphore: AsyncSemaphore;
  private readonly defaultCooldownMs: number;
  private readonly minCooldownMs: number;
  private readonly maxCooldownMs: number;
  private cooldownUntil = 0;

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(DEEZER_FETCH_TOKEN)
    private readonly fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
    @Optional()
    @Inject(DEEZER_BASE_URL_TOKEN)
    private readonly baseUrl: string = DEEZER_DEFAULT_BASE_URL,
    @Optional()
    @Inject(DEEZER_NOW_TOKEN)
    private readonly nowFn: NowLike = Date.now,
    @Optional()
    @Inject(DEEZER_RATE_LIMIT_OPTIONS_TOKEN)
    rateLimitOptions: DeezerRateLimitOptions = {},
    @Optional()
    @Inject(PIPELINE_METRICS_TOKEN)
    private readonly metrics?: PipelineMetricsRecorder,
  ) {
    this.semaphore = new AsyncSemaphore(this.config.catalogConcurrency);
    this.minCooldownMs = positiveOrDefault(rateLimitOptions.minCooldownMs, DEEZER_MIN_COOLDOWN_MS);
    this.maxCooldownMs = Math.max(
      this.minCooldownMs,
      positiveOrDefault(rateLimitOptions.maxCooldownMs, DEEZER_MAX_COOLDOWN_MS),
    );
    this.defaultCooldownMs = Math.min(
      this.maxCooldownMs,
      Math.max(
        this.minCooldownMs,
        positiveOrDefault(rateLimitOptions.defaultCooldownMs, DEEZER_DEFAULT_COOLDOWN_MS),
      ),
    );
  }

  isCooldownActive(): boolean {
    return this.nowFn() < this.cooldownUntil;
  }

  getCooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - this.nowFn());
  }

  async searchTracks(
    query: DeezerSearchQuery,
    options: DeezerSearchOptions = {},
  ): Promise<DeezerTrack[]> {
    throwIfAborted(options.signal);
    const q = [query.artist.trim(), query.title.trim()].filter(Boolean).join(' ');
    if (!q) return [];
    this.assertNotInCooldown();

    const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/search`);
    url.searchParams.set('q', q);
    url.searchParams.set('limit', String(normalizeLimit(options.limit)));

    const { timeoutMs } = options;
    const delay =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.config.httpTimeoutMs;
    return this.semaphore.run(async () => {
      this.assertNotInCooldown();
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

  private assertNotInCooldown(): void {
    if (this.isCooldownActive()) {
      throw new DeezerClientError(
        'COOLDOWN_ACTIVE',
        'Deezer search skipped during active rate-limit cooldown',
      );
    }
  }

  private activateCooldown(retryAfterHeader: string | null): void {
    const now = this.nowFn();
    const cooldownMs = parseRetryAfterMs(retryAfterHeader, {
      now,
      fallbackMs: this.defaultCooldownMs,
      minMs: this.minCooldownMs,
      maxMs: this.maxCooldownMs,
    });
    this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldownMs);
  }

  private recordDiscardedItems(count: number): void {
    const context = { stage: 'resolve_catalog', provider: 'deezer', count } as const;
    this.metrics?.recordDegradation({ ...context, reason: 'invalid_output' });
    this.logger.warn(
      formatStructuredLog({
        ...context,
        event: 'provider_degradation',
        code: 'INVALID_RESPONSE_ITEMS',
      }),
    );
  }

  private async fetchTracks(url: URL, signal: AbortSignal): Promise<DeezerTrack[]> {
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!response.ok) {
      if (response.status === 429) {
        this.activateCooldown(response.headers.get('Retry-After'));
        throw new DeezerClientError('RATE_LIMITED', `Deezer returned HTTP ${response.status}`, {
          statusCode: response.status,
        });
      }
      throw new DeezerClientError('HTTP_ERROR', `Deezer returned HTTP ${response.status}`, {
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
    try {
      const { tracks, discardedCount } = parseDeezerSearchResponseWithStats(payload);
      if (discardedCount > 0) this.recordDiscardedItems(discardedCount);
      return tracks;
    } catch (error) {
      if (error instanceof DeezerClientError && error.reason === 'RATE_LIMITED') {
        this.activateCooldown(response.headers.get('Retry-After'));
      }
      throw error;
    }
  }
}
