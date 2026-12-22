import { describe, expect, it } from 'vitest';
import { parseItunesSearchResponse, upgradeItunesArtworkUrl } from './itunes.schema';
import {
  ITUNES_BASE_URL_TOKEN,
  ITUNES_DEFAULT_BASE_URL,
  ITUNES_DEFAULT_COOLDOWN_MS,
  ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW,
  ITUNES_DEFAULT_SEARCH_LIMIT,
  ITUNES_DEFAULT_WINDOW_MS,
  ITUNES_FETCH_TOKEN,
  ITUNES_MAX_COOLDOWN_MS,
  ITUNES_MAX_SEARCH_LIMIT,
  ITUNES_MIN_COOLDOWN_MS,
  ITUNES_NOW_TOKEN,
  ITUNES_RATE_LIMIT_OPTIONS_TOKEN,
  ITUNES_TARGET_ARTWORK_SIZE,
  needsItunesFallback,
} from './itunes.types';
import type { ItunesTrack } from './itunes.types';
import type { TrackMatchCandidate } from './track-matcher.types';

const DAFT_PUNK_PREVIEW_M4A =
  'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview115/v4/4b/2e/3c/mzaf_1234567890.plus.aac.p.m4a';
const DAFT_PUNK_ARTWORK_100 =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa-b6b9-b171-40ab-4ff3959ab661/source/100x100bb.jpg';
const DAFT_PUNK_ARTWORK_600 =
  'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/e8/43/5f/e8435ffa-b6b9-b171-40ab-4ff3959ab661/source/600x600bb.jpg';
const DAFT_PUNK_VIEW_URL =
  'https://music.apple.com/us/album/harder-better-faster-stronger/697194953?i=697195787&uo=4';

function createRawItunesSong(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    wrapperType: 'track',
    kind: 'song',
    trackId: 697195787,
    trackName: 'Harder, Better, Faster, Stronger',
    artistName: 'Daft Punk',
    collectionName: 'Discovery',
    previewUrl: DAFT_PUNK_PREVIEW_M4A,
    artworkUrl30: DAFT_PUNK_ARTWORK_100.replace('100x100bb.jpg', '30x30bb.jpg'),
    artworkUrl60: DAFT_PUNK_ARTWORK_100.replace('100x100bb.jpg', '60x60bb.jpg'),
    artworkUrl100: DAFT_PUNK_ARTWORK_100,
    trackTimeMillis: 224693,
    trackExplicitness: 'notExplicit',
    trackViewUrl: DAFT_PUNK_VIEW_URL,
    ...overrides,
  };
}

describe('itunes.types', () => {
  it('CA-1: exposes documented constants and distinct DI tokens', () => {
    expect(ITUNES_DEFAULT_BASE_URL).toBe('https://itunes.apple.com');
    expect(ITUNES_DEFAULT_SEARCH_LIMIT).toBe(3);
    expect(ITUNES_MAX_SEARCH_LIMIT).toBe(25);
    expect(ITUNES_TARGET_ARTWORK_SIZE).toBe('600x600bb.jpg');
    expect(ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW).toBe(20);
    expect(ITUNES_DEFAULT_WINDOW_MS).toBe(60_000);
    expect(ITUNES_DEFAULT_COOLDOWN_MS).toBe(60_000);
    expect(ITUNES_MIN_COOLDOWN_MS).toBe(1_000);
    expect(ITUNES_MAX_COOLDOWN_MS).toBe(300_000);

    const tokens = [
      ITUNES_FETCH_TOKEN,
      ITUNES_BASE_URL_TOKEN,
      ITUNES_NOW_TOKEN,
      ITUNES_RATE_LIMIT_OPTIONS_TOKEN,
    ];
    for (const token of tokens) {
      expect(typeof token).toBe('symbol');
    }
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('CA-1: needsItunesFallback returns true only when previewUrl or coverUrl is missing or blank', () => {
    expect(
      needsItunesFallback({
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/track.mp3',
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      }),
    ).toBe(false);

    expect(
      needsItunesFallback({
        previewUrl: null,
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/track.mp3',
        coverUrl: null,
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: undefined,
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/track.mp3',
        coverUrl: undefined,
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: '',
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: '   ',
        coverUrl: 'https://cdn-images.dzcdn.net/images/cover/xl.jpg',
      }),
    ).toBe(true);
    expect(
      needsItunesFallback({
        previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/track.mp3',
        coverUrl: '   ',
      }),
    ).toBe(true);
    expect(needsItunesFallback({ previewUrl: null, coverUrl: null })).toBe(true);
    expect(needsItunesFallback({})).toBe(true);
  });

  it('CA-5: produces ItunesTrack values directly assignable to TrackMatchCandidate', () => {
    const track: ItunesTrack = {
      itunesTrackId: '697195787',
      title: 'Harder, Better, Faster, Stronger',
      artist: 'Daft Punk',
      album: 'Discovery',
      durationSec: 225,
      explicit: false,
      previewUrl: DAFT_PUNK_PREVIEW_M4A,
      coverUrl: DAFT_PUNK_ARTWORK_600,
      externalUrl: DAFT_PUNK_VIEW_URL,
    };
    const candidate: TrackMatchCandidate = track;

    expect(candidate.artist).toBe('Daft Punk');
    expect(candidate.durationSec).toBe(225);
  });
});

describe('upgradeItunesArtworkUrl', () => {
  it('CA-2: upgrades Apple artwork dimension suffixes to 600x600bb.jpg', () => {
    const base = 'https://is1-ssl.mzstatic.com/image/thumb/Music115/v4/aa/bb/cc/source';

    expect(upgradeItunesArtworkUrl(`${base}/100x100bb.jpg`)).toBe(`${base}/600x600bb.jpg`);
    expect(upgradeItunesArtworkUrl(`${base}/100x100bb.png`)).toBe(`${base}/600x600bb.jpg`);
    expect(upgradeItunesArtworkUrl(`${base}/100x100-75.jpg`)).toBe(`${base}/600x600bb.jpg`);
    expect(upgradeItunesArtworkUrl(`${base}/100x100bb-85.jpg`)).toBe(`${base}/600x600bb.jpg`);
    expect(upgradeItunesArtworkUrl(`${base}/60x60bb.jpg`)).toBe(`${base}/600x600bb.jpg`);
    expect(upgradeItunesArtworkUrl(`${base}/30x30bb.jpg`)).toBe(`${base}/600x600bb.jpg`);
  });

  it('CA-2: is idempotent for 600x600bb.jpg and preserves origin, path prefix, query, and hash', () => {
    expect(upgradeItunesArtworkUrl(DAFT_PUNK_ARTWORK_600)).toBe(DAFT_PUNK_ARTWORK_600);
    expect(upgradeItunesArtworkUrl(`  ${DAFT_PUNK_ARTWORK_100}?v=2#cover  `)).toBe(
      `${DAFT_PUNK_ARTWORK_600}?v=2#cover`,
    );
  });

  it('CA-2: preserves valid HTTP(S) URLs that do not follow Apple dimension segments', () => {
    expect(upgradeItunesArtworkUrl('https://cdn.example.com/covers/discovery.jpg')).toBe(
      'https://cdn.example.com/covers/discovery.jpg',
    );
    expect(upgradeItunesArtworkUrl('  http://cdn.example.com/covers/album.png  ')).toBe(
      'http://cdn.example.com/covers/album.png',
    );
  });

  it('CA-2: returns null for null, undefined, empty, whitespace, or non-HTTP(S) URLs', () => {
    for (const raw of [
      null,
      undefined,
      '',
      '   ',
      `ftp://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg`,
      'javascript:alert(1)',
      'not-a-valid-url',
    ]) {
      expect(upgradeItunesArtworkUrl(raw)).toBeNull();
    }
  });
});

describe('parseItunesSearchResponse', () => {
  it('CA-2: extracts and normalizes realistic iTunes Search API songs', () => {
    const omittedTypeTrack = createRawItunesSong({
      trackId: 1440818584,
      trackName: ' Get Lucky (Radio Edit) ',
      artistName: ' Daft Punk, Pharrell Williams & Nile Rodgers ',
      collectionName: ' Random Access Memories ',
      trackTimeMillis: 248413,
      trackExplicitness: 'cleaned',
      trackViewUrl: 'https://music.apple.com/us/album/get-lucky/617154241?i=617154366',
    });
    delete omittedTypeTrack.wrapperType;
    delete omittedTypeTrack.kind;

    const tracks = parseItunesSearchResponse({
      resultCount: 3,
      results: [
        createRawItunesSong({
          trackName: ' Harder, Better, Faster, Stronger ',
          artistName: ' Daft Punk ',
          collectionName: ' Discovery ',
          trackViewUrl: ` ${DAFT_PUNK_VIEW_URL} `,
        }),
        createRawItunesSong({
          trackId: '987654321',
          trackName: 'All The Stars',
          artistName: 'Kendrick Lamar & SZA',
          collectionName: 'Black Panther The Album',
          trackTimeMillis: 232187,
          trackExplicitness: 'explicit',
          previewUrl:
            'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/11/22/33/mzaf_999.plus.aac.p.m4a',
          trackViewUrl: 'https://music.apple.com/us/album/all-the-stars/1440906927?i=1440906929',
        }),
        omittedTypeTrack,
      ],
    });

    const expected: ItunesTrack[] = [
      {
        itunesTrackId: '697195787',
        title: 'Harder, Better, Faster, Stronger',
        artist: 'Daft Punk',
        album: 'Discovery',
        durationSec: 225,
        explicit: false,
        previewUrl: DAFT_PUNK_PREVIEW_M4A,
        coverUrl: DAFT_PUNK_ARTWORK_600,
        externalUrl: DAFT_PUNK_VIEW_URL,
      },
      {
        itunesTrackId: '987654321',
        title: 'All The Stars',
        artist: 'Kendrick Lamar & SZA',
        album: 'Black Panther The Album',
        durationSec: 232,
        explicit: true,
        previewUrl:
          'https://audio-ssl.mzstatic.com/itunes-assets/AudioPreview125/v4/11/22/33/mzaf_999.plus.aac.p.m4a',
        coverUrl: DAFT_PUNK_ARTWORK_600,
        externalUrl: 'https://music.apple.com/us/album/all-the-stars/1440906927?i=1440906929',
      },
      {
        itunesTrackId: '1440818584',
        title: 'Get Lucky (Radio Edit)',
        artist: 'Daft Punk, Pharrell Williams & Nile Rodgers',
        album: 'Random Access Memories',
        durationSec: 248,
        explicit: false,
        previewUrl: DAFT_PUNK_PREVIEW_M4A,
        coverUrl: DAFT_PUNK_ARTWORK_600,
        externalUrl: 'https://music.apple.com/us/album/get-lucky/617154241?i=617154366',
      },
    ];

    expect(tracks).toEqual(expected);
  });

  it('CA-2: prioritizes artworkUrl100 > artworkUrl60 > artworkUrl30 > null and scales each to 600x600bb.jpg', () => {
    const base = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/01/02/03';

    const tracks = parseItunesSearchResponse({
      resultCount: 4,
      results: [
        createRawItunesSong({
          trackId: 1,
          artworkUrl100: `${base}/first/100x100bb.jpg`,
          artworkUrl60: `${base}/first/60x60bb.jpg`,
          artworkUrl30: `${base}/first/30x30bb.jpg`,
        }),
        createRawItunesSong({
          trackId: 2,
          artworkUrl100: '   ',
          artworkUrl60: `${base}/second/60x60bb.jpg`,
          artworkUrl30: `${base}/second/30x30bb.jpg`,
        }),
        createRawItunesSong({
          trackId: 3,
          artworkUrl100: 'ftp://invalid.example.com/100x100bb.jpg',
          artworkUrl60: null,
          artworkUrl30: `${base}/third/30x30bb.jpg`,
        }),
        createRawItunesSong({
          trackId: 4,
          artworkUrl100: '',
          artworkUrl60: 'not-a-url',
          artworkUrl30: undefined,
        }),
      ],
    });

    expect(tracks?.map((t) => ({ id: t.itunesTrackId, coverUrl: t.coverUrl }))).toEqual([
      { id: '1', coverUrl: `${base}/first/600x600bb.jpg` },
      { id: '2', coverUrl: `${base}/second/600x600bb.jpg` },
      { id: '3', coverUrl: `${base}/third/600x600bb.jpg` },
      { id: '4', coverUrl: null },
    ]);
  });

  it('CA-2: keeps HTTP(S) .m4a previewUrl (including query params) and normalizes .m4v or invalid URLs to null', () => {
    const withQuery = `${DAFT_PUNK_PREVIEW_M4A}?token=1`;
    const upperExt = DAFT_PUNK_PREVIEW_M4A.replace('.m4a', '.M4A');

    const tracks = parseItunesSearchResponse({
      resultCount: 8,
      results: [
        createRawItunesSong({ trackId: 1, previewUrl: DAFT_PUNK_PREVIEW_M4A }),
        createRawItunesSong({ trackId: 2, previewUrl: withQuery }),
        createRawItunesSong({ trackId: 3, previewUrl: upperExt }),
        createRawItunesSong({
          trackId: 4,
          previewUrl:
            'https://video-ssl.mzstatic.com/itunes-assets/Video115/v4/aa/bb/cc/mzvf_12345.640x480.h264lc.U.p.m4v',
        }),
        createRawItunesSong({
          trackId: 5,
          previewUrl: 'https://video-ssl.mzstatic.com/sample.m4v?token=1',
        }),
        createRawItunesSong({ trackId: 6, previewUrl: '   ' }),
        createRawItunesSong({
          trackId: 7,
          previewUrl: 'ftp://audio-ssl.mzstatic.com/sample.m4a',
        }),
        createRawItunesSong({ trackId: 8, previewUrl: 'not-a-url' }),
      ],
    });

    expect(tracks?.map((t) => ({ id: t.itunesTrackId, previewUrl: t.previewUrl }))).toEqual([
      { id: '1', previewUrl: DAFT_PUNK_PREVIEW_M4A },
      { id: '2', previewUrl: withQuery },
      { id: '3', previewUrl: upperExt },
      { id: '4', previewUrl: null },
      { id: '5', previewUrl: null },
      { id: '6', previewUrl: null },
      { id: '7', previewUrl: null },
      { id: '8', previewUrl: null },
    ]);
  });

  it('CA-2: defaults optional metadata safely when missing or invalid', () => {
    const missingOptional = createRawItunesSong({ trackId: 10 });
    delete missingOptional.collectionName;
    delete missingOptional.trackTimeMillis;
    delete missingOptional.trackExplicitness;
    delete missingOptional.trackViewUrl;

    const tracks = parseItunesSearchResponse({
      resultCount: 5,
      results: [
        missingOptional,
        createRawItunesSong({
          trackId: 11,
          collectionName: null,
          trackTimeMillis: 0,
          trackExplicitness: 'unknown',
          trackViewUrl: 'ftp://music.apple.com/track/11',
        }),
        createRawItunesSong({
          trackId: 12,
          trackTimeMillis: -1500,
          trackExplicitness: null,
          trackViewUrl: 'not-a-url',
        }),
        createRawItunesSong({
          trackId: 13,
          trackTimeMillis: Number.NaN,
        }),
        createRawItunesSong({
          trackId: 14,
          trackTimeMillis: Number.POSITIVE_INFINITY,
        }),
      ],
    });

    expect(tracks).toHaveLength(5);
    expect(
      tracks?.map((t) => ({
        id: t.itunesTrackId,
        album: t.album,
        durationSec: t.durationSec,
        explicit: t.explicit,
        externalUrl: t.externalUrl,
      })),
    ).toEqual([
      { id: '10', album: '', durationSec: undefined, explicit: null, externalUrl: null },
      { id: '11', album: '', durationSec: undefined, explicit: null, externalUrl: null },
      { id: '12', album: 'Discovery', durationSec: undefined, explicit: null, externalUrl: null },
      {
        id: '13',
        album: 'Discovery',
        durationSec: undefined,
        explicit: false,
        externalUrl: DAFT_PUNK_VIEW_URL,
      },
      {
        id: '14',
        album: 'Discovery',
        durationSec: undefined,
        explicit: false,
        externalUrl: DAFT_PUNK_VIEW_URL,
      },
    ]);
  });

  it('CA-2: discards music-video, podcast, non-track wrappers, and malformed items without dropping valid songs', () => {
    const missingArtist = createRawItunesSong({ trackId: 30 });
    delete missingArtist.artistName;

    const tracks = parseItunesSearchResponse({
      resultCount: 13,
      results: [
        createRawItunesSong({ trackId: 100, trackName: 'Valid First' }),
        createRawItunesSong({
          trackId: 101,
          kind: 'music-video',
          previewUrl: 'https://video-ssl.mzstatic.com/video.m4v',
        }),
        createRawItunesSong({ trackId: 102, kind: 'podcast' }),
        createRawItunesSong({ trackId: 103, wrapperType: 'collection' }),
        createRawItunesSong({ trackId: 0 }),
        createRawItunesSong({ trackId: -5 }),
        createRawItunesSong({ trackId: '0' }),
        createRawItunesSong({ trackId: 'abc' }),
        createRawItunesSong({ trackId: 12.5 }),
        createRawItunesSong({ trackId: 104, trackName: '   ' }),
        missingArtist,
        null,
        createRawItunesSong({ trackId: 200, trackName: 'Valid Last' }),
      ],
    });

    expect(tracks?.map((track) => track.itunesTrackId)).toEqual(['100', '200']);
  });

  it('CA-2: returns an empty array when results is empty', () => {
    expect(parseItunesSearchResponse({ resultCount: 0, results: [] })).toEqual([]);
    expect(parseItunesSearchResponse({ results: [] })).toEqual([]);
  });

  it('CA-2: returns null for malformed root envelopes', () => {
    for (const payload of [
      null,
      undefined,
      'bad',
      123,
      [],
      {},
      { resultCount: 0 },
      { results: 'bad' },
      { results: null },
    ]) {
      expect(parseItunesSearchResponse(payload)).toBeNull();
    }
  });
});
