import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  FULFILLMENT_REASONS,
  PLAYLIST_FULFILLMENT_STATUSES,
  POPULARITY_BALANCES,
  RETRY_OUTCOMES,
  type AssembledPlaylist,
  type FulfillmentReason,
  type ParsedConstraints,
  type PlaylistFulfillment,
  type PlaylistFulfillmentStatus,
  type PlaylistResponseMetrics,
  type PopularityBalance,
  type RetryOutcome,
} from '@/agent';
import {
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ISRC_PATTERN,
  ITUNES_ATTRIBUTION,
  PREVIEW_SOURCES,
  type CatalogAttribution,
  type CatalogDeezerAttribution,
  type CatalogItunesAttribution,
  type CatalogProvider,
  type PreviewSource,
  type ResolvedCatalogTrack,
} from '@/catalog';

export class PlaylistTrackDto implements ResolvedCatalogTrack {
  @ApiProperty({
    type: String,
    nullable: true,
    pattern: ISRC_PATTERN.source,
    example: 'USUG11000432',
    description:
      'Normalized ISO 3901 ISRC identifier (12 characters without separators), or null when unavailable or invalid.',
  })
  isrc!: string | null;

  @ApiProperty()
  deezerTrackId!: string;

  @ApiProperty()
  title!: string;

  @ApiProperty()
  artist!: string;

  @ApiProperty()
  album!: string;

  @ApiProperty({ type: Number })
  durationSec!: number;

  @ApiProperty()
  explicit!: boolean;

  @ApiProperty({ type: Number })
  popularityRank!: number;

  @ApiProperty({ type: String, nullable: true, format: 'uri' })
  coverUrl!: string | null;

  @ApiProperty({ type: String, nullable: true, format: 'uri' })
  previewUrl!: string | null;

  @ApiProperty({ enum: PREVIEW_SOURCES })
  previewSource!: PreviewSource;

  @ApiProperty({ format: 'uri' })
  externalUrl!: string;

  @ApiPropertyOptional()
  reason?: string;
}

export class PlaylistConstraintsAppliedDto implements ParsedConstraints {
  @ApiPropertyOptional({ type: Number })
  targetDurationSec?: number;

  @ApiPropertyOptional({ type: Number })
  targetTrackCount?: number;

  @ApiProperty()
  allowExplicit!: boolean;

  @ApiProperty({ enum: POPULARITY_BALANCES })
  popularityBalance!: PopularityBalance;

  @ApiProperty({ type: [String] })
  moodTags!: string[];

  @ApiPropertyOptional({ type: [String] })
  seedArtists?: string[];

  @ApiPropertyOptional({ type: [String] })
  excludedArtists?: string[];
}

export class DeezerAttributionDto implements CatalogDeezerAttribution {
  @ApiProperty({ enum: [DEEZER_ATTRIBUTION.name], example: DEEZER_ATTRIBUTION.name })
  name!: 'Deezer';

  @ApiProperty({ example: DEEZER_ATTRIBUTION.url })
  url!: 'https://www.deezer.com';
}

export class ItunesAttributionDto implements CatalogItunesAttribution {
  @ApiProperty({ enum: [ITUNES_ATTRIBUTION.name], example: ITUNES_ATTRIBUTION.name })
  name!: 'iTunes';

  @ApiProperty({ example: ITUNES_ATTRIBUTION.notice })
  notice!: 'provided courtesy of iTunes';

  @ApiProperty({ example: ITUNES_ATTRIBUTION.url })
  url!: 'https://www.apple.com/itunes/';
}

export class PlaylistAttributionDto implements CatalogAttribution {
  @ApiProperty({ enum: CATALOG_PROVIDERS, isArray: true, example: ['deezer'] })
  providers!: readonly CatalogProvider[];

  @ApiProperty({ type: () => DeezerAttributionDto })
  deezer!: DeezerAttributionDto;

  @ApiPropertyOptional({ type: () => ItunesAttributionDto })
  itunes?: ItunesAttributionDto;
}

export class PlaylistMetricsDto implements PlaylistResponseMetrics {
  @ApiProperty({ type: Number, example: 1 })
  llmCalls!: number;

  @ApiProperty({
    type: Number,
    example: 0,
    description:
      'Number of LLM retry attempts actually executed by fill_gaps (0 or 1). Skipped retries due to insufficient time budget do not increment this counter.',
  })
  retryCount!: number;

  @ApiProperty({
    enum: RETRY_OUTCOMES,
    example: 'not_needed',
    description:
      'Observable outcome of the retry step: not_needed when pass 1 met constraints, skipped_budget when fill_gaps was skipped due to insufficient remaining time, failed when a retry attempt failed or timed out while keeping pass 1 tracks, or succeeded when fill_gaps returned valid proposals.',
  })
  retryOutcome!: RetryOutcome;

  @ApiProperty({ type: Number, example: 16 })
  resolvedCount!: number;

  @ApiProperty({ type: Number, example: 1 })
  fallbackUsedCount!: number;

  @ApiProperty({ type: Number, example: 2340 })
  latencyMs!: number;
}

export class PlaylistFulfillmentDto implements PlaylistFulfillment {
  @ApiProperty({ enum: PLAYLIST_FULFILLMENT_STATUSES, example: 'complete' })
  status!: PlaylistFulfillmentStatus;

  @ApiProperty({ type: String, nullable: true, enum: FULFILLMENT_REASONS, example: null })
  reason!: FulfillmentReason | null;

  @ApiProperty({ type: Number, example: 0 })
  missingTracks!: number;

  @ApiProperty({ type: Number, example: 0 })
  missingDurationSec!: number;

  @ApiProperty({ type: Number, nullable: true, example: null })
  durationDeltaSec!: number | null;

  @ApiProperty({ type: Boolean, nullable: true, example: null })
  durationWithinTolerance!: boolean | null;
}

export class GeneratePlaylistResponseDto implements AssembledPlaylist {
  @ApiProperty()
  title!: string;

  @ApiProperty()
  moodSummary!: string;

  @ApiProperty({ type: [String], maxItems: 4 })
  coverCollageUrls!: string[];

  @ApiProperty()
  totalDurationSec!: number;

  @ApiProperty()
  trackCount!: number;

  @ApiProperty({ type: () => PlaylistFulfillmentDto })
  fulfillment!: PlaylistFulfillmentDto;

  @ApiProperty({ type: () => PlaylistConstraintsAppliedDto })
  constraintsApplied!: PlaylistConstraintsAppliedDto;

  @ApiProperty({ type: () => PlaylistAttributionDto })
  attribution!: PlaylistAttributionDto;

  @ApiProperty({ type: () => PlaylistMetricsDto })
  metrics!: PlaylistMetricsDto;

  @ApiProperty({ type: () => [PlaylistTrackDto] })
  tracks!: PlaylistTrackDto[];
}
