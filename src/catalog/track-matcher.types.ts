export const DEFAULT_MIN_MATCH_SCORE = 0.75;
export const DEFAULT_MIN_ARTIST_SCORE = 0.75;
export const DEFAULT_MIN_TITLE_SCORE = 0.85;

export const JUNK_VARIANT_TAGS = ['karaoke', 'tribute', 'cover', 'lullaby', 'eight_bit'] as const;

export type JunkVariantTag = (typeof JUNK_VARIANT_TAGS)[number];

export const CONDITIONAL_VARIANT_TAGS = [
  'live',
  'acoustic',
  'remix',
  'instrumental',
  'sped_up',
  'slowed',
  'demo',
] as const;

export type ConditionalVariantTag = (typeof CONDITIONAL_VARIANT_TAGS)[number];
export type TrackVariantTag = JunkVariantTag | ConditionalVariantTag;

export interface ExtractedTrackVariants {
  junk: readonly JunkVariantTag[];
  conditional: readonly ConditionalVariantTag[];
}

export interface TrackProposal {
  artist: string;
  title: string;
}

export interface TrackMatchCandidate {
  artist: string;
  title: string;
  album?: string;
  durationSec?: number;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
  isrc?: string | null;
  /** Sin marca de contenido explícito si es null o se omite. */
  explicit?: boolean | null;
}

export interface TrackMatchOptions {
  /** Umbral mínimo de puntuación combinada [0..1] (default: 0.75). */
  minScore?: number;
  /** Piso mínimo de similitud de artista [0..1] (default: 0.75). */
  minArtistScore?: number;
  /** Piso mínimo de similitud de título [0..1] (default: 0.85). */
  minTitleScore?: number;
  /** Prioriza versiones limpias, luego sin marca y por último explícitas entre coincidencias válidas. */
  preferClean?: boolean;
}

export interface TrackDeduplicateOptions {
  /** Prioriza versiones limpias, luego sin marca y por último explícitas antes de comparar calidad. */
  preferClean?: boolean;
}

export interface TrackScoreBreakdown {
  artistScore: number;
  titleScore: number;
  penalty: number;
  score: number;
  matched: boolean;
  junkVariants: readonly JunkVariantTag[];
  unexpectedVariants: readonly ConditionalVariantTag[];
  missingRequestedVariants: readonly ConditionalVariantTag[];
}

export interface TrackMatchResult<T extends TrackMatchCandidate> {
  candidate: T;
  index: number;
  breakdown: TrackScoreBreakdown;
}

export interface DeduplicableTrack {
  isrc: string | null;
  artist: string;
  title: string;
  album?: string;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
  explicit?: boolean | null;
}
