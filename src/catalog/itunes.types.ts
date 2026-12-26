import type { TrackMatchOptions } from './track-matcher.types';

export const ITUNES_DEFAULT_BASE_URL = 'https://itunes.apple.com';
export const ITUNES_DEFAULT_SEARCH_LIMIT = 3;
export const ITUNES_MAX_SEARCH_LIMIT = 25;
export const ITUNES_TARGET_ARTWORK_SIZE = '600x600bb.jpg';

export const ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW = 20;
export const ITUNES_DEFAULT_WINDOW_MS = 60_000;
export const ITUNES_DEFAULT_COOLDOWN_MS = 60_000;
export const ITUNES_MIN_COOLDOWN_MS = 1_000;
export const ITUNES_MAX_COOLDOWN_MS = 300_000;

export const ITUNES_FETCH_TOKEN = Symbol('ITUNES_FETCH_TOKEN');
export const ITUNES_BASE_URL_TOKEN = Symbol('ITUNES_BASE_URL_TOKEN');
export const ITUNES_NOW_TOKEN = Symbol('ITUNES_NOW_TOKEN');
export const ITUNES_RATE_LIMIT_OPTIONS_TOKEN = Symbol('ITUNES_RATE_LIMIT_OPTIONS_TOKEN');

export type NowLike = () => number;

export interface ItunesRateLimitOptions {
  /** Máximo de peticiones permitidas por ventana deslizante (entero >= 1; default: 20). */
  maxRequestsPerWindow?: number;
  /** Duración de la ventana deslizante en ms (> 0; default: 60_000). */
  windowMs?: number;
  /** Cooldown por defecto tras HTTP 429 si falta o es inválido Retry-After (> 0; default: 60_000). */
  defaultCooldownMs?: number;
}

export interface ItunesFallbackQuery {
  artist: string;
  title: string;
  /** Preview de Deezer ya resuelto; si previewUrl y coverUrl están presentes no se consulta iTunes. */
  previewUrl?: string | null;
  /** Portada de Deezer ya resuelta; si previewUrl y coverUrl están presentes no se consulta iTunes. */
  coverUrl?: string | null;
}

export interface ItunesSearchOptions {
  /** Cantidad de candidatos a pedir (entero acotado a 1..25; default: 3). */
  limit?: number;
  /** Override opcional del timeout en ms (default: AppConfigService.httpTimeoutMs). */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Override opcional de umbrales pasados a selectBestTrackMatch. */
  matchOptions?: TrackMatchOptions;
  /** Si es `false`, excluye candidatos explícitos y prioriza los confirmados limpios. */
  allowExplicit?: boolean;
}

export interface ItunesTrack {
  itunesTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec?: number;
  explicit: boolean | null;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string | null;
}

export interface ItunesFallbackResult {
  itunesTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec?: number;
  explicit: boolean | null;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string | null;
}

export function needsItunesFallback(
  target: Pick<ItunesFallbackQuery, 'previewUrl' | 'coverUrl'>,
): boolean {
  return !target.previewUrl?.trim() || !target.coverUrl?.trim();
}
