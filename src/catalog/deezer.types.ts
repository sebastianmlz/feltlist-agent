export const DEEZER_DEFAULT_BASE_URL = 'https://api.deezer.com';
export const DEEZER_DEFAULT_SEARCH_LIMIT = 3;
export const DEEZER_MAX_SEARCH_LIMIT = 25;
export const DEEZER_QUOTA_ERROR_CODE = 4;
export const DEEZER_DEFAULT_COOLDOWN_MS = 5_000;
export const DEEZER_MIN_COOLDOWN_MS = 1_000;
export const DEEZER_MAX_COOLDOWN_MS = 60_000;

export const DEEZER_FETCH_TOKEN = Symbol('DEEZER_FETCH_TOKEN');
export const DEEZER_BASE_URL_TOKEN = Symbol('DEEZER_BASE_URL_TOKEN');
export const DEEZER_NOW_TOKEN = Symbol('DEEZER_NOW_TOKEN');
export const DEEZER_RATE_LIMIT_OPTIONS_TOKEN = Symbol('DEEZER_RATE_LIMIT_OPTIONS_TOKEN');

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface DeezerRateLimitOptions {
  /** Cooldown por defecto ante 429 o código de cuota 4 si falta o es inválido Retry-After (> 0; default: 5_000). */
  defaultCooldownMs?: number;
  /** Cota inferior del cooldown (> 0; default: 1_000). */
  minCooldownMs?: number;
  /** Cota superior del cooldown (>= minCooldownMs; default: 60_000). */
  maxCooldownMs?: number;
}

export interface DeezerSearchQuery {
  artist: string;
  title: string;
}

export interface DeezerSearchOptions {
  /** Cantidad de candidatos a pedir (entero acotado a 1..25; default: 3). */
  limit?: number;
  /** Override opcional del timeout en ms (default: AppConfigService.httpTimeoutMs). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DeezerTrack {
  deezerTrackId: string;
  isrc: string | null;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  rank: number;
  explicit: boolean;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string;
}

export const DEEZER_ERROR_REASONS = [
  'TIMEOUT',
  'RATE_LIMITED',
  'COOLDOWN_ACTIVE',
  'HTTP_ERROR',
  'API_ERROR',
  'NETWORK_ERROR',
  'INVALID_RESPONSE',
] as const;

export type DeezerClientErrorReason = (typeof DEEZER_ERROR_REASONS)[number];

export interface DeezerClientErrorOptions {
  statusCode?: number;
  deezerCode?: number;
  cause?: unknown;
}

export class DeezerClientError extends Error {
  readonly reason: DeezerClientErrorReason;
  readonly statusCode?: number;
  readonly deezerCode?: number;

  constructor(
    reason: DeezerClientErrorReason,
    message: string,
    options?: DeezerClientErrorOptions,
  ) {
    super(message, options);
    this.name = 'DeezerClientError';
    this.reason = reason;
    this.statusCode = options?.statusCode;
    this.deezerCode = options?.deezerCode;
  }
}
