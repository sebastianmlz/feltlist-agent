import type { DeezerSearchOptions } from './deezer.types';
import type { ItunesSearchOptions } from './itunes.types';
import type { TrackMatchOptions, TrackProposal } from './track-matcher.types';

export const CATALOG_DEFAULT_CONCURRENCY = 5;
export const CATALOG_MIN_CONCURRENCY = 1;
export const CATALOG_MAX_CONCURRENCY = 20;
export const CATALOG_MIN_ITUNES_BUDGET_MS = 1_000;
export const CATALOG_ITUNES_RESERVE_MS = 500;

export const PREVIEW_SOURCES = ['deezer', 'itunes', 'none'] as const;
export type PreviewSource = (typeof PREVIEW_SOURCES)[number];

export const COVER_SOURCES = ['deezer', 'itunes', 'none'] as const;
export type CoverSource = (typeof COVER_SOURCES)[number];

export const CATALOG_PROVIDERS = ['deezer', 'itunes'] as const;
export type CatalogProvider = (typeof CATALOG_PROVIDERS)[number];

export const UNRESOLVED_CATALOG_REASONS = [
  'invalid_proposal',
  'not_found',
  'no_match',
  'unknown_duration',
  'deezer_error',
] as const;
export type UnresolvedCatalogReason = (typeof UNRESOLVED_CATALOG_REASONS)[number];

export function hasKnownDuration(track: { durationSec: number }): boolean {
  return Number.isFinite(track.durationSec) && track.durationSec > 0;
}

export const DEEZER_ATTRIBUTION = {
  name: 'Deezer',
  url: 'https://www.deezer.com',
} as const;

export const ITUNES_ATTRIBUTION = {
  name: 'iTunes',
  notice: 'provided courtesy of iTunes',
  url: 'https://www.apple.com/itunes/',
} as const;

export interface CatalogDeezerAttribution {
  name: 'Deezer';
  url: 'https://www.deezer.com';
}

export interface CatalogItunesAttribution {
  name: 'iTunes';
  notice: 'provided courtesy of iTunes';
  url: 'https://www.apple.com/itunes/';
}

export interface CatalogAttribution {
  providers: readonly CatalogProvider[];
  deezer: CatalogDeezerAttribution;
  itunes?: CatalogItunesAttribution;
}

export interface CatalogTrackProposal extends TrackProposal {
  /** Razón opcional generada por el LLM para explicar la selección de la canción. */
  reason?: string;
}

export interface ResolvedCatalogTrack {
  isrc: string | null;
  deezerTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  explicit: boolean;
  popularityRank: number;
  coverUrl: string | null;
  coverSource?: CoverSource;
  previewUrl: string | null;
  previewSource: PreviewSource;
  externalUrl: string;
  reason?: string;
}

export interface UnresolvedCatalogProposal {
  proposal: CatalogTrackProposal;
  reason: UnresolvedCatalogReason;
}

export interface CatalogResolutionStats {
  proposedCount: number;
  resolvedCount: number;
  fallbackUsedCount: number;
  missingPreviewCount: number;
}

export interface CatalogResolveOptions {
  /** Límite de peticiones simultáneas en vuelo (entero acotado a 1..20; default: AppConfigService.catalogConcurrency). */
  concurrency?: number;
  /** Opciones opcionales reenviadas a DeezerClient.searchTracks. */
  deezerOptions?: DeezerSearchOptions;
  /** Opciones opcionales reenviadas a ItunesClient.findFallback. */
  itunesOptions?: ItunesSearchOptions;
  /** Umbrales opcionales pasados a selectBestTrackMatch sobre resultados de Deezer. */
  matchOptions?: TrackMatchOptions;
  /**
   * Si es false, prefiere versiones limpias de Deezer, prevalece sobre `matchOptions.preferClean`
   * e `itunesOptions.allowExplicit`, omite el fallback de iTunes para pistas explícitas y descarta
   * aportes explícitos de iTunes.
   */
  allowExplicit?: boolean;
  signal?: AbortSignal;
  /** Vencimiento global de la solicitud en milisegundos desde epoch. */
  deadlineAtMs?: number;
}

export interface CatalogResolutionResult {
  tracks: ResolvedCatalogTrack[];
  unresolved: UnresolvedCatalogProposal[];
  stats: CatalogResolutionStats;
  attribution: CatalogAttribution;
}
