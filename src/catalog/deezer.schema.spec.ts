import { describe, expect, it } from 'vitest';
import {
  parseDeezerSearchResponse,
  parseDeezerSearchResponseWithStats,
  type DeezerSearchParseResult,
} from './deezer.schema';
import {
  DEEZER_BASE_URL_TOKEN,
  DEEZER_DEFAULT_BASE_URL,
  DEEZER_DEFAULT_SEARCH_LIMIT,
  DEEZER_ERROR_REASONS,
  DEEZER_FETCH_TOKEN,
  DEEZER_MAX_SEARCH_LIMIT,
  DEEZER_QUOTA_ERROR_CODE,
  DeezerClientError,
} from './deezer.types';
import type { DeezerTrack } from './deezer.types';

const VALID_PREVIEW_URL =
  'https://cdnt-preview.dzcdn.net/api/1/1/e/2/3/0/e23a.mp3?hdnea=exp=1760000000~acl=/api/1/1/e/2/3/0/e23a.mp3*~data=user_id=0,application_id=42~hmac=abc123';

function createRawTrack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 3135556,
    isrc: 'GBDUW0000059',
    title: 'Harder, Better, Faster, Stronger',
    artist: { name: 'Daft Punk' },
    album: {
      title: 'Discovery',
      cover_xl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      cover_big: 'https://cdn-images.dzcdn.net/images/cover/big.jpg',
      cover_medium: 'https://cdn-images.dzcdn.net/images/cover/medium.jpg',
    },
    duration: 224,
    rank: 923456,
    explicit_lyrics: false,
    preview: VALID_PREVIEW_URL,
    link: 'https://www.deezer.com/track/3135556',
    ...overrides,
  };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

describe('deezer.types', () => {
  it('CA-4: exposes documented constants, DI tokens, and error reasons', () => {
    expect(DEEZER_DEFAULT_BASE_URL).toBe('https://api.deezer.com');
    expect(DEEZER_DEFAULT_SEARCH_LIMIT).toBe(3);
    expect(DEEZER_MAX_SEARCH_LIMIT).toBe(25);
    expect(DEEZER_QUOTA_ERROR_CODE).toBe(4);
    expect(typeof DEEZER_FETCH_TOKEN).toBe('symbol');
    expect(typeof DEEZER_BASE_URL_TOKEN).toBe('symbol');
    expect(DEEZER_ERROR_REASONS).toEqual([
      'TIMEOUT',
      'RATE_LIMITED',
      'COOLDOWN_ACTIVE',
      'HTTP_ERROR',
      'API_ERROR',
      'NETWORK_ERROR',
      'INVALID_RESPONSE',
    ]);
  });

  it('CA-3: DeezerClientError preserves reason, message, codes, and cause', () => {
    const rootCause = new Error('socket hang up');
    const error = new DeezerClientError('HTTP_ERROR', 'Deezer returned 503', {
      statusCode: 503,
      deezerCode: 500,
      cause: rootCause,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DeezerClientError);
    expect(error.reason).toBe('HTTP_ERROR');
    expect(error.message).toBe('Deezer returned 503');
    expect(error.statusCode).toBe(503);
    expect(error.deezerCode).toBe(500);
    expect(error.cause).toBe(rootCause);
  });
});

describe('parseDeezerSearchResponse', () => {
  it('CA-2: extracts and normalizes all DeezerTrack fields for numeric and string ids', () => {
    const tracks = parseDeezerSearchResponse({
      data: [
        createRawTrack({
          id: 3135556,
          isrc: ' GBDUW0000059 ',
          title: ' Harder, Better, Faster, Stronger ',
          artist: { name: ' Daft Punk ' },
          album: {
            title: ' Discovery ',
            cover_xl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
            cover_big: 'https://cdn-images.dzcdn.net/images/cover/big.jpg',
            cover_medium: 'https://cdn-images.dzcdn.net/images/cover/medium.jpg',
          },
          explicit_lyrics: false,
          preview: VALID_PREVIEW_URL,
          link: ' https://www.deezer.com/track/3135556 ',
        }),
        createRawTrack({
          id: '987654321',
          isrc: 'USRC17607839',
          title: 'Breezeblocks',
          artist: { name: 'alt-J' },
          album: {
            title: 'An Awesome Wave',
            cover_xl: 'https://cdn-images.dzcdn.net/images/cover/altj-xl.jpg',
          },
          duration: 227,
          rank: 700000,
          explicit_lyrics: true,
          preview: 'http://cdnt-preview.dzcdn.net/api/1/1/altj.mp3',
          link: 'https://www.deezer.com/track/987654321',
        }),
      ],
      total: 2,
    });

    const expected: DeezerTrack[] = [
      {
        deezerTrackId: '3135556',
        isrc: 'GBDUW0000059',
        title: 'Harder, Better, Faster, Stronger',
        artist: 'Daft Punk',
        album: 'Discovery',
        durationSec: 224,
        rank: 923456,
        explicit: false,
        previewUrl: VALID_PREVIEW_URL,
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
        externalUrl: 'https://www.deezer.com/track/3135556',
      },
      {
        deezerTrackId: '987654321',
        isrc: 'USRC17607839',
        title: 'Breezeblocks',
        artist: 'alt-J',
        album: 'An Awesome Wave',
        durationSec: 227,
        rank: 700000,
        explicit: true,
        previewUrl: 'http://cdnt-preview.dzcdn.net/api/1/1/altj.mp3',
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/altj-xl.jpg',
        externalUrl: 'https://www.deezer.com/track/987654321',
      },
    ];

    expect(tracks).toEqual(expected);
  });

  it('CA-2: normalizes empty, missing, or non-HTTP(S) isrc and preview to null without dropping the track', () => {
    const rawWithoutOptionalFields = createRawTrack({ preview: 'ftp://cdn.example.com/a.mp3' });
    delete rawWithoutOptionalFields.isrc;

    const tracks = parseDeezerSearchResponse({
      data: [
        createRawTrack({ id: 1, isrc: '   ', preview: '' }),
        createRawTrack({ id: 2, isrc: null, preview: null }),
        rawWithoutOptionalFields,
        createRawTrack({ id: 4, isrc: '', preview: 'javascript:alert(1)' }),
      ],
    });

    expect(tracks).toHaveLength(4);
    expect(tracks.map((track) => ({ isrc: track.isrc, previewUrl: track.previewUrl }))).toEqual([
      { isrc: null, previewUrl: null },
      { isrc: null, previewUrl: null },
      { isrc: null, previewUrl: null },
      { isrc: null, previewUrl: null },
    ]);
  });

  it('CA-2: normalizes valid ISO 3901 ISRCs with lowercase or separators during Deezer ingestion', () => {
    const result = parseDeezerSearchResponseWithStats({
      data: [
        createRawTrack({ id: 1, isrc: 'us-rc1-76-07839' }),
        createRawTrack({ id: 2, isrc: 'GB DUW 00 00059' }),
        createRawTrack({ id: 3, isrc: '  frz01-09-00010  ' }),
      ],
    });

    expect(result.discardedCount).toBe(0);
    expect(result.tracks.map((track) => ({ id: track.deezerTrackId, isrc: track.isrc }))).toEqual([
      { id: '1', isrc: 'USRC17607839' },
      { id: '2', isrc: 'GBDUW0000059' },
      { id: '3', isrc: 'FRZ010900010' },
    ]);
  });

  it('CA-2: converts placeholder and invalid ISO 3901 ISRCs to null while keeping the tracks and discardedCount 0', () => {
    const invalidIsrcs = [
      'N/A',
      'UNKNOWN',
      'NONE',
      '000000000000',
      'US-123',
      'USRC1760783X',
      '---',
    ];

    const result = parseDeezerSearchResponseWithStats({
      data: invalidIsrcs.map((isrc, index) => createRawTrack({ id: index + 1, isrc })),
    });

    expect(result.discardedCount).toBe(0);
    expect(result.tracks).toHaveLength(invalidIsrcs.length);
    expect(result.tracks.map((track) => ({ id: track.deezerTrackId, isrc: track.isrc }))).toEqual(
      invalidIsrcs.map((_, index) => ({ id: String(index + 1), isrc: null })),
    );
  });

  it('CA-2: selects coverUrl with strict priority cover_xl > cover_big > cover_medium > null', () => {
    const tracks = parseDeezerSearchResponse({
      data: [
        createRawTrack({
          id: 1,
          album: {
            title: 'A1',
            cover_xl: 'https://cdn.example.com/xl.jpg',
            cover_big: 'https://cdn.example.com/big.jpg',
            cover_medium: 'https://cdn.example.com/medium.jpg',
          },
        }),
        createRawTrack({
          id: 2,
          album: {
            title: 'A2',
            cover_xl: '',
            cover_big: 'https://cdn.example.com/big.jpg',
            cover_medium: 'https://cdn.example.com/medium.jpg',
          },
        }),
        createRawTrack({
          id: 3,
          album: {
            title: 'A3',
            cover_xl: 'ftp://invalid.example.com/xl.jpg',
            cover_big: '   ',
            cover_medium: 'https://cdn.example.com/medium.jpg',
          },
        }),
        createRawTrack({
          id: 4,
          album: {
            title: 'A4',
            cover_xl: '',
            cover_big: null,
            cover_medium: 'not-a-url',
          },
        }),
        createRawTrack({
          id: 5,
          album: null,
        }),
      ],
    });

    expect(tracks.map((track) => ({ id: track.deezerTrackId, coverUrl: track.coverUrl }))).toEqual([
      { id: '1', coverUrl: 'https://cdn.example.com/xl.jpg' },
      { id: '2', coverUrl: 'https://cdn.example.com/big.jpg' },
      { id: '3', coverUrl: 'https://cdn.example.com/medium.jpg' },
      { id: '4', coverUrl: null },
      { id: '5', coverUrl: null },
    ]);
  });

  it('CA-2: defaults missing rank to 0 and missing album title to empty string', () => {
    const raw = createRawTrack({
      album: { cover_medium: 'https://cdn.example.com/medium.jpg' },
    });
    delete raw.rank;

    const tracks = parseDeezerSearchResponse({
      data: [raw, createRawTrack({ id: 2, rank: null, album: null })],
    });

    expect(tracks.map((track) => ({ rank: track.rank, album: track.album }))).toEqual([
      { rank: 0, album: '' },
      { rank: 0, album: '' },
    ]);
  });

  it('CA-3: returns an empty array when data is empty', () => {
    expect(parseDeezerSearchResponse({ data: [] })).toEqual([]);
  });

  it('CA-2: omits malformed items without failing valid tracks in data[]', () => {
    const missingExplicit = createRawTrack({ id: 14 });
    delete missingExplicit.explicit_lyrics;

    const tracks = parseDeezerSearchResponse({
      data: [
        createRawTrack({ id: 10, title: 'Valid First' }),
        createRawTrack({ id: 0, title: 'Invalid Zero Id' }),
        createRawTrack({ id: '0', title: 'Invalid Zero String Id' }),
        createRawTrack({ id: 'abc', title: 'Invalid Alpha Id' }),
        createRawTrack({ id: 11, title: '   ' }),
        createRawTrack({ id: 12, artist: {} }),
        createRawTrack({ id: 13, duration: -5 }),
        missingExplicit,
        createRawTrack({ id: 15, explicit_lyrics: 'false' }),
        createRawTrack({ id: 16, link: 'ftp://www.deezer.com/track/16' }),
        createRawTrack({ id: 17, link: 'not-a-valid-url' }),
        null,
        createRawTrack({ id: 20, title: 'Valid Last' }),
      ],
    });

    expect(tracks.map((track) => track.deezerTrackId)).toEqual(['10', '20']);
  });

  it('CA-3: throws DeezerClientError(RATE_LIMITED) with deezerCode 4 on quota error payload', () => {
    const error = captureError(() =>
      parseDeezerSearchResponse({
        error: {
          type: 'Exception',
          message: 'Quota limit exceeded',
          code: 4,
        },
      }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('RATE_LIMITED');
    expect(deezerError.deezerCode).toBe(4);
    expect(deezerError.message).toContain('Quota limit exceeded');
  });

  it('CA-3: throws DeezerClientError(API_ERROR) with deezerCode for non-quota Deezer error payloads', () => {
    const error = captureError(() =>
      parseDeezerSearchResponse({
        error: {
          type: 'ParameterException',
          message: 'Invalid query',
          code: 300,
        },
      }),
    );

    expect(error).toBeInstanceOf(DeezerClientError);
    const deezerError = error as DeezerClientError;
    expect(deezerError.reason).toBe('API_ERROR');
    expect(deezerError.deezerCode).toBe(300);
    expect(deezerError.message).toContain('Invalid query');

    const errorWithoutCode = captureError(() =>
      parseDeezerSearchResponse({
        error: {
          message: 'Unexpected upstream error',
        },
      }),
    );

    expect(errorWithoutCode).toBeInstanceOf(DeezerClientError);
    const deezerErrorWithoutCode = errorWithoutCode as DeezerClientError;
    expect(deezerErrorWithoutCode.reason).toBe('API_ERROR');
    expect(deezerErrorWithoutCode.deezerCode).toBeUndefined();
    expect(deezerErrorWithoutCode.message).toContain('Unexpected upstream error');
  });

  it('CA-3: throws DeezerClientError(INVALID_RESPONSE) for malformed root envelopes', () => {
    for (const payload of [null, undefined, 'bad', 123, [], {}, { data: 'bad' }]) {
      const error = captureError(() => parseDeezerSearchResponse(payload));
      expect(error).toBeInstanceOf(DeezerClientError);
      expect((error as DeezerClientError).reason).toBe('INVALID_RESPONSE');
    }
  });
});

describe('parseDeezerSearchResponseWithStats (CA-1)', () => {
  it('CA-1: returns empty tracks and discardedCount 0 for data: [] without throwing', () => {
    const result: DeezerSearchParseResult = parseDeezerSearchResponseWithStats({ data: [] });

    expect(result).toEqual({
      tracks: [],
      discardedCount: 0,
    });
  });

  it('CA-1: returns valid tracks and exact discardedCount for mixed payloads', () => {
    const result = parseDeezerSearchResponseWithStats({
      data: [
        createRawTrack({ id: 101, title: 'Valid One' }),
        null,
        'not-an-object',
        42,
        createRawTrack({ id: 0, title: 'Invalid Zero Id' }),
        createRawTrack({ id: 102, title: 'Valid Two' }),
      ],
    });

    expect(result.tracks.map((track) => track.deezerTrackId)).toEqual(['101', '102']);
    expect(result.discardedCount).toBe(4);
  });

  it('CA-1: throws DeezerClientError(INVALID_RESPONSE) when data is non-empty and all items are invalid', () => {
    const payloads = [
      { data: [null] },
      { data: ['invalid-primitive', 999, true] },
      { data: [{ id: 0, title: 'RAW_ITEM_SECRET' }, { artist: {} }] },
    ];

    for (const payload of payloads) {
      const statsError = captureError(() => parseDeezerSearchResponseWithStats(payload));
      expect(statsError).toBeInstanceOf(DeezerClientError);
      expect((statsError as DeezerClientError).reason).toBe('INVALID_RESPONSE');
      expect((statsError as DeezerClientError).message).not.toContain('RAW_ITEM_SECRET');

      const listError = captureError(() => parseDeezerSearchResponse(payload));
      expect(listError).toBeInstanceOf(DeezerClientError);
      expect((listError as DeezerClientError).reason).toBe('INVALID_RESPONSE');
      expect((listError as DeezerClientError).message).not.toContain('RAW_ITEM_SECRET');
    }
  });
});
