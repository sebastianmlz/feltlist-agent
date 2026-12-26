import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  PIPELINE_METRICS_TOKEN,
  recordProviderResult,
  type PipelineMetricsRecorder,
  type DegradationReason,
} from '@/common/pipeline-metrics';
import { formatStructuredLog } from '@/common/structured-log';
import { AppConfigService } from '@/config';
import { createRequestTimeout } from './concurrency';
import type { FetchLike } from './deezer.types';
import { parseItunesSearchResponse } from './itunes.schema';
import {
  ITUNES_BASE_URL_TOKEN,
  ITUNES_DEFAULT_BASE_URL,
  ITUNES_DEFAULT_COOLDOWN_MS,
  ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW,
  ITUNES_DEFAULT_SEARCH_LIMIT,
  ITUNES_DEFAULT_WINDOW_MS,
  ITUNES_FETCH_TOKEN,
  ITUNES_MAX_COOLDOWN_MS,
  ITUNES_MAX_SEARCH_LIMIT,
  ITUNES_MIN_COOLDOWN_MS,
  ITUNES_NOW_TOKEN,
  ITUNES_RATE_LIMIT_OPTIONS_TOKEN,
  type ItunesFallbackQuery,
  type ItunesFallbackResult,
  type ItunesRateLimitOptions,
  type ItunesSearchOptions,
  type ItunesTrack,
  needsItunesFallback,
  type NowLike,
} from './itunes.types';
import { filterRequestedVersion, selectBestTrackMatch } from './track-matcher';
import { buildSearchTitle } from './track-normalizer';

const dimensions = { stage: 'resolve_catalog', provider: 'itunes' } as const;
const errorReasons = {
  RATE_LIMITED: 'rate_limited',
  HTTP_ERROR: 'http_error',
  INVALID_RESPONSE: 'invalid_output',
  TIMEOUT: 'timeout',
  NETWORK_ERROR: 'network_error',
} as const satisfies Record<string, DegradationReason>;

function normalizeLimit(limit = ITUNES_DEFAULT_SEARCH_LIMIT): number {
  return Number.isFinite(limit)
    ? Math.min(ITUNES_MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(limit)))
    : ITUNES_DEFAULT_SEARCH_LIMIT;
}

function positiveOrDefault(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function retryAfterMs(rawHeader: string | null, now: number, fallback: number): number {
  const header = rawHeader?.trim();
  if (!header) return fallback;
  let delay: number;
  if (/^\d+$/.test(header)) {
    delay = Number(header) * 1_000;
  } else {
    // Date.parse también acepta números con signo y fechas parciales ajenas a HTTP.
    if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun).*\d{2}:\d{2}:\d{2}/i.test(header)) return fallback;
    delay = Date.parse(header) - now;
    if (!Number.isFinite(delay) || delay <= 0) return fallback;
  }
  return Math.min(ITUNES_MAX_COOLDOWN_MS, Math.max(ITUNES_MIN_COOLDOWN_MS, delay));
}

@Injectable()
export class ItunesClient {
  private readonly logger = new Logger(ItunesClient.name);
  private readonly maxRequestsPerWindow: number;
  private readonly windowMs: number;
  private readonly defaultCooldownMs: number;
  private timestamps: number[] = [];
  private cooldownUntil = 0;

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(ITUNES_FETCH_TOKEN)
    private readonly fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
    @Optional()
    @Inject(ITUNES_BASE_URL_TOKEN)
    private readonly baseUrl: string = ITUNES_DEFAULT_BASE_URL,
    @Optional()
    @Inject(ITUNES_NOW_TOKEN)
    private readonly nowFn: NowLike = Date.now,
    @Optional()
    @Inject(ITUNES_RATE_LIMIT_OPTIONS_TOKEN)
    rateLimitOptions: ItunesRateLimitOptions = {},
    @Optional() @Inject(PIPELINE_METRICS_TOKEN) private readonly metrics?: PipelineMetricsRecorder,
  ) {
    const { maxRequestsPerWindow, windowMs, defaultCooldownMs } = rateLimitOptions;
    this.maxRequestsPerWindow =
      maxRequestsPerWindow !== undefined &&
      Number.isInteger(maxRequestsPerWindow) &&
      maxRequestsPerWindow > 0
        ? maxRequestsPerWindow
        : ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW;
    this.windowMs = positiveOrDefault(windowMs, ITUNES_DEFAULT_WINDOW_MS);
    this.defaultCooldownMs = positiveOrDefault(defaultCooldownMs, ITUNES_DEFAULT_COOLDOWN_MS);
  }

  async findFallback(
    query: ItunesFallbackQuery,
    options: ItunesSearchOptions = {},
  ): Promise<ItunesFallbackResult | null> {
    if (options.signal?.aborted || !needsItunesFallback(query)) return null;
    const artist = query.artist?.trim();
    const title = query.title?.trim();
    if (!artist || !title) return null;
    if (!this.reserveRequest()) return null;

    const startedAt = this.nowFn();
    const tracks = await this.search(`${artist} ${buildSearchTitle(title)}`, options, startedAt);
    if (!tracks) return null;
    const durationMs = this.nowFn() - startedAt;
    const fallback = this.selectFallback(query, { artist, title }, tracks, options);
    recordProviderResult(this.metrics, {
      ...dimensions,
      durationMs,
      outcome: fallback ? 'success' : 'degraded',
      reason: fallback ? undefined : tracks.length ? 'no_match' : 'not_found',
    });
    return fallback;
  }

  private selectFallback(
    query: ItunesFallbackQuery,
    proposal: { artist: string; title: string },
    tracks: ItunesTrack[],
    options: ItunesSearchOptions,
  ): ItunesFallbackResult | null {
    let candidates = filterRequestedVersion(proposal, tracks);
    let { matchOptions } = options;
    if (options.allowExplicit === false) {
      candidates = candidates.filter((track) => track.explicit !== true);
      matchOptions = { ...matchOptions, preferClean: true };
    }

    const canUsePreview = (track: ItunesTrack) =>
      options.allowExplicit !== false || track.explicit === false;
    const bestWith = (eligible: (track: ItunesTrack) => boolean) =>
      selectBestTrackMatch(proposal, candidates.filter(eligible), matchOptions)?.candidate ?? null;

    // El preview pesa más que la portada, aunque otro candidato puntúe mejor sin él.
    if (!query.previewUrl?.trim()) {
      const bestPreview = bestWith((track) => track.previewUrl !== null && canUsePreview(track));
      if (bestPreview) return bestPreview;
    }
    if (query.coverUrl?.trim()) return null;
    const bestCover = bestWith((track) => track.coverUrl !== null);
    if (!bestCover || canUsePreview(bestCover)) return bestCover;
    return { ...bestCover, previewUrl: null };
  }

  private reserveRequest(): boolean {
    const now = this.nowFn();
    if (now < this.cooldownUntil) {
      this.metrics?.recordDegradation({ ...dimensions, reason: 'cooldown_active' });
      this.logDegradation('COOLDOWN_ACTIVE');
      return false;
    }

    this.timestamps = this.timestamps.filter((timestamp) => timestamp > now - this.windowMs);
    if (this.timestamps.length >= this.maxRequestsPerWindow) {
      this.metrics?.recordDegradation({ ...dimensions, reason: 'rate_limited' });
      this.logDegradation('RATE_LIMITED');
      return false;
    }

    // Reservar antes del primer await evita exceder el cupo con consultas concurrentes.
    this.timestamps.push(now);
    return true;
  }

  private logDegradation(code: string, extra?: { status?: number; durationMs?: number }): void {
    this.logger.warn(
      formatStructuredLog({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider: 'itunes',
        code,
        ...extra,
      }),
    );
  }

  private recordError(code: keyof typeof errorReasons, startedAt: number, status?: number): null {
    const durationMs = this.nowFn() - startedAt;
    this.logDegradation(code, { status, durationMs });
    recordProviderResult(this.metrics, {
      ...dimensions,
      durationMs,
      outcome: 'error',
      reason: errorReasons[code],
    });
    return null;
  }

  private async search(
    term: string,
    options: ItunesSearchOptions,
    startedAt: number,
  ): Promise<ItunesTrack[] | null> {
    const delay = positiveOrDefault(options.timeoutMs, this.config.httpTimeoutMs);
    const { signal, dispose } = createRequestTimeout(delay, options.signal);
    try {
      const url = new URL(`${this.baseUrl.replace(/\/+$/, '')}/search`);
      url.search = new URLSearchParams({
        term,
        media: 'music',
        entity: 'song',
        limit: String(normalizeLimit(options.limit)),
      }).toString();
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      });
      if (!response.ok) {
        if (response.status === 429) {
          const now = this.nowFn();
          const cooldown = retryAfterMs(
            response.headers.get('Retry-After'),
            now,
            this.defaultCooldownMs,
          );
          this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldown);
        }
        return this.recordError(
          response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
          startedAt,
          response.status,
        );
      }

      const payload: unknown = await response.json();
      signal.throwIfAborted();
      const tracks = parseItunesSearchResponse(payload);
      return tracks ?? this.recordError('INVALID_RESPONSE', startedAt);
    } catch {
      return this.recordError(signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR', startedAt);
    } finally {
      dispose();
    }
  }
}
