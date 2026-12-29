import { z } from 'zod';
import { DEEZER_QUOTA_ERROR_CODE, DeezerClientError, type DeezerTrack } from './deezer.types';
import { normalizeIsrc } from './track-normalizer';

const deezerApiErrorPayloadSchema = z.object({
  error: z.object({
    type: z.string().optional(),
    message: z.string(),
    code: z.number().optional(),
  }),
});

const deezerSearchEnvelopeSchema = z.object({
  data: z.array(z.unknown()),
  total: z.number().optional(),
});

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) && URL.canParse(value);
}

const optionalUrl = z
  .string()
  .trim()
  .nullish()
  .transform((url) => (url && isHttpUrl(url) ? url : null));
const requiredText = z.string().trim().min(1);
const nonnegativeInteger = z.number().int().nonnegative();

const deezerRawTrackSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^0*[1-9]\d*$/)]),
  isrc: z.string().nullable().catch(null),
  title: requiredText,
  artist: z.object({ name: requiredText }),
  album: z
    .object({
      title: z.string().trim().nullish(),
      cover_xl: optionalUrl,
      cover_big: optionalUrl,
      cover_medium: optionalUrl,
    })
    .nullish(),
  duration: nonnegativeInteger,
  rank: nonnegativeInteger.nullish(),
  explicit_lyrics: z.boolean(),
  preview: optionalUrl,
  link: z.string().trim().refine(isHttpUrl),
});

export interface DeezerSearchParseResult {
  tracks: DeezerTrack[];
  discardedCount: number;
}

export function parseDeezerSearchResponse(payload: unknown): DeezerTrack[] {
  return parseDeezerSearchResponseWithStats(payload).tracks;
}

export function parseDeezerSearchResponseWithStats(payload: unknown): DeezerSearchParseResult {
  const apiError = deezerApiErrorPayloadSchema.safeParse(payload);
  if (apiError.success) {
    const { code, message } = apiError.data.error;
    throw new DeezerClientError(
      code === DEEZER_QUOTA_ERROR_CODE ? 'RATE_LIMITED' : 'API_ERROR',
      message,
      { deezerCode: code },
    );
  }

  const envelope = deezerSearchEnvelopeSchema.safeParse(payload);
  if (!envelope.success) {
    throw new DeezerClientError('INVALID_RESPONSE', 'Invalid Deezer search response', {
      cause: envelope.error,
    });
  }

  const tracks: DeezerTrack[] = [];
  for (const item of envelope.data.data) {
    const result = deezerRawTrackSchema.safeParse(item);
    if (!result.success) continue;

    const track = result.data;
    const { album } = track;
    tracks.push({
      deezerTrackId: String(track.id),
      isrc: normalizeIsrc(track.isrc),
      title: track.title,
      artist: track.artist.name,
      album: album?.title ?? '',
      durationSec: track.duration,
      rank: track.rank ?? 0,
      explicit: track.explicit_lyrics,
      previewUrl: track.preview,
      coverUrl: album?.cover_xl ?? album?.cover_big ?? album?.cover_medium ?? null,
      externalUrl: track.link,
    });
  }
  const discardedCount = envelope.data.data.length - tracks.length;
  if (discardedCount > 0 && tracks.length === 0) {
    throw new DeezerClientError(
      'INVALID_RESPONSE',
      'Invalid Deezer search response: all items in data were invalid',
    );
  }
  return { tracks, discardedCount };
}
