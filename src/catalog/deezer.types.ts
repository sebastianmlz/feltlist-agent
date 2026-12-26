export const DEEZER_DEFAULT_BASE_URL = 'https://api.deezer.com';
export const DEEZER_DEFAULT_SEARCH_LIMIT = 3;
export const DEEZER_MAX_SEARCH_LIMIT = 25;
export const DEEZER_QUOTA_ERROR_CODE = 4;

export const DEEZER_FETCH_TOKEN = Symbol('DEEZER_FETCH_TOKEN');
export const DEEZER_BASE_URL_TOKEN = Symbol('DEEZER_BASE_URL_TOKEN');

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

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
