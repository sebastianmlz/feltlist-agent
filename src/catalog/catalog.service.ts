import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { DomainException } from '@/common/errors';
import { AppConfigService } from '@/config';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogResolutionResult,
  type CatalogResolveOptions,
  type CatalogTrackProposal,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from './catalog.types';
import { mapWithConcurrency, normalizeConcurrency } from './concurrency';
import { DeezerClient } from './deezer.client';
import { DeezerClientError, type DeezerTrack } from './deezer.types';
import { ItunesClient } from './itunes.client';
import { needsItunesFallback, type ItunesFallbackResult } from './itunes.types';
import { deduplicateTracks, filterRequestedVersion, selectBestTrackMatch } from './track-matcher';
import type { TrackMatchResult } from './track-matcher.types';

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
    const batchOptions = preferClean
      ? {
          ...options,
          matchOptions: { ...options.matchOptions, preferClean: true },
          itunesOptions: { ...options.itunesOptions, allowExplicit: false },
        }
      : options;
    const matches = await mapWithConcurrency(valid, concurrency, async ({ proposal, index }) => {
      const result = await this.searchDeezer(proposal, batchOptions);
      if ('proposal' in result) {
        failures[index] = result;
        return null;
      }
      return result;
    });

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
    const used = await mapWithConcurrency(
      tracks.filter((track) => needsItunesFallback(track) && !(preferClean && track.explicit)),
      concurrency,
      (track) => this.completeTrack(track, batchOptions),
    );
    return buildResult(proposals.length, unresolved, tracks, used.filter(Boolean).length);
  }

  private async searchDeezer(
    proposal: CatalogTrackProposal,
    options: CatalogResolveOptions,
  ): Promise<ResolvedCatalogTrack | UnresolvedCatalogProposal> {
    const { artist, title, reason } = proposal;
    const query = { artist, title };
    let candidates: DeezerTrack[];
    try {
      candidates = await this.deezerClient.searchTracks(query, options.deezerOptions);
    } catch (error) {
      if (!(error instanceof DeezerClientError)) throw error;
      this.logger.warn(
        `Deezer search failed for ${artist} - ${title} (${error.reason}): ${error.message}`,
      );
      return { proposal, reason: 'deezer_error' };
    }
    if (!candidates.length) return { proposal, reason: 'not_found' };
    let match: TrackMatchResult<DeezerTrack> | null = null;
    try {
      match = selectBestTrackMatch(
        query,
        filterRequestedVersion(query, candidates),
        options.matchOptions,
      );
    } catch (error) {
      this.logger.warn(`Track matching failed for ${artist} - ${title}: ${String(error)}`);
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

  private async completeTrack(
    track: ResolvedCatalogTrack,
    options: CatalogResolveOptions,
  ): Promise<boolean> {
    if (options.allowExplicit === false && track.explicit) return false;
    const { artist, title, previewUrl, coverUrl } = track;
    let fallback: ItunesFallbackResult | null;
    try {
      fallback = await this.itunesClient.findFallback(
        { artist, title, previewUrl, coverUrl },
        options.itunesOptions,
      );
    } catch (error) {
      this.logger.warn(`iTunes fallback failed for ${artist} - ${title}: ${String(error)}`);
      return false;
    }
    if (!fallback || (options.allowExplicit === false && fallback.explicit === true)) return false;
    track.previewUrl ??= normalizeUrl(fallback.previewUrl);
    track.coverUrl ??= normalizeUrl(fallback.coverUrl);
    if (!previewUrl && track.previewUrl) track.previewSource = 'itunes';
    return track.previewUrl !== previewUrl || track.coverUrl !== coverUrl;
  }
}
