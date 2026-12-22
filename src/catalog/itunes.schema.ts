import { z } from 'zod';
import { ITUNES_TARGET_ARTWORK_SIZE, type ItunesTrack } from './itunes.types';

const itunesSearchEnvelopeSchema = z.object({
  results: z.array(z.unknown()),
  resultCount: z.number().optional(),
});

const requiredText = z.string().trim().min(1);
const optionalText = z.string().trim().nullish().catch(null);
const itunesRawTrackSchema = z.object({
  wrapperType: z.literal('track').optional(),
  kind: z.literal('song').optional(),
  trackId: z.union([z.number().int().positive(), z.string().regex(/^0*[1-9]\d*$/)]),
  trackName: requiredText,
  artistName: requiredText,
  collectionName: optionalText,
  trackTimeMillis: z.number().finite().positive().nullish().catch(null),
  trackExplicitness: z.enum(['explicit', 'notExplicit', 'cleaned']).nullish().catch(null),
  previewUrl: optionalText,
  artworkUrl100: optionalText,
  artworkUrl60: optionalText,
  artworkUrl30: optionalText,
  trackViewUrl: optionalText,
});

function normalizeHttpUrl(rawUrl: string | null | undefined): string | null {
  const url = rawUrl?.trim();
  return url && /^https?:\/\//i.test(url) && URL.canParse(url) ? url : null;
}

const artworkSuffix = /\/\d+x\d+(?:bb|sr|cc|bf|ac)?(?:-\d+)?\.(?:jpg|jpeg|png|webp)$/i;

export function upgradeItunesArtworkUrl(rawUrl: string | null | undefined): string | null {
  const url = normalizeHttpUrl(rawUrl);
  if (!url) return null;

  const parsed = new URL(url);
  if (!artworkSuffix.test(parsed.pathname)) return url;
  parsed.pathname = parsed.pathname.replace(artworkSuffix, '/' + ITUNES_TARGET_ARTWORK_SIZE);
  return parsed.href;
}

export function parseItunesSearchResponse(payload: unknown): ItunesTrack[] | null {
  const envelope = itunesSearchEnvelopeSchema.safeParse(payload);
  if (!envelope.success) return null;

  const tracks: ItunesTrack[] = [];
  for (const item of envelope.data.results) {
    const result = itunesRawTrackSchema.safeParse(item);
    if (!result.success) continue;

    const track = result.data;
    const preview = normalizeHttpUrl(track.previewUrl);
    tracks.push({
      itunesTrackId: String(track.trackId),
      title: track.trackName,
      artist: track.artistName,
      album: track.collectionName ?? '',
      durationSec: track.trackTimeMillis ? Math.round(track.trackTimeMillis / 1000) : undefined,
      explicit: track.trackExplicitness ? track.trackExplicitness === 'explicit' : null,
      previewUrl:
        preview && new URL(preview).pathname.toLowerCase().endsWith('.m4a') ? preview : null,
      coverUrl:
        upgradeItunesArtworkUrl(track.artworkUrl100) ??
        upgradeItunesArtworkUrl(track.artworkUrl60) ??
        upgradeItunesArtworkUrl(track.artworkUrl30),
      externalUrl: normalizeHttpUrl(track.trackViewUrl),
    });
  }
  return tracks;
}
