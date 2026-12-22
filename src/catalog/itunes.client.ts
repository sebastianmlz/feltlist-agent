import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AppConfigService } from '@/config';
import type { FetchLike } from './deezer.types';
import { parseItunesSearchResponse } from './itunes.schema';
import {
  ITUNES_BASE_URL_TOKEN,
  ITUNES_DEFAULT_BASE_URL,
  ITUNES_DEFAULT_SEARCH_LIMIT,
  ITUNES_FETCH_TOKEN,
  ITUNES_MAX_SEARCH_LIMIT,
  type ItunesFallbackQuery,
  type ItunesFallbackResult,
  type ItunesSearchOptions,
  type ItunesTrack,
  needsItunesFallback,
} from './itunes.types';
import { selectBestTrackMatch } from './track-matcher';

function normalizeLimit(limit = ITUNES_DEFAULT_SEARCH_LIMIT): number {
  return Number.isFinite(limit)
    ? Math.min(ITUNES_MAX_SEARCH_LIMIT, Math.max(1, Math.trunc(limit)))
    : ITUNES_DEFAULT_SEARCH_LIMIT;
}

@Injectable()
export class ItunesClient {
  private readonly logger = new Logger(ItunesClient.name);

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional()
    @Inject(ITUNES_FETCH_TOKEN)
    private readonly fetchFn: FetchLike = (input, init) => globalThis.fetch(input, init),
    @Optional()
    @Inject(ITUNES_BASE_URL_TOKEN)
    private readonly baseUrl: string = ITUNES_DEFAULT_BASE_URL,
  ) {}

  async findFallback(
    query: ItunesFallbackQuery,
    options: ItunesSearchOptions = {},
  ): Promise<ItunesFallbackResult | null> {
    if (!needsItunesFallback(query)) return null;
    const artist = query.artist?.trim();
    const title = query.title?.trim();
    if (!artist || !title) return null;

    const tracks = await this.search(`${artist} ${title}`, options);
    if (!tracks) return null;

    const needsPreview = !query.previewUrl?.trim();
    const needsCover = !query.coverUrl?.trim();
    const candidates = tracks.filter(
      (track) =>
        (needsPreview && track.previewUrl !== null) || (needsCover && track.coverUrl !== null),
    );
    if (!candidates.length) return null;

    const match = selectBestTrackMatch({ artist, title }, candidates, options.matchOptions);
    if (!match) return null;

    const track = match.candidate;
    return {
      itunesTrackId: track.itunesTrackId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      previewUrl: track.previewUrl,
      coverUrl: track.coverUrl,
      externalUrl: track.externalUrl,
    };
  }

  private async search(term: string, options: ItunesSearchOptions): Promise<ItunesTrack[] | null> {
    const { timeoutMs = this.config.httpTimeoutMs } = options;
    const delay =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.config.httpTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), delay);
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
        signal: controller.signal,
      });
      if (!response.ok) {
        this.logger.warn(`iTunes returned HTTP ${response.status}`);
        return null;
      }

      const tracks = parseItunesSearchResponse(await response.json());
      if (tracks === null) this.logger.warn('Invalid iTunes search response');
      return tracks;
    } catch {
      this.logger.warn(
        controller.signal.aborted ? 'iTunes search timed out' : 'iTunes search failed',
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
