import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import { formatStructuredLog } from '@/common/structured-log';
import { AppConfigService } from '@/config';
import {
  CATALOG_ITUNES_RESERVE_MS,
  CATALOG_MIN_ITUNES_BUDGET_MS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogResolutionResult,
  type CatalogResolveOptions,
  type CatalogTrackProposal,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from './catalog.types';
import {
  createRequestTimeout,
  mapWithConcurrency,
  normalizeConcurrency,
  throwIfAborted,
} from './concurrency';
import { DeezerClient } from './deezer.client';
import { DeezerClientError, type DeezerTrack } from './deezer.types';
import { ItunesClient } from './itunes.client';
import { needsItunesFallback, type ItunesFallbackResult } from './itunes.types';
import { deduplicateTracks, filterRequestedVersion, selectBestTrackMatch } from './track-matcher';
import type { TrackMatchResult } from './track-matcher.types';

function createEnrichmentBudget(deadlineAtMs: number, remainingMs: number, external?: AbortSignal) {
  const timeout = createRequestTimeout(remainingMs, external);
  const { signal } = timeout;
  // Todas las búsquedas comparten un listener aunque el proveedor ignore la señal.
  let onAbort: () => void;
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    deadlineAtMs,
    signal,
    aborted,
    dispose() {
      signal.removeEventListener('abort', onAbort);
      timeout.dispose();
    },
  };
}

function normalizeUrl(url: string | null | undefined): string | null {
  return url?.trim() || null;
}

function buildResult(
  proposedCount: number,
  unresolved: UnresolvedCatalogProposal[],
  tracks: ResolvedCatalogTrack[] = [],
  fallbackUsedCount = 0,
): CatalogResolutionResult {
  return {
    tracks,
    unresolved,
    stats: {
      proposedCount,
      resolvedCount: tracks.length,
      fallbackUsedCount,
      missingPreviewCount: tracks.filter((track) => !track.previewUrl).length,
    },
    attribution: {
      deezer: DEEZER_ATTRIBUTION,
      providers: fallbackUsedCount ? ['deezer', 'itunes'] : tracks.length ? ['deezer'] : [],
      ...(fallbackUsedCount ? { itunes: ITUNES_ATTRIBUTION } : {}),
    },
  };
}

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);

  constructor(
    @Inject(DeezerClient) private readonly deezerClient: DeezerClient,
    @Inject(ItunesClient) private readonly itunesClient: ItunesClient,
    @Inject(AppConfigService) private readonly config: AppConfigService,
  ) {}

  async resolveBatch(
    proposals: readonly CatalogTrackProposal[],
    options: CatalogResolveOptions = {},
  ): Promise<CatalogResolutionResult> {
    const { signal, deadlineAtMs } = options;
    throwIfAborted(signal);
    const valid: { proposal: CatalogTrackProposal; index: number }[] = [];
    const failures: UnresolvedCatalogProposal[] = [];
    proposals.forEach((proposal, index) => {
      const { artist, title } = proposal;
      if (
        typeof artist === 'string' &&
        typeof title === 'string' &&
        artist.trim() &&
        title.trim()
      ) {
        valid.push({ proposal, index });
      } else {
        failures[index] = { proposal, reason: 'invalid_proposal' };
      }
    });
    if (!valid.length) return buildResult(proposals.length, failures);

    const concurrency = normalizeConcurrency(options.concurrency, this.config.catalogConcurrency);
    const preferClean = options.allowExplicit === false;
    const batchOptions = { ...options };
    if (preferClean) {
      batchOptions.matchOptions = { ...options.matchOptions, preferClean: true };
      batchOptions.itunesOptions = { ...options.itunesOptions, allowExplicit: false };
    }
    if (signal) {
      batchOptions.deezerOptions = { ...options.deezerOptions, signal };
      batchOptions.itunesOptions = { ...batchOptions.itunesOptions, signal };
    }
    const matches = await mapWithConcurrency(
      valid,
      concurrency,
      async ({ proposal, index }) => {
        const result = await this.searchDeezer(proposal, batchOptions);
        if ('proposal' in result) {
          failures[index] = result;
          return null;
        }
        return result;
      },
      { signal },
    );
    throwIfAborted(signal);

    // Los índices originales conservan el orden incluso si las búsquedas terminan desordenadas.
    const unresolved = failures.filter(Boolean);
    const failedCount = unresolved.filter((item) => item.reason === 'deezer_error').length;
    if (failedCount === valid.length) {
      throw new DomainException(
        'CATALOG_UNAVAILABLE',
        'Music catalog provider (Deezer) is currently unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
        { attemptedCount: valid.length, failedCount },
      );
    }

    const matchedTracks = matches.filter((track) => track !== null);
    const tracks = preferClean
      ? deduplicateTracks(matchedTracks, { preferClean: true })
      : deduplicateTracks(matchedTracks);
    const missing = tracks.filter(
      (track) => needsItunesFallback(track) && !(preferClean && track.explicit),
    );
    let budget: ReturnType<typeof createEnrichmentBudget> | undefined;
    if (missing.length && deadlineAtMs !== undefined && Number.isFinite(deadlineAtMs)) {
      const enrichmentDeadlineAtMs = deadlineAtMs - CATALOG_ITUNES_RESERVE_MS;
      const remainingMs = enrichmentDeadlineAtMs - Date.now();
      if (!this.hasItunesBudget(remainingMs)) {
        return buildResult(proposals.length, unresolved, tracks);
      }
      budget = createEnrichmentBudget(enrichmentDeadlineAtMs, remainingMs, signal);
    }
    let fallbackUsedCount = 0;
    try {
      await mapWithConcurrency(
        missing,
        concurrency,
        async (track) => {
          if (await this.completeTrack(track, batchOptions, budget)) fallbackUsedCount++;
        },
        { signal: budget?.signal ?? signal },
      );
    } catch (error) {
      throwIfAborted(signal);
      if (!budget?.signal.aborted) throw error;
      this.logDegradation('itunes', 'BUDGET_EXHAUSTED');
    } finally {
      budget?.dispose();
    }
    throwIfAborted(signal);
    return buildResult(proposals.length, unresolved, tracks, fallbackUsedCount);
  }

  private async searchDeezer(
    proposal: CatalogTrackProposal,
    options: CatalogResolveOptions,
  ): Promise<ResolvedCatalogTrack | UnresolvedCatalogProposal> {
    const { artist, title, reason } = proposal;
    const query = { artist, title };
    let deezerOptions = options.deezerOptions;
    if (options.deadlineAtMs !== undefined) {
      const remainingMs = Math.max(1, options.deadlineAtMs - Date.now());
      deezerOptions = {
        ...deezerOptions,
        timeoutMs: Math.min(deezerOptions?.timeoutMs ?? this.config.httpTimeoutMs, remainingMs),
      };
    }
    let candidates: DeezerTrack[];
    const searchStartedAt = Date.now();
    try {
      candidates = await this.deezerClient.searchTracks(query, deezerOptions);
    } catch (error) {
      throwIfAborted(options.signal);
      if (!(error instanceof DeezerClientError)) throw error;
      this.logDegradation('deezer', error.reason, {
        ...(error.statusCode !== undefined ? { status: error.statusCode } : {}),
        durationMs: Date.now() - searchStartedAt,
      });
      return { proposal, reason: 'deezer_error' };
    }
    if (!candidates.length) return { proposal, reason: 'not_found' };
    let match: TrackMatchResult<DeezerTrack> | null = null;
    const matchStartedAt = Date.now();
    try {
      match = selectBestTrackMatch(
        query,
        filterRequestedVersion(query, candidates),
        options.matchOptions,
      );
    } catch {
      this.logDegradation('deezer', 'MATCH_ERROR', {
        durationMs: Date.now() - matchStartedAt,
      });
    }
    if (!match) return { proposal, reason: 'no_match' };

    const { rank, ...track } = match.candidate;
    const previewUrl = normalizeUrl(track.previewUrl);
    return {
      ...track,
      popularityRank: rank,
      previewUrl,
      previewSource: previewUrl ? 'deezer' : 'none',
      coverUrl: normalizeUrl(track.coverUrl),
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  private hasItunesBudget(remainingMs: number): boolean {
    if (remainingMs >= CATALOG_MIN_ITUNES_BUDGET_MS) return true;
    this.logDegradation('itunes', 'BUDGET_EXHAUSTED');
    return false;
  }

  private logDegradation(
    provider: 'deezer' | 'itunes',
    code: string,
    extra?: { status?: number; durationMs?: number },
  ): void {
    this.logger.warn(
      formatStructuredLog({
        event: 'provider_degradation',
        stage: 'resolve_catalog',
        provider,
        code,
        ...extra,
      }),
    );
  }

  private async completeTrack(
    track: ResolvedCatalogTrack,
    options: CatalogResolveOptions,
    budget?: ReturnType<typeof createEnrichmentBudget>,
  ): Promise<boolean> {
    if (options.allowExplicit === false && track.explicit) return false;
    let itunesOptions = options.itunesOptions;
    if (budget) {
      if (budget.signal.aborted) return false;
      const remainingMs = budget.deadlineAtMs - Date.now();
      if (!this.hasItunesBudget(remainingMs)) return false;
      itunesOptions = {
        ...itunesOptions,
        timeoutMs: Math.min(itunesOptions?.timeoutMs ?? this.config.httpTimeoutMs, remainingMs),
        signal: budget.signal,
      };
    }
    const { artist, title, previewUrl, coverUrl } = track;
    let fallback: ItunesFallbackResult | null;
    const fallbackStartedAt = Date.now();
    try {
      const search = this.itunesClient.findFallback(
        { artist, title, previewUrl, coverUrl },
        itunesOptions,
      );
      fallback = budget ? await Promise.race([search, budget.aborted]) : await search;
      if (budget?.signal.aborted) return false;
    } catch {
      throwIfAborted(options.signal);
      if (budget?.signal.aborted) return false;
      this.logDegradation('itunes', 'FALLBACK_ERROR', {
        durationMs: Date.now() - fallbackStartedAt,
      });
      return false;
    }
    if (!fallback || (options.allowExplicit === false && fallback.explicit === true)) return false;
    if (options.allowExplicit !== false || fallback.explicit === false) {
      track.previewUrl ??= normalizeUrl(fallback.previewUrl);
    }
    track.coverUrl ??= normalizeUrl(fallback.coverUrl);
    if (!previewUrl && track.previewUrl) track.previewSource = 'itunes';
    return track.previewUrl !== previewUrl || track.coverUrl !== coverUrl;
  }
}
