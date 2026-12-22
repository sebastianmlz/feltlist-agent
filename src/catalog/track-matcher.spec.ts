import { describe, expect, it } from 'vitest';
import type { DeezerTrack } from './deezer.types';
import { compareTrackQuality, scoreTrackCandidate, selectBestTrackMatch } from './track-matcher';
import type { TrackMatchCandidate } from './track-matcher.types';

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
});
