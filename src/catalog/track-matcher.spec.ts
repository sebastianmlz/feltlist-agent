import { describe, expect, it } from 'vitest';
import { DeezerClient } from './deezer.client';
import { parseDeezerSearchResponse } from './deezer.schema';
import type { DeezerTrack } from './deezer.types';
import * as catalog from './index';
import {
  compareTrackQuality,
  deduplicateTracks,
  groupTracksByIdentity,
  scoreTrackCandidate,
  selectBestTrackMatch,
} from './track-matcher';
import {
  CONDITIONAL_VARIANT_TAGS,
  DEFAULT_MIN_ARTIST_SCORE,
  DEFAULT_MIN_MATCH_SCORE,
  DEFAULT_MIN_TITLE_SCORE,
  JUNK_VARIANT_TAGS,
  type DeduplicableTrack,
  type TrackDeduplicateOptions,
  type TrackMatchCandidate,
} from './track-matcher.types';
import {
  buildTrackFallbackKey,
  extractTrackVariants,
  normalizeArtist,
  normalizeIsrc,
  normalizeTitle,
  normalizeTrackText,
} from './track-normalizer';

function makeDeezerTrack(overrides: Partial<DeezerTrack> = {}): DeezerTrack {
  return {
    deezerTrackId: '100',
    isrc: 'USQX91300108',
    title: 'Get Lucky',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    durationSec: 248,
    rank: 900000,
    explicit: false,
    previewUrl: 'https://cdns-preview.dzcdn.net/stream/get-lucky.mp3',
    coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/ram/500x500.jpg',
    externalUrl: 'https://www.deezer.com/track/100',
    ...overrides,
  };
}

interface ItunesLikeCandidate {
  trackId: number;
  artist: string;
  title: string;
  album?: string;
  durationSec?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
}

describe('compareTrackQuality', () => {
  it('CA-2: prioritizes non-empty previewUrl over all other metadata', () => {
    const withPreview: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: ' https://example.com/preview.mp3 ',
      coverUrl: null,
      isrc: null,
      album: '',
      rank: 0,
    };
    const withoutPreview: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: '   ',
      coverUrl: 'https://example.com/cover.jpg',
      isrc: 'USQX91300108',
      album: 'Random Access Memories',
      rank: 999999,
    };

    expect(compareTrackQuality(withPreview, withoutPreview)).toBeGreaterThan(0);
    expect(compareTrackQuality(withoutPreview, withPreview)).toBeLessThan(0);
  });

  it('CA-2: prioritizes non-empty coverUrl when previewUrl presence is tied', () => {
    const withCover: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: null,
      coverUrl: 'https://example.com/cover.jpg',
      isrc: null,
      album: '',
      rank: 0,
    };
    const blankCover: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: '',
      coverUrl: '   ',
      isrc: 'USQX91300108',
      album: 'Random Access Memories',
      rank: 999999,
    };

    expect(compareTrackQuality(withCover, blankCover)).toBeGreaterThan(0);
    expect(compareTrackQuality(blankCover, withCover)).toBeLessThan(0);
  });

  it('CA-2: prioritizes normalized non-null isrc when previewUrl and coverUrl are tied', () => {
    const withIsrc: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: 'us-qx9-13-00108',
      album: '',
      rank: 0,
    };
    const invalidIsrc: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: '---',
      album: 'Random Access Memories',
      rank: 999999,
    };

    expect(compareTrackQuality(withIsrc, invalidIsrc)).toBeGreaterThan(0);
    expect(compareTrackQuality(invalidIsrc, withIsrc)).toBeLessThan(0);
  });

  it('CA-2: treats placeholder and malformed ISRCs as missing in compareTrackQuality', () => {
    const withValidIsrc: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: 'us-qx9-13-00108',
      album: '',
      rank: 0,
    };

    for (const badIsrc of ['N/A', 'UNKNOWN', '000000000000', 'US-123', 'USRC1760783X']) {
      const withPlaceholder: TrackMatchCandidate = {
        ...withValidIsrc,
        isrc: badIsrc,
        album: 'Random Access Memories',
        rank: 999999,
      };
      expect(compareTrackQuality(withValidIsrc, withPlaceholder), badIsrc).toBeGreaterThan(0);
      expect(compareTrackQuality(withPlaceholder, withValidIsrc), badIsrc).toBeLessThan(0);
    }
  });

  it('CA-2: prioritizes non-empty album when previewUrl, coverUrl, and isrc are tied', () => {
    const withAlbum: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: 'USQX91300108',
      album: 'Random Access Memories',
      rank: 1,
    };
    const blankAlbum: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: 'USQX91300108',
      album: '   ',
      rank: 999999,
    };

    expect(compareTrackQuality(withAlbum, blankAlbum)).toBeGreaterThan(0);
    expect(compareTrackQuality(blankAlbum, withAlbum)).toBeLessThan(0);
  });

  it('CA-2: breaks ties by effective rank using popularityRank fallback and sanitizing invalid values', () => {
    const base: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: 'https://example.com/c.jpg',
      isrc: 'USQX91300108',
      album: 'Random Access Memories',
    };

    expect(compareTrackQuality({ ...base, rank: 800 }, { ...base, rank: 200 })).toBeGreaterThan(0);
    expect(
      compareTrackQuality({ ...base, popularityRank: 500 }, { ...base, rank: 100 }),
    ).toBeGreaterThan(0);
    expect(
      compareTrackQuality(
        { ...base, rank: 0, popularityRank: 500 },
        { ...base, popularityRank: 500 },
      ),
    ).toBeLessThan(0);

    expect(compareTrackQuality({ ...base, rank: -50 }, { ...base, rank: 0 })).toBe(0);
    expect(compareTrackQuality({ ...base, rank: Number.NaN }, { ...base, rank: 0 })).toBe(0);
    expect(
      compareTrackQuality({ ...base, rank: Number.POSITIVE_INFINITY }, { ...base, rank: 0 }),
    ).toBe(0);
    expect(
      compareTrackQuality({ ...base, rank: Number.NEGATIVE_INFINITY }, { ...base, rank: 0 }),
    ).toBe(0);
    expect(
      compareTrackQuality({ ...base, rank: 1 }, { ...base, rank: Number.NaN }),
    ).toBeGreaterThan(0);
  });

  it('CA-2: returns 0 on a complete quality tie', () => {
    const a: TrackMatchCandidate = { artist: 'Oasis', title: 'Live Forever' };
    const b: TrackMatchCandidate = {
      artist: 'Oasis',
      title: 'Live Forever',
      previewUrl: null,
      coverUrl: '',
      isrc: '  ',
      album: '   ',
      rank: -1,
    };

    expect(compareTrackQuality(a, b)).toBe(0);
  });
});

describe('scoreTrackCandidate', () => {
  it('CA-2: scores exact and canonically equivalent tracks as a perfect match', () => {
    const exact = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'Daft Punk', title: 'Get Lucky' },
    );
    expect(exact).toEqual({
      artistScore: 1,
      titleScore: 1,
      penalty: 0,
      score: 1,
      matched: true,
      junkVariants: [],
      unexpectedVariants: [],
      missingRequestedVariants: [],
    });

    const canonical = scoreTrackCandidate(
      { artist: 'The Beatles', title: 'Come Together' },
      { artist: 'Beatles', title: 'Come Together - Remastered 2009' },
    );
    expect(canonical.matched).toBe(true);
    expect(canonical.score).toBe(1);
    expect(canonical.penalty).toBe(0);

    const unicode = scoreTrackCandidate(
      { artist: 'Sigur Ros', title: 'Hoppipolla' },
      { artist: 'Sigur Rós', title: 'Hoppípolla (Radio Edit)' },
    );
    expect(unicode.matched).toBe(true);
    expect(unicode.score).toBe(1);
  });

  it('CA-2: uses hybrid character (space-insensitive) and token Dice similarity', () => {
    const collapsedSpaces = scoreTrackCandidate(
      { artist: 'alt-J', title: 'Breezeblocks' },
      { artist: 'altJ', title: 'Breezeblocks' },
    );
    expect(collapsedSpaces.artistScore).toBe(1);
    expect(collapsedSpaces.titleScore).toBe(1);
    expect(collapsedSpaces.matched).toBe(true);

    const reorderedTokens = scoreTrackCandidate(
      { artist: 'Simon & Garfunkel', title: 'The Sound of Silence' },
      { artist: 'Garfunkel and Simon', title: 'The Sound of Silence' },
    );
    expect(reorderedTokens.artistScore).toBe(1);
    expect(reorderedTokens.matched).toBe(true);

    const minorTypo = scoreTrackCandidate(
      { artist: 'Radiohead', title: 'Paranoid Andorid' },
      { artist: 'Radiohead', title: 'Paranoid Android' },
    );
    expect(minorTypo.titleScore).toBeGreaterThan(0.8);
    expect(minorTypo.score).toBeGreaterThan(0.75);
    expect(minorTypo.matched).toBe(true);
  });

  it('CA-2: always penalizes junk variants by 0.60 and blocks matched even if proposed', () => {
    const junkCases: Array<{ label: string; candidate: TrackMatchCandidate; tag: string }> = [
      {
        label: 'karaoke in title',
        candidate: { artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke Version)' },
        tag: 'karaoke',
      },
      {
        label: 'karaoke in album',
        candidate: {
          artist: 'Queen',
          title: 'Bohemian Rhapsody',
          album: 'Ultimate Karaoke Hits',
        },
        tag: 'karaoke',
      },
      {
        label: 'tribute in artist',
        candidate: { artist: 'Queen Tribute Band', title: 'Bohemian Rhapsody' },
        tag: 'tribute',
      },
      {
        label: 'cover in title',
        candidate: { artist: 'Oasis', title: 'Wonderwall (Piano Cover)' },
        tag: 'cover',
      },
      {
        label: 'lullaby in album',
        candidate: {
          artist: 'Radiohead',
          title: 'Creep',
          album: 'Lullaby Renditions of Radiohead',
        },
        tag: 'lullaby',
      },
      {
        label: '8-bit in title',
        candidate: { artist: 'Nirvana', title: 'Smells Like Teen Spirit (8-Bit)' },
        tag: 'eight_bit',
      },
    ];

    for (const testCase of junkCases) {
      const proposal =
        testCase.tag === 'cover'
          ? { artist: 'Oasis', title: 'Wonderwall' }
          : testCase.tag === 'lullaby'
            ? { artist: 'Radiohead', title: 'Creep' }
            : testCase.tag === 'eight_bit'
              ? { artist: 'Nirvana', title: 'Smells Like Teen Spirit' }
              : { artist: 'Queen', title: 'Bohemian Rhapsody' };
      const breakdown = scoreTrackCandidate(proposal, testCase.candidate);
      expect(breakdown.junkVariants, testCase.label).toContain(testCase.tag);
      expect(breakdown.penalty, testCase.label).toBeCloseTo(0.6, 5);
      expect(breakdown.matched, testCase.label).toBe(false);
    }

    const requestedJunk = scoreTrackCandidate(
      { artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke Version)' },
      { artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke Version)' },
    );
    expect(requestedJunk.junkVariants).toContain('karaoke');
    expect(requestedJunk.penalty).toBeCloseTo(0.6, 5);
    expect(requestedJunk.score).toBeCloseTo(0.4, 5);
    expect(requestedJunk.matched).toBe(false);
  });

  it('CA-2: does not penalize legitimate songs containing false-friend words', () => {
    const falseFriends = [
      { artist: 'Oasis', title: 'Live Forever' },
      { artist: 'Wings', title: 'Live and Let Die' },
      { artist: 'The Strokes', title: 'Under Cover of Darkness' },
      { artist: 'Tenacious D', title: 'Tribute' },
    ];

    for (const track of falseFriends) {
      const breakdown = scoreTrackCandidate(track, track);
      expect(breakdown.junkVariants).toEqual([]);
      expect(breakdown.unexpectedVariants).toEqual([]);
      expect(breakdown.missingRequestedVariants).toEqual([]);
      expect(breakdown.penalty).toBe(0);
      expect(breakdown.score).toBe(1);
      expect(breakdown.matched).toBe(true);
    }
  });

  it('CA-2: penalizes unrequested conditional variants once by 0.30 and allows requested ones', () => {
    const unexpectedLive = scoreTrackCandidate(
      { artist: 'Eagles', title: 'Hotel California' },
      { artist: 'Eagles', title: 'Hotel California (Live)' },
    );
    expect(unexpectedLive.unexpectedVariants).toEqual(['live']);
    expect(unexpectedLive.missingRequestedVariants).toEqual([]);
    expect(unexpectedLive.penalty).toBeCloseTo(0.3, 5);
    expect(unexpectedLive.score).toBeCloseTo(0.7, 5);
    expect(unexpectedLive.matched).toBe(false);

    const multipleUnexpected = scoreTrackCandidate(
      { artist: 'Eric Clapton', title: 'Layla' },
      { artist: 'Eric Clapton', title: 'Layla (Live Acoustic)' },
    );
    expect(multipleUnexpected.unexpectedVariants).toEqual(['live', 'acoustic']);
    expect(multipleUnexpected.penalty).toBeCloseTo(0.3, 5);
    expect(multipleUnexpected.score).toBeCloseTo(0.7, 5);
    expect(multipleUnexpected.matched).toBe(false);

    const requestedMatch = scoreTrackCandidate(
      { artist: 'Eric Clapton', title: 'Layla (Acoustic)' },
      { artist: 'Eric Clapton', title: 'Layla (Acoustic)' },
    );
    expect(requestedMatch.unexpectedVariants).toEqual([]);
    expect(requestedMatch.missingRequestedVariants).toEqual([]);
    expect(requestedMatch.penalty).toBe(0);
    expect(requestedMatch.score).toBe(1);
    expect(requestedMatch.matched).toBe(true);

    const missingRequested = scoreTrackCandidate(
      { artist: 'Eric Clapton', title: 'Layla (Acoustic)' },
      { artist: 'Eric Clapton', title: 'Layla' },
    );
    expect(missingRequested.unexpectedVariants).toEqual([]);
    expect(missingRequested.missingRequestedVariants).toEqual(['acoustic']);
    expect(missingRequested.penalty).toBeCloseTo(0.1, 5);
    expect(missingRequested.score).toBeCloseTo(0.9, 5);
    expect(missingRequested.matched).toBe(true);
  });

  it('CA-2: clamps combined junk and conditional penalties so score stays within [0, 1]', () => {
    const breakdown = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'Completely Different', title: 'Get Lucky (Live Karaoke)' },
    );
    expect(breakdown.junkVariants).toContain('karaoke');
    expect(breakdown.unexpectedVariants).toContain('live');
    expect(breakdown.penalty).toBeCloseTo(0.9, 5);
    expect(breakdown.score).toBeGreaterThanOrEqual(0);
    expect(breakdown.score).toBeLessThanOrEqual(1);
    expect(breakdown.matched).toBe(false);
  });

  it('CA-2: returns score 0 and matched false for empty proposals or empty candidates', () => {
    expect(
      scoreTrackCandidate(
        { artist: '   ', title: 'Get Lucky' },
        { artist: 'Daft Punk', title: 'Get Lucky' },
      ),
    ).toMatchObject({ score: 0, matched: false });

    expect(
      scoreTrackCandidate(
        { artist: 'Daft Punk', title: '!!!' },
        { artist: 'Daft Punk', title: 'Get Lucky' },
      ),
    ).toMatchObject({ score: 0, matched: false });

    expect(
      scoreTrackCandidate(
        { artist: 'Daft Punk', title: 'Get Lucky' },
        { artist: '', title: 'Get Lucky' },
      ),
    ).toMatchObject({ score: 0, matched: false });

    expect(
      scoreTrackCandidate(
        { artist: 'Daft Punk', title: 'Get Lucky' },
        { artist: 'Daft Punk', title: '   ' },
      ),
    ).toMatchObject({ score: 0, matched: false });
  });

  it('CA-2: enforces minScore, minArtistScore, minTitleScore and sanitizes invalid options', () => {
    const wrongArtist = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'ZZ Top', title: 'Get Lucky' },
    );
    expect(wrongArtist.titleScore).toBe(1);
    expect(wrongArtist.artistScore).toBeLessThan(0.5);
    expect(wrongArtist.matched).toBe(false);

    const wrongTitle = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'Daft Punk', title: 'Around the World' },
    );
    expect(wrongTitle.artistScore).toBe(1);
    expect(wrongTitle.titleScore).toBeLessThan(0.55);
    expect(wrongTitle.matched).toBe(false);

    // Even with a permissive minScore, minArtistScore still blocks a mismatched artist
    const blockedByArtistFloor = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'ZZ Top', title: 'Get Lucky' },
      { minScore: 0.2, minArtistScore: 0.5, minTitleScore: 0.5 },
    );
    expect(blockedByArtistFloor.score).toBeGreaterThanOrEqual(0.2);
    expect(blockedByArtistFloor.matched).toBe(false);

    const invalidOptionsList = [
      { minScore: Number.NaN, minArtistScore: Number.NaN, minTitleScore: Number.NaN },
      {
        minScore: Number.POSITIVE_INFINITY,
        minArtistScore: Number.POSITIVE_INFINITY,
        minTitleScore: Number.POSITIVE_INFINITY,
      },
      {
        minScore: Number.NEGATIVE_INFINITY,
        minArtistScore: Number.NEGATIVE_INFINITY,
        minTitleScore: Number.NEGATIVE_INFINITY,
      },
      { minScore: -0.5, minArtistScore: -0.5, minTitleScore: -0.5 },
      { minScore: 1.5, minArtistScore: 1.5, minTitleScore: 1.5 },
    ];

    for (const options of invalidOptionsList) {
      const perfect = scoreTrackCandidate(
        { artist: 'Daft Punk', title: 'Get Lucky' },
        { artist: 'Daft Punk', title: 'Get Lucky' },
        options,
      );
      expect(Number.isFinite(perfect.score)).toBe(true);
      expect(perfect.matched).toBe(true);

      const junk = scoreTrackCandidate(
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
        { artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke)' },
        options,
      );
      expect(junk.matched).toBe(false);
    }

    const poorWithNonFinite = scoreTrackCandidate(
      { artist: 'Daft Punk', title: 'Get Lucky' },
      { artist: 'Metallica', title: 'Master of Puppets' },
      { minScore: Number.NEGATIVE_INFINITY, minArtistScore: Number.NaN },
    );
    expect(poorWithNonFinite.matched).toBe(false);
  });

  it('CA-2: rejects artist false positives with extra tokens on identical titles', () => {
    const queenVsQueenLatifah = scoreTrackCandidate(
      { artist: 'Queen', title: 'Bohemian Rhapsody' },
      { artist: 'Queen Latifah', title: 'Bohemian Rhapsody' },
    );
    expect(queenVsQueenLatifah.matched).toBe(false);

    const princeVsPrinceRoyce = scoreTrackCandidate(
      { artist: 'Prince', title: 'Purple Rain' },
      { artist: 'Prince Royce', title: 'Purple Rain' },
    );
    expect(princeVsPrinceRoyce.matched).toBe(false);

    const reverseQueen = scoreTrackCandidate(
      { artist: 'Queen Latifah', title: 'U.N.I.T.Y.' },
      { artist: 'Queen', title: 'U.N.I.T.Y.' },
    );
    expect(reverseQueen.matched).toBe(false);

    const reversePrince = scoreTrackCandidate(
      { artist: 'Prince Royce', title: 'Darte un Beso' },
      { artist: 'Prince', title: 'Darte un Beso' },
    );
    expect(reversePrince.matched).toBe(false);

    expect(
      scoreTrackCandidate(
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
        { artist: 'Queen', title: 'Bohemian Rhapsody' },
      ).matched,
    ).toBe(true);
    expect(
      scoreTrackCandidate(
        { artist: 'Prince', title: 'Purple Rain' },
        { artist: 'Prince', title: 'Purple Rain' },
      ).matched,
    ).toBe(true);
  });
});

describe('selectBestTrackMatch', () => {
  it('CA-2: selects the studio version or benign remaster over every junk variant', () => {
    const junkVariants = [
      makeDeezerTrack({ deezerTrackId: '1', title: 'Bohemian Rhapsody (Karaoke Version)' }),
      makeDeezerTrack({ deezerTrackId: '2', title: 'Bohemian Rhapsody (Cover)' }),
      makeDeezerTrack({
        deezerTrackId: '3',
        artist: 'Queen Tribute Band',
        title: 'Bohemian Rhapsody',
      }),
      makeDeezerTrack({
        deezerTrackId: '4',
        title: 'Bohemian Rhapsody',
        album: 'Lullaby Renditions of Queen',
      }),
      makeDeezerTrack({ deezerTrackId: '5', title: 'Bohemian Rhapsody (8-Bit)' }),
    ];
    const studioRemaster = makeDeezerTrack({
      deezerTrackId: '6',
      artist: 'Queen',
      title: 'Bohemian Rhapsody (2011 Remaster)',
      previewUrl: null,
      coverUrl: null,
      rank: 100,
    });

    const result = selectBestTrackMatch({ artist: 'Queen', title: 'Bohemian Rhapsody' }, [
      ...junkVariants,
      studioRemaster,
    ]);

    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(studioRemaster);
    expect(result?.index).toBe(5);
    expect(result?.breakdown.matched).toBe(true);
    expect(result?.breakdown.score).toBe(1);
  });

  it('CA-2: prefers studio over unrequested conditional variants even when studio is later and lower quality', () => {
    const conditionalCandidates = [
      makeDeezerTrack({ deezerTrackId: '1', title: 'Dreams (Live)' }),
      makeDeezerTrack({ deezerTrackId: '2', title: 'Dreams (Acoustic)' }),
      makeDeezerTrack({ deezerTrackId: '3', title: 'Dreams (Remix)' }),
      makeDeezerTrack({ deezerTrackId: '4', title: 'Dreams (Instrumental)' }),
      makeDeezerTrack({ deezerTrackId: '5', title: 'Dreams (Sped Up)' }),
      makeDeezerTrack({ deezerTrackId: '6', title: 'Dreams (Slowed + Reverb)' }),
    ];
    const studio = makeDeezerTrack({
      deezerTrackId: '7',
      artist: 'Fleetwood Mac',
      title: 'Dreams',
      previewUrl: null,
      coverUrl: null,
      rank: 10,
    });

    const result = selectBestTrackMatch({ artist: 'Fleetwood Mac', title: 'Dreams' }, [
      ...conditionalCandidates.map((track) => ({ ...track, artist: 'Fleetwood Mac' })),
      studio,
    ]);

    expect(result).not.toBeNull();
    expect(result?.candidate.deezerTrackId).toBe('7');
    expect(result?.index).toBe(6);
  });

  it('CA-2: selects the explicitly requested conditional variant over the studio version', () => {
    const acousticProposal = selectBestTrackMatch(
      { artist: 'Eric Clapton', title: 'Layla (Acoustic)' },
      [
        { artist: 'Eric Clapton', title: 'Layla', previewUrl: 'https://example.com/studio.mp3' },
        { artist: 'Eric Clapton', title: 'Layla (Acoustic)', previewUrl: null },
      ],
    );
    expect(acousticProposal?.candidate.title).toBe('Layla (Acoustic)');
    expect(acousticProposal?.index).toBe(1);

    const unpluggedProposal = selectBestTrackMatch(
      { artist: 'Nirvana', title: 'About a Girl (MTV Unplugged)' },
      [
        { artist: 'Nirvana', title: 'About a Girl', previewUrl: 'https://example.com/studio.mp3' },
        { artist: 'Nirvana', title: 'About a Girl (Live)', previewUrl: null },
      ],
    );
    expect(unpluggedProposal?.candidate.title).toBe('About a Girl (Live)');
    expect(unpluggedProposal?.index).toBe(1);

    const remixProposal = selectBestTrackMatch(
      { artist: 'The Weeknd', title: 'Blinding Lights (Remix)' },
      [
        { artist: 'The Weeknd', title: 'Blinding Lights' },
        { artist: 'The Weeknd', title: 'Blinding Lights (Remix)' },
      ],
    );
    expect(remixProposal?.candidate.title).toBe('Blinding Lights (Remix)');
    expect(remixProposal?.index).toBe(1);
  });

  it('CA-2: returns null when only junk, low-confidence, empty proposal, or empty candidates are given', () => {
    expect(selectBestTrackMatch({ artist: 'Daft Punk', title: 'Get Lucky' }, [])).toBeNull();

    expect(
      selectBestTrackMatch({ artist: '', title: 'Get Lucky' }, [
        { artist: 'Daft Punk', title: 'Get Lucky' },
      ]),
    ).toBeNull();

    expect(
      selectBestTrackMatch({ artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke)' }, [
        { artist: 'Queen', title: 'Bohemian Rhapsody (Karaoke)' },
      ]),
    ).toBeNull();

    expect(
      selectBestTrackMatch({ artist: 'Daft Punk', title: 'Get Lucky' }, [
        { artist: 'Coldplay', title: 'Yellow' },
        { artist: 'Daft Punk', title: 'Harder Better Faster Stronger' },
        { artist: 'Someone Else', title: 'Get Lucky' },
      ]),
    ).toBeNull();
  });

  it('CA-2: breaks score ties by metadata quality and preserves earliest index on full ties', () => {
    const lowQuality = makeDeezerTrack({
      deezerTrackId: 'low',
      previewUrl: null,
      coverUrl: null,
      isrc: null,
      album: '',
      rank: 500,
    });
    const highQuality = makeDeezerTrack({
      deezerTrackId: 'high',
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/high.mp3',
      coverUrl: null,
      isrc: null,
      album: '',
      rank: 100,
    });

    const qualityWinner = selectBestTrackMatch({ artist: 'Daft Punk', title: 'Get Lucky' }, [
      lowQuality,
      highQuality,
    ]);
    expect(qualityWinner?.candidate.deezerTrackId).toBe('high');
    expect(qualityWinner?.index).toBe(1);

    const first = makeDeezerTrack({ deezerTrackId: 'first' });
    const second = makeDeezerTrack({ deezerTrackId: 'second' });
    const tieWinner = selectBestTrackMatch({ artist: 'Daft Punk', title: 'Get Lucky' }, [
      first,
      second,
    ]);
    expect(tieWinner?.candidate.deezerTrackId).toBe('first');
    expect(tieWinner?.index).toBe(0);
  });

  it('CA-2: supports minimal iTunes-like candidates without isrc or rank', () => {
    const candidates: ItunesLikeCandidate[] = [
      {
        trackId: 10,
        artist: 'The Strokes',
        title: 'Under Cover of Darkness (Karaoke)',
        previewUrl: 'https://audio-ssl.itunes.apple.com/karaoke.m4a',
      },
      {
        trackId: 20,
        artist: 'The Strokes',
        title: 'Under Cover of Darkness',
        previewUrl: 'https://audio-ssl.itunes.apple.com/real.m4a',
        coverUrl: 'https://is1-ssl.mzstatic.com/image/thumb/600x600.jpg',
      },
    ];

    const result = selectBestTrackMatch(
      { artist: 'Strokes', title: 'Under Cover of Darkness' },
      candidates,
    );

    expect(result).not.toBeNull();
    expect(result?.candidate.trackId).toBe(20);
    expect(result?.index).toBe(1);
    expect(result?.breakdown.junkVariants).toEqual([]);
  });

  it('CA-2: respects custom TrackMatchOptions thresholds', () => {
    const typoCandidate: TrackMatchCandidate = {
      artist: 'Radiohead',
      title: 'Paranoid Andorid',
    };

    expect(
      selectBestTrackMatch({ artist: 'Radiohead', title: 'Paranoid Android' }, [typoCandidate], {
        minScore: 0.99,
      }),
    ).toBeNull();

    expect(
      selectBestTrackMatch({ artist: 'Radiohead', title: 'Paranoid Android' }, [typoCandidate], {
        minScore: 0.75,
      }),
    ).not.toBeNull();
  });

  it('CA-2: rejects extra-token artist false positives and prefers the exact artist despite lower quality', () => {
    expect(
      selectBestTrackMatch({ artist: 'Queen', title: 'Bohemian Rhapsody' }, [
        makeDeezerTrack({
          deezerTrackId: 'latifah',
          artist: 'Queen Latifah',
          title: 'Bohemian Rhapsody',
        }),
      ]),
    ).toBeNull();

    expect(
      selectBestTrackMatch({ artist: 'Prince', title: 'Purple Rain' }, [
        makeDeezerTrack({
          deezerTrackId: 'royce',
          artist: 'Prince Royce',
          title: 'Purple Rain',
        }),
      ]),
    ).toBeNull();

    const exactArtist = makeDeezerTrack({
      deezerTrackId: 'queen-real',
      artist: 'Queen',
      title: 'Bohemian Rhapsody',
      previewUrl: null,
      coverUrl: null,
      rank: 10,
    });
    const result = selectBestTrackMatch({ artist: 'Queen', title: 'Bohemian Rhapsody' }, [
      makeDeezerTrack({
        deezerTrackId: 'latifah-hq',
        artist: 'Queen Latifah',
        title: 'Bohemian Rhapsody',
        rank: 999999,
      }),
      exactArtist,
    ]);
    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(exactArtist);
    expect(result?.index).toBe(1);
  });

  it('CA-1: prefers clean version over explicit for HUMBLE. when preferClean is true even if explicit has higher rank and is first', () => {
    const explicit = makeDeezerTrack({
      deezerTrackId: 'humble-explicit',
      isrc: 'USUM71703085',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      album: 'DAMN.',
      rank: 980000,
      explicit: true,
    });
    const clean = makeDeezerTrack({
      deezerTrackId: 'humble-clean',
      isrc: 'USUM71703086',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      album: 'DAMN.',
      rank: 620000,
      explicit: false,
    });

    const result = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [explicit, clean],
      { preferClean: true },
    );

    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(clean);
    expect(result?.index).toBe(1);
    expect(result?.candidate.explicit).toBe(false);
    expect(result?.breakdown.score).toBe(1);
  });

  it('CA-1: prefers clean collaborator match over higher-scoring explicit with previewUrl for Still D.R.E. when preferClean is true', () => {
    const explicit = makeDeezerTrack({
      deezerTrackId: 'still-dre-explicit',
      isrc: 'USIR19905121',
      artist: 'Dr. Dre',
      title: 'Still D.R.E.',
      album: '2001',
      rank: 950000,
      explicit: true,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/still-dre-explicit.mp3',
    });
    const clean = makeDeezerTrack({
      deezerTrackId: 'still-dre-clean',
      isrc: 'USIR19905122',
      artist: 'Dr. Dre & Snoop Dogg',
      title: 'Still D.R.E. (Clean)',
      album: '2001',
      rank: 420000,
      explicit: false,
      previewUrl: null,
    });

    const result = selectBestTrackMatch(
      { artist: 'Dr. Dre', title: 'Still D.R.E.' },
      [explicit, clean],
      { preferClean: true },
    );

    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(clean);
    expect(result?.index).toBe(1);
    expect(result?.candidate.explicit).toBe(false);
    expect(result?.breakdown.matched).toBe(true);
    expect(result?.breakdown.score).toBeLessThan(1);
  });

  it('CA-1: orders cleanliness tiers false > null/undefined > true when preferClean is true', () => {
    const explicit: TrackMatchCandidate = {
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      previewUrl: 'https://example.com/explicit.mp3',
      rank: 999999,
      explicit: true,
    };
    const unknownNull: TrackMatchCandidate = {
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      previewUrl: 'https://example.com/unknown.mp3',
      rank: 800000,
      explicit: null,
    };
    const unknownUndefined: TrackMatchCandidate = {
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      previewUrl: null,
      rank: 700000,
    };
    const clean: TrackMatchCandidate = {
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      previewUrl: null,
      rank: 100000,
      explicit: false,
    };

    const cleanVsNull = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [unknownNull, clean],
      { preferClean: true },
    );
    expect(cleanVsNull?.candidate).toBe(clean);
    expect(cleanVsNull?.index).toBe(1);

    const nullVsExplicit = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [explicit, unknownNull],
      { preferClean: true },
    );
    expect(nullVsExplicit?.candidate).toBe(unknownNull);
    expect(nullVsExplicit?.index).toBe(1);

    const undefinedVsExplicit = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [explicit, unknownUndefined],
      { preferClean: true },
    );
    expect(undefinedVsExplicit?.candidate).toBe(unknownUndefined);
    expect(undefinedVsExplicit?.index).toBe(1);

    const nullVsUndefined = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [unknownUndefined, unknownNull],
      { preferClean: true },
    );
    expect(nullVsUndefined?.candidate).toBe(unknownNull);
    expect(nullVsUndefined?.index).toBe(1);
  });

  it('CA-1: breaks ties among multiple valid clean candidates by score then metadata quality', () => {
    const cleanCollabWithPreview = makeDeezerTrack({
      deezerTrackId: 'clean-collab',
      artist: 'Dr. Dre & Snoop Dogg',
      title: 'Still D.R.E. (Clean)',
      explicit: false,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/clean-collab.mp3',
      rank: 900000,
    });
    const cleanExactNoPreview = makeDeezerTrack({
      deezerTrackId: 'clean-exact-no-preview',
      artist: 'Dr. Dre',
      title: 'Still D.R.E. (Clean)',
      explicit: false,
      previewUrl: null,
      rank: 100000,
    });
    const cleanExactWithPreview = makeDeezerTrack({
      deezerTrackId: 'clean-exact-preview',
      artist: 'Dr. Dre',
      title: 'Still D.R.E. (Clean Version)',
      explicit: false,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/clean-exact.mp3',
      rank: 200000,
    });

    const byScore = selectBestTrackMatch(
      { artist: 'Dr. Dre', title: 'Still D.R.E.' },
      [cleanCollabWithPreview, cleanExactNoPreview],
      { preferClean: true },
    );
    expect(byScore?.candidate).toBe(cleanExactNoPreview);
    expect(byScore?.index).toBe(1);

    const byQuality = selectBestTrackMatch(
      { artist: 'Dr. Dre', title: 'Still D.R.E.' },
      [cleanExactNoPreview, cleanExactWithPreview],
      { preferClean: true },
    );
    expect(byQuality?.candidate).toBe(cleanExactWithPreview);
    expect(byQuality?.index).toBe(1);
  });

  it('CA-2: returns the explicit candidate when it is the only valid match even with preferClean true', () => {
    const onlyExplicit = makeDeezerTrack({
      deezerTrackId: 'humble-only-explicit',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      explicit: true,
    });

    const result = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [onlyExplicit],
      { preferClean: true },
    );

    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(onlyExplicit);
    expect(result?.index).toBe(0);
    expect(result?.candidate.explicit).toBe(true);
    expect(result?.breakdown.matched).toBe(true);
  });

  it('CA-2: rejects clean junk or unrequested live variants and selects the legitimate explicit studio track', () => {
    const cleanKaraoke = makeDeezerTrack({
      deezerTrackId: 'clean-karaoke',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Karaoke Version)',
      explicit: false,
    });
    const cleanCover = makeDeezerTrack({
      deezerTrackId: 'clean-cover',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Piano Cover)',
      explicit: false,
    });
    const cleanLive = makeDeezerTrack({
      deezerTrackId: 'clean-live',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Live)',
      explicit: false,
    });
    const explicitStudio = makeDeezerTrack({
      deezerTrackId: 'explicit-studio',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      explicit: true,
    });

    const result = selectBestTrackMatch(
      { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
      [cleanKaraoke, cleanCover, cleanLive, explicitStudio],
      { preferClean: true },
    );

    expect(result).not.toBeNull();
    expect(result?.candidate).toBe(explicitStudio);
    expect(result?.index).toBe(3);
    expect(result?.candidate.explicit).toBe(true);
  });

  it('CA-3: preserves existing selection favoring higher rank/score/preview explicit tracks when preferClean is omitted or false', () => {
    const humbleExplicit = makeDeezerTrack({
      deezerTrackId: 'humble-explicit',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      rank: 980000,
      explicit: true,
    });
    const humbleClean = makeDeezerTrack({
      deezerTrackId: 'humble-clean',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      rank: 620000,
      explicit: false,
    });

    expect(
      selectBestTrackMatch({ artist: 'Kendrick Lamar', title: 'HUMBLE.' }, [
        humbleExplicit,
        humbleClean,
      ])?.candidate,
    ).toBe(humbleExplicit);
    expect(
      selectBestTrackMatch(
        { artist: 'Kendrick Lamar', title: 'HUMBLE.' },
        [humbleExplicit, humbleClean],
        { preferClean: false },
      )?.candidate,
    ).toBe(humbleExplicit);

    const stillDreExplicit = makeDeezerTrack({
      deezerTrackId: 'still-dre-explicit',
      artist: 'Dr. Dre',
      title: 'Still D.R.E.',
      rank: 950000,
      explicit: true,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/still-dre-explicit.mp3',
    });
    const stillDreClean = makeDeezerTrack({
      deezerTrackId: 'still-dre-clean',
      artist: 'Dr. Dre & Snoop Dogg',
      title: 'Still D.R.E. (Clean)',
      rank: 420000,
      explicit: false,
      previewUrl: null,
    });

    expect(
      selectBestTrackMatch({ artist: 'Dr. Dre', title: 'Still D.R.E.' }, [
        stillDreExplicit,
        stillDreClean,
      ])?.candidate,
    ).toBe(stillDreExplicit);
    expect(
      selectBestTrackMatch(
        { artist: 'Dr. Dre', title: 'Still D.R.E.' },
        [stillDreExplicit, stillDreClean],
        { preferClean: false },
      )?.candidate,
    ).toBe(stillDreExplicit);
  });
});

describe('deduplicateTracks', () => {
  it('CA-3: returns a new empty array when given an empty list', () => {
    const input: DeezerTrack[] = [];
    const result = deduplicateTracks(input);

    expect(result).toEqual([]);
    expect(result).not.toBe(input);
  });

  it('CA-3: deduplicates tracks sharing the same normalized isrc regardless of casing, hyphens, or spaces', () => {
    const first = makeDeezerTrack({
      deezerTrackId: '1',
      isrc: 'us-qx9-13-00108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: null,
      coverUrl: 'https://example.com/cover-1.jpg',
      rank: 100,
    });
    const unrelated = makeDeezerTrack({
      deezerTrackId: '2',
      isrc: 'GBAYE0601498',
      artist: 'Radiohead',
      title: 'Creep',
    });
    const duplicate = makeDeezerTrack({
      deezerTrackId: '3',
      isrc: ' USQX91300108 ',
      artist: 'Different Label Credit',
      title: 'Get Lucky (Album Edit)',
      previewUrl: 'https://example.com/preview-3.mp3',
      coverUrl: null,
      rank: 50,
    });

    const result = deduplicateTracks([first, unrelated, duplicate]);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(duplicate);
    expect(result[1]).toBe(unrelated);
  });

  it('CA-3: deduplicates tracks by normalized artist::title even when ISRCs differ (original vs remaster)', () => {
    const original = makeDeezerTrack({
      deezerTrackId: '10',
      isrc: 'GBUM71029604',
      artist: 'The Beatles',
      title: 'Come Together',
      previewUrl: null,
      rank: 400,
    });
    const other = makeDeezerTrack({
      deezerTrackId: '20',
      isrc: 'USAT21800001',
      artist: 'Oasis',
      title: 'Live Forever',
    });
    const remaster = makeDeezerTrack({
      deezerTrackId: '30',
      isrc: 'GBUM71900099',
      artist: 'Beatles (feat. Session Choir)',
      title: 'Come Together - 2009 Remaster',
      previewUrl: 'https://example.com/remaster.mp3',
      rank: 100,
    });

    const result = deduplicateTracks([original, other, remaster]);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(remaster);
    expect(result[1]).toBe(other);
  });

  it('CA-3: deduplicates pairs where one track has an isrc and the other has isrc: null without merging fields', () => {
    const withIsrcNoPreview = makeDeezerTrack({
      deezerTrackId: '1',
      isrc: 'GBUM71029604',
      artist: 'Queen',
      title: 'Bohemian Rhapsody',
      previewUrl: null,
      coverUrl: 'https://example.com/cover.jpg',
      album: 'A Night at the Opera',
      rank: 900,
    });
    const noIsrcWithPreview = makeDeezerTrack({
      deezerTrackId: '2',
      isrc: null,
      artist: 'Queen',
      title: 'Bohemian Rhapsody (Radio Edit)',
      previewUrl: 'https://example.com/preview.mp3',
      coverUrl: null,
      album: '',
      rank: 10,
    });

    const forward = deduplicateTracks([withIsrcNoPreview, noIsrcWithPreview]);
    expect(forward).toHaveLength(1);
    expect(forward[0]).toBe(noIsrcWithPreview);
    expect(forward[0]?.isrc).toBeNull();
    expect(forward[0]?.coverUrl).toBeNull();
    expect(forward[0]?.album).toBe('');

    const reverse = deduplicateTracks([noIsrcWithPreview, withIsrcNoPreview]);
    expect(reverse).toHaveLength(1);
    expect(reverse[0]).toBe(noIsrcWithPreview);
    expect(reverse[0]?.isrc).toBeNull();
    expect(reverse[0]?.deezerTrackId).toBe('2');
  });

  it('CA-3: consolidates transitive bridge duplicates into the earliest seen slot', () => {
    const slotZero = makeDeezerTrack({
      deezerTrackId: 'a',
      isrc: 'US-AAA-25-00001',
      artist: 'Artist A',
      title: 'Song One',
      previewUrl: null,
      coverUrl: null,
      rank: 10,
    });
    const middleUnrelated = makeDeezerTrack({
      deezerTrackId: 'x',
      isrc: 'USXXX2500003',
      artist: 'Unrelated Artist',
      title: 'Unrelated Song',
    });
    const slotTwo = makeDeezerTrack({
      deezerTrackId: 'b',
      isrc: 'USBBB2500002',
      artist: 'Artist B',
      title: 'Song Two',
      previewUrl: null,
      coverUrl: null,
      rank: 20,
    });
    const bridge = makeDeezerTrack({
      deezerTrackId: 'bridge',
      isrc: 'usaaa2500001',
      artist: 'Artist B',
      title: 'Song Two (Remastered)',
      previewUrl: null,
      coverUrl: null,
      rank: 30,
    });
    const followUp = makeDeezerTrack({
      deezerTrackId: 'follow',
      isrc: 'USBBB2500002',
      artist: 'Another Alias',
      title: 'Another Title',
      previewUrl: 'https://example.com/follow.mp3',
      coverUrl: null,
      rank: 5,
    });

    const result = deduplicateTracks([slotZero, middleUnrelated, slotTwo, bridge, followUp]);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(followUp);
    expect(result[1]).toBe(middleUnrelated);

    // When the earliest slot already has the highest quality, it remains winner after bridge consolidation
    const bestSlotZero = makeDeezerTrack({
      deezerTrackId: 'best-a',
      isrc: 'USAAA2500001',
      artist: 'Artist A',
      title: 'Song One',
      previewUrl: 'https://example.com/best.mp3',
      coverUrl: 'https://example.com/best.jpg',
      rank: 999,
    });
    const weakerBridge = makeDeezerTrack({
      deezerTrackId: 'weak-bridge',
      isrc: 'USAAA2500001',
      artist: 'Artist B',
      title: 'Song Two',
      previewUrl: null,
      coverUrl: null,
      rank: 1,
    });
    const tiedFollowUp = makeDeezerTrack({
      deezerTrackId: 'late-b',
      isrc: 'USBBB2500002',
      artist: 'Artist C',
      title: 'Song Three',
      previewUrl: 'https://example.com/late.mp3',
      coverUrl: 'https://example.com/late.jpg',
      rank: 999,
    });

    const keepEarliest = deduplicateTracks([
      bestSlotZero,
      middleUnrelated,
      slotTwo,
      weakerBridge,
      tiedFollowUp,
    ]);
    expect(keepEarliest).toHaveLength(2);
    expect(keepEarliest[0]).toBe(bestSlotZero);
    expect(keepEarliest[1]).toBe(middleUnrelated);
  });

  it('CA-3: chooses the single winner by strict quality priority and preserves first seen on ties', () => {
    const base = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
    };

    const previewWinner = makeDeezerTrack({
      ...base,
      deezerTrackId: 'preview-win',
      previewUrl: 'https://example.com/p.mp3',
      coverUrl: null,
      isrc: null,
      album: '',
      rank: 0,
    });
    const noPreview = makeDeezerTrack({
      ...base,
      deezerTrackId: 'no-preview',
      previewUrl: null,
      coverUrl: 'https://example.com/c.jpg',
      album: 'RAM',
      rank: 9999,
    });
    expect(deduplicateTracks([noPreview, previewWinner])).toEqual([previewWinner]);

    const coverWinner = makeDeezerTrack({
      ...base,
      deezerTrackId: 'cover-win',
      previewUrl: null,
      coverUrl: 'https://example.com/c.jpg',
      isrc: null,
      album: '',
      rank: 0,
    });
    const noCover = makeDeezerTrack({
      ...base,
      deezerTrackId: 'no-cover',
      previewUrl: null,
      coverUrl: '   ',
      album: 'RAM',
      rank: 9999,
    });
    expect(deduplicateTracks([noCover, coverWinner])).toEqual([coverWinner]);

    const isrcWinner = makeDeezerTrack({
      ...base,
      deezerTrackId: 'isrc-win',
      previewUrl: null,
      coverUrl: null,
      isrc: 'USQX91300108',
      album: '',
      rank: 0,
    });
    const noIsrc = makeDeezerTrack({
      ...base,
      deezerTrackId: 'no-isrc',
      previewUrl: null,
      coverUrl: null,
      isrc: null,
      album: 'RAM',
      rank: 9999,
    });
    expect(deduplicateTracks([noIsrc, isrcWinner])).toEqual([isrcWinner]);

    const albumWinner = makeDeezerTrack({
      ...base,
      deezerTrackId: 'album-win',
      previewUrl: null,
      coverUrl: null,
      album: 'Random Access Memories',
      rank: 0,
    });
    const noAlbum = makeDeezerTrack({
      ...base,
      deezerTrackId: 'no-album',
      previewUrl: null,
      coverUrl: null,
      album: '  ',
      rank: 9999,
    });
    expect(deduplicateTracks([noAlbum, albumWinner])).toEqual([albumWinner]);

    const firstTie = makeDeezerTrack({
      ...base,
      deezerTrackId: 'tie-1',
      previewUrl: 'https://example.com/1.mp3',
      rank: 500,
    });
    const secondTie = makeDeezerTrack({
      ...base,
      deezerTrackId: 'tie-2',
      previewUrl: 'https://example.com/2.mp3',
      rank: 500,
    });
    const tieResult = deduplicateTracks([firstTie, secondTie]);
    expect(tieResult).toHaveLength(1);
    expect(tieResult[0]).toBe(firstTie);
  });

  it('CA-3: supports popularityRank and sanitizes negative or non-finite ranks to 0', () => {
    const low: DeduplicableTrack = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      popularityRank: 100,
    };
    const high: DeduplicableTrack = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      popularityRank: 800,
    };
    const nanRank: DeduplicableTrack = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      popularityRank: Number.NaN,
    };
    const negRank: DeduplicableTrack = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      popularityRank: -500,
    };
    const infRank: DeduplicableTrack = {
      isrc: 'USQX91300108',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      popularityRank: Number.POSITIVE_INFINITY,
    };

    expect(deduplicateTracks([low, high])).toEqual([high]);

    const invalidFirst = deduplicateTracks([nanRank, negRank, infRank]);
    expect(invalidFirst).toHaveLength(1);
    expect(invalidFirst[0]).toBe(nanRank);

    const positiveBeatsInvalid = deduplicateTracks([nanRank, infRank, low]);
    expect(positiveBeatsInvalid).toHaveLength(1);
    expect(positiveBeatsInvalid[0]).toBe(low);
  });

  it('CA-3: preserves tracks without isrc or valid fallback key without merging them together', () => {
    const blankArtist = makeDeezerTrack({
      deezerTrackId: '1',
      isrc: null,
      artist: '   ',
      title: 'Mystery',
    });
    const blankTitle = makeDeezerTrack({
      deezerTrackId: '2',
      isrc: null,
      artist: 'Someone',
      title: '!!!',
    });
    const validIsrcBlankArtist = makeDeezerTrack({
      deezerTrackId: '3',
      isrc: 'US1234567890',
      artist: '',
      title: '',
      previewUrl: null,
    });
    const sameIsrcBlankArtistBetter = makeDeezerTrack({
      deezerTrackId: '4',
      isrc: 'us-1234-56-7890',
      artist: '',
      title: '',
      previewUrl: 'https://example.com/p.mp3',
    });

    const result = deduplicateTracks([
      blankArtist,
      blankTitle,
      validIsrcBlankArtist,
      sameIsrcBlankArtistBetter,
    ]);

    expect(result).toHaveLength(3);
    expect(result[0]).toBe(blankArtist);
    expect(result[1]).toBe(blankTitle);
    expect(result[2]).toBe(sameIsrcBlankArtistBetter);
  });

  it('CA-3: does not mutate the input array or any track object', () => {
    const first = Object.freeze(
      makeDeezerTrack({
        deezerTrackId: '1',
        previewUrl: null,
        rank: 10,
      }),
    );
    const second = Object.freeze(
      makeDeezerTrack({
        deezerTrackId: '2',
        previewUrl: 'https://example.com/better.mp3',
        rank: 20,
      }),
    );
    const input = Object.freeze([first, second]);

    const result = deduplicateTracks(input);

    expect(result).not.toBe(input);
    expect(result).toEqual([second]);
    expect(input).toEqual([first, second]);
  });

  it('CA-3: keeps studio and conditional variants separate when ISRCs differ or are null while merging same-variant duplicates', () => {
    const studio = makeDeezerTrack({
      deezerTrackId: 'studio',
      isrc: 'USSTU2500001',
      artist: 'Eagles',
      title: 'Hotel California',
      previewUrl: null,
      rank: 100,
    });
    const remaster = makeDeezerTrack({
      deezerTrackId: 'remaster',
      isrc: 'USREM2500002',
      artist: 'Eagles',
      title: 'Hotel California (2013 Remaster)',
      previewUrl: 'https://example.com/remaster.mp3',
      rank: 200,
    });
    const live = makeDeezerTrack({
      deezerTrackId: 'live',
      isrc: 'USLIV2500001',
      artist: 'Eagles',
      title: 'Hotel California (Live)',
      previewUrl: null,
      rank: 50,
    });
    const liveBetter = makeDeezerTrack({
      deezerTrackId: 'live-2',
      isrc: 'USLIV2500002',
      artist: 'Eagles',
      title: 'Hotel California - Live at the Forum',
      previewUrl: 'https://example.com/live.mp3',
      rank: 300,
    });
    const remix = makeDeezerTrack({
      deezerTrackId: 'remix',
      isrc: null,
      artist: 'Eagles',
      title: 'Hotel California (Remix)',
    });
    const acoustic = makeDeezerTrack({
      deezerTrackId: 'acoustic',
      isrc: 'USACO2500001',
      artist: 'Eagles',
      title: 'Hotel California (Acoustic)',
    });

    const result = deduplicateTracks([studio, live, remix, remaster, liveBetter, acoustic]);

    expect(result).toHaveLength(4);
    expect(result[0]).toBe(remaster);
    expect(result[1]).toBe(liveBetter);
    expect(result[2]).toBe(remix);
    expect(result[3]).toBe(acoustic);

    // Same ISRC still deduplicates even when variant tags differ
    const sameIsrcStudio = makeDeezerTrack({
      deezerTrackId: 'same-1',
      isrc: 'USSHR2500001',
      artist: 'Eagles',
      title: 'Hotel California',
      previewUrl: null,
    });
    const sameIsrcLive = makeDeezerTrack({
      deezerTrackId: 'same-2',
      isrc: 'us-shr-25-00001',
      artist: 'Eagles',
      title: 'Hotel California (Live)',
      previewUrl: 'https://example.com/shared.mp3',
    });
    expect(deduplicateTracks([sameIsrcStudio, sameIsrcLive])).toEqual([sameIsrcLive]);
  });

  it('CA-2: does not merge distinct tracks sharing repeated placeholder or invalid ISRCs', () => {
    const placeholders = ['N/A', 'UNKNOWN', 'NONE', '000000000000', 'US-123', 'USRC1760783X'];

    for (const marker of placeholders) {
      const trackA = makeDeezerTrack({
        deezerTrackId: `${marker}-1`,
        isrc: marker,
        artist: 'Artist Alpha',
        title: 'First Song',
      });
      const trackB = makeDeezerTrack({
        deezerTrackId: `${marker}-2`,
        isrc: marker.toLowerCase(),
        artist: 'Artist Beta',
        title: 'Second Song',
      });

      expect(groupTracksByIdentity([trackA, trackB]), marker).toEqual([[trackA], [trackB]]);
      expect(deduplicateTracks([trackA, trackB]), marker).toEqual([trackA, trackB]);
    }
  });

  it('CA-2: deduplicates real duplicates by valid ISO 3901 ISRC with separators while keeping invalid-ISRC tracks separate', () => {
    const original = makeDeezerTrack({
      deezerTrackId: 'real-1',
      isrc: 'us-rc1-76-07839',
      artist: 'Artist One',
      title: 'Track One',
      previewUrl: null,
    });
    const placeholderOne = makeDeezerTrack({
      deezerTrackId: 'placeholder-1',
      isrc: 'N/A',
      artist: 'Artist Two',
      title: 'Track Two',
    });
    const placeholderTwo = makeDeezerTrack({
      deezerTrackId: 'placeholder-2',
      isrc: 'n/a',
      artist: 'Artist Three',
      title: 'Track Three',
    });
    const duplicate = makeDeezerTrack({
      deezerTrackId: 'real-2',
      isrc: 'USRC17607839',
      artist: 'Alternate Credit',
      title: 'Track One (Edit)',
      previewUrl: 'https://example.com/preview-real.mp3',
    });

    const input = [original, placeholderOne, placeholderTwo, duplicate];
    expect(groupTracksByIdentity(input)).toEqual([
      [original, duplicate],
      [placeholderOne],
      [placeholderTwo],
    ]);
    expect(deduplicateTracks(input)).toEqual([duplicate, placeholderOne, placeholderTwo]);
  });

  it('CA-2: deduplicates real fallback-key duplicates even when both tracks carry different invalid placeholder ISRCs', () => {
    const first = makeDeezerTrack({
      deezerTrackId: 'fallback-1',
      isrc: 'UNKNOWN',
      artist: 'Daft Punk',
      title: 'Get Lucky',
      previewUrl: null,
    });
    const second = makeDeezerTrack({
      deezerTrackId: 'fallback-2',
      isrc: '000000000000',
      artist: 'daft punk',
      title: 'Get Lucky (Radio Edit)',
      previewUrl: 'https://example.com/get-lucky.mp3',
    });

    expect(groupTracksByIdentity([first, second])).toEqual([[first, second]]);
    expect(deduplicateTracks([first, second])).toEqual([second]);
  });

  it('CA-1: preserves the clean duplicate over a higher-quality explicit duplicate while keeping first-seen slot order when preferClean is true', () => {
    const explicit = makeDeezerTrack({
      deezerTrackId: 'humble-explicit',
      isrc: 'USUM71703085',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      rank: 980000,
      explicit: true,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/humble-explicit.mp3',
    });
    const unrelated = makeDeezerTrack({
      deezerTrackId: 'other',
      isrc: 'GBAYE0601498',
      artist: 'Radiohead',
      title: 'Creep',
      explicit: false,
    });
    const clean = makeDeezerTrack({
      deezerTrackId: 'humble-clean',
      isrc: 'USUM71703086',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      rank: 620000,
      explicit: false,
      previewUrl: null,
    });

    const options: TrackDeduplicateOptions = { preferClean: true };
    const result = deduplicateTracks([explicit, unrelated, clean], options);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(clean);
    expect(result[1]).toBe(unrelated);
  });

  it('CA-1: ranks deduplication cleanliness tiers false > null/undefined > true and breaks clean ties by quality', () => {
    const explicit: DeduplicableTrack = {
      isrc: 'USIR19905121',
      artist: 'Dr. Dre',
      title: 'Still D.R.E.',
      explicit: true,
      previewUrl: 'https://example.com/explicit.mp3',
      rank: 950000,
    };
    const unknown: DeduplicableTrack = {
      isrc: 'USIR19905123',
      artist: 'Dr. Dre',
      title: 'Still D.R.E. (Radio Edit)',
      explicit: null,
      previewUrl: 'https://example.com/unknown.mp3',
      rank: 800000,
    };
    const cleanNoPreview: DeduplicableTrack = {
      isrc: 'USIR19905122',
      artist: 'Dr. Dre',
      title: 'Still D.R.E. (Clean)',
      explicit: false,
      previewUrl: null,
      rank: 200000,
    };
    const cleanWithPreview: DeduplicableTrack = {
      isrc: 'USIR19905124',
      artist: 'Dr. Dre',
      title: 'Still D.R.E. (Clean Version)',
      explicit: false,
      previewUrl: 'https://example.com/clean.mp3',
      rank: 300000,
    };

    expect(deduplicateTracks([explicit, unknown], { preferClean: true })).toEqual([unknown]);
    expect(deduplicateTracks([unknown, cleanNoPreview], { preferClean: true })).toEqual([
      cleanNoPreview,
    ]);
    expect(
      deduplicateTracks([explicit, unknown, cleanNoPreview, cleanWithPreview], {
        preferClean: true,
      }),
    ).toEqual([cleanWithPreview]);
  });

  it('CA-3: keeps the higher-quality explicit duplicate when preferClean is omitted or false', () => {
    const explicit = makeDeezerTrack({
      deezerTrackId: 'humble-explicit',
      isrc: 'USUM71703085',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE.',
      rank: 980000,
      explicit: true,
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/humble-explicit.mp3',
    });
    const unrelated = makeDeezerTrack({
      deezerTrackId: 'other',
      isrc: 'GBAYE0601498',
      artist: 'Radiohead',
      title: 'Creep',
      explicit: false,
    });
    const clean = makeDeezerTrack({
      deezerTrackId: 'humble-clean',
      isrc: 'USUM71703086',
      artist: 'Kendrick Lamar',
      title: 'HUMBLE. (Clean)',
      rank: 620000,
      explicit: false,
      previewUrl: null,
    });

    expect(deduplicateTracks([explicit, unrelated, clean])).toEqual([explicit, unrelated]);
    expect(deduplicateTracks([explicit, unrelated, clean], { preferClean: false })).toEqual([
      explicit,
      unrelated,
    ]);
  });
});

describe('catalog barrel exports', () => {
  it('CA-4: re-exports the public matcher, normalizer, constants, and Deezer API from src/catalog/index.ts', () => {
    expect(catalog.DEFAULT_MIN_MATCH_SCORE).toBe(DEFAULT_MIN_MATCH_SCORE);
    expect(catalog.DEFAULT_MIN_ARTIST_SCORE).toBe(DEFAULT_MIN_ARTIST_SCORE);
    expect(catalog.DEFAULT_MIN_TITLE_SCORE).toBe(DEFAULT_MIN_TITLE_SCORE);
    expect(catalog.JUNK_VARIANT_TAGS).toBe(JUNK_VARIANT_TAGS);
    expect(catalog.CONDITIONAL_VARIANT_TAGS).toBe(CONDITIONAL_VARIANT_TAGS);

    expect(catalog.normalizeTrackText).toBe(normalizeTrackText);
    expect(catalog.normalizeArtist).toBe(normalizeArtist);
    expect(catalog.normalizeTitle).toBe(normalizeTitle);
    expect(catalog.normalizeIsrc).toBe(normalizeIsrc);
    expect(catalog.buildTrackFallbackKey).toBe(buildTrackFallbackKey);
    expect(catalog.extractTrackVariants).toBe(extractTrackVariants);

    expect(catalog.compareTrackQuality).toBe(compareTrackQuality);
    expect(catalog.scoreTrackCandidate).toBe(scoreTrackCandidate);
    expect(catalog.selectBestTrackMatch).toBe(selectBestTrackMatch);
    expect(catalog.deduplicateTracks).toBe(deduplicateTracks);

    expect(catalog.DeezerClient).toBe(DeezerClient);
    expect(catalog.parseDeezerSearchResponse).toBe(parseDeezerSearchResponse);
  });
});
