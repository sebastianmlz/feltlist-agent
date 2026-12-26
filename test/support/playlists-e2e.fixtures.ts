import { buildSearchTitle, type FetchLike } from '@/catalog';

export interface RawDeezerTrackFixture {
  id: number;
  isrc: string | null;
  title: string;
  artist: { name: string };
  album: {
    title: string;
    cover_xl: string | null;
    cover_big: string | null;
    cover_medium: string | null;
  };
  duration: number;
  rank: number;
  explicit_lyrics: boolean;
  preview: string | null;
  link: string;
}

export interface RawItunesTrackFixture {
  wrapperType: 'track';
  kind: 'song';
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName: string;
  trackTimeMillis: number;
  trackExplicitness: 'explicit' | 'notExplicit' | 'cleaned';
  previewUrl: string | null;
  artworkUrl100: string | null;
  trackViewUrl: string;
}

export interface MockTrackSeed {
  id: number;
  artist: string;
  title: string;
  album?: string;
  isrc?: string | null;
  durationSec?: number;
  rank?: number;
  explicit?: boolean;
  deezerPreview?: string | null;
  deezerCover?: string | null;
  itunesPreview?: string | null;
  itunesArtwork?: string | null;
  reason?: string;
}

const DEFAULT_DURATION_SEC = 210;
const DEFAULT_RANK = 500_000;
const ITUNES_ID_OFFSET = 10_000_000;

function toRequestUrl(input: string | URL): URL {
  return input instanceof URL ? input : new URL(input);
}

function normalizeLookupKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function addSeedToIndex(
  index: Map<string, MockTrackSeed[]>,
  key: string,
  seed: MockTrackSeed,
): void {
  const normalized = normalizeLookupKey(key);
  if (!normalized) return;

  const existing = index.get(normalized);
  if (existing) {
    if (!existing.includes(seed)) {
      existing.push(seed);
    }
    return;
  }
  index.set(normalized, [seed]);
}

export function createJsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });
}

export function createRawDeezerTrack(seed: MockTrackSeed): RawDeezerTrackFixture {
  const isrc =
    seed.isrc !== undefined ? seed.isrc : `USE2E26${String(seed.id).padStart(5, '0')}`;
  const coverXl =
    seed.deezerCover !== undefined
      ? seed.deezerCover
      : `https://e-cdns-images.dzcdn.net/images/cover/${seed.id}/1000x1000-000000-80-0-0.jpg`;
  const coverBig =
    seed.deezerCover !== undefined
      ? null
      : `https://e-cdns-images.dzcdn.net/images/cover/${seed.id}/500x500-000000-80-0-0.jpg`;
  const coverMedium =
    seed.deezerCover !== undefined
      ? null
      : `https://e-cdns-images.dzcdn.net/images/cover/${seed.id}/250x250-000000-80-0-0.jpg`;
  const preview =
    seed.deezerPreview !== undefined
      ? seed.deezerPreview
      : `https://cdnt-preview.dzcdn.net/api/1/1/e/2/e/0/track-${seed.id}.mp3`;

  return {
    id: seed.id,
    isrc,
    title: seed.title,
    artist: { name: seed.artist },
    album: {
      title: seed.album ?? `${seed.title} Album`,
      cover_xl: coverXl,
      cover_big: coverBig,
      cover_medium: coverMedium,
    },
    duration: seed.durationSec ?? DEFAULT_DURATION_SEC,
    rank: seed.rank ?? DEFAULT_RANK,
    explicit_lyrics: seed.explicit ?? false,
    preview,
    link: `https://www.deezer.com/track/${seed.id}`,
  };
}

export function createRawItunesTrack(seed: MockTrackSeed): RawItunesTrackFixture {
  const trackId = ITUNES_ID_OFFSET + seed.id;
  const previewUrl =
    seed.itunesPreview !== undefined
      ? seed.itunesPreview
      : `https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/e2/e0/01/mzaf_${seed.id}.plus.aac.p.m4a`;
  const artworkUrl100 =
    seed.itunesArtwork !== undefined
      ? seed.itunesArtwork
      : `https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e2/e0/01/track-${seed.id}/source/100x100bb.jpg`;

  return {
    wrapperType: 'track',
    kind: 'song',
    trackId,
    trackName: seed.title,
    artistName: seed.artist,
    collectionName: seed.album ?? `${seed.title} Album`,
    trackTimeMillis: (seed.durationSec ?? DEFAULT_DURATION_SEC) * 1000,
    trackExplicitness: seed.explicit ? 'explicit' : 'notExplicit',
    previewUrl,
    artworkUrl100,
    trackViewUrl: `https://music.apple.com/us/album/e2e/${seed.id}?i=${trackId}`,
  };
}

export function createCatalogHandlers(seeds: readonly MockTrackSeed[]): {
  deezerFetch: FetchLike;
  itunesFetch: FetchLike;
} {
  const seedIndex = new Map<string, MockTrackSeed[]>();

  for (const seed of seeds) {
    addSeedToIndex(seedIndex, `${seed.artist} ${seed.title}`, seed);
    addSeedToIndex(seedIndex, `${seed.artist} ${buildSearchTitle(seed.title)}`, seed);
  }

  const deezerFetch: FetchLike = (input) => {
    const query = toRequestUrl(input).searchParams.get('q') ?? '';
    const matches = seedIndex.get(normalizeLookupKey(query)) ?? [];
    return Promise.resolve(
      createJsonResponse({
        data: matches.map(createRawDeezerTrack),
        total: matches.length,
      }),
    );
  };

  const itunesFetch: FetchLike = (input) => {
    const term = toRequestUrl(input).searchParams.get('term') ?? '';
    const matches = seedIndex.get(normalizeLookupKey(term)) ?? [];
    return Promise.resolve(
      createJsonResponse({
        resultCount: matches.length,
        results: matches.map(createRawItunesTrack),
      }),
    );
  };

  return { deezerFetch, itunesFetch };
}

export function createTrackSeeds(
  count: number,
  options?: {
    startId?: number;
    prefix?: string;
    durationSec?: number | ((index: number) => number);
    explicitIndices?: readonly number[];
    missingDeezerPreviewIndices?: readonly number[];
    missingItunesPreviewIndices?: readonly number[];
  },
): MockTrackSeed[] {
  const startId = options?.startId ?? 1000;
  const prefix = options?.prefix ?? 'Track';
  const explicitSet = new Set(options?.explicitIndices ?? []);
  const missingDeezerPreviewSet = new Set(options?.missingDeezerPreviewIndices ?? []);
  const missingItunesPreviewSet = new Set(options?.missingItunesPreviewIndices ?? []);

  return Array.from({ length: count }, (_, index) => {
    const id = startId + index;
    const label = String(index + 1).padStart(2, '0');
    const durationSec =
      typeof options?.durationSec === 'function'
        ? options.durationSec(index)
        : (options?.durationSec ?? DEFAULT_DURATION_SEC);

    return {
      id,
      artist: `${prefix} Artist ${label}`,
      title: `${prefix} Song ${label}`,
      album: `${prefix} Album ${label}`,
      durationSec,
      rank: Math.max(100_000, 800_000 - index * 30_000),
      explicit: explicitSet.has(index),
      ...(missingDeezerPreviewSet.has(index) ? { deezerPreview: null } : {}),
      ...(missingItunesPreviewSet.has(index) ? { itunesPreview: null } : {}),
      reason: `Matches ${prefix.toLowerCase()} mood (#${index + 1})`,
    };
  });
}
