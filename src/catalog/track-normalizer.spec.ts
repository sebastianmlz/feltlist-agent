import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  CONDITIONAL_VARIANT_TAGS,
  DEFAULT_MIN_ARTIST_SCORE,
  DEFAULT_MIN_MATCH_SCORE,
  DEFAULT_MIN_TITLE_SCORE,
  JUNK_VARIANT_TAGS,
} from './track-matcher.types';
import type {
  ConditionalVariantTag,
  DeduplicableTrack,
  ExtractedTrackVariants,
  JunkVariantTag,
  TrackMatchCandidate,
  TrackMatchOptions,
  TrackMatchResult,
  TrackProposal,
  TrackScoreBreakdown,
  TrackVariantTag,
} from './track-matcher.types';
import {
  buildTrackFallbackKey,
  extractCreditedArtists,
  extractTrackVariants,
  ISRC_PATTERN,
  isValidIsrc,
  normalizeArtist,
  normalizeArtistKey,
  normalizeIsrc,
  normalizeTitle,
  normalizeTrackText,
  type CreditedTrackInput,
} from './track-normalizer';

describe('track-matcher.types', () => {
  it('CA-4: exposes documented threshold constants and variant tag lists', () => {
    expect(DEFAULT_MIN_MATCH_SCORE).toBe(0.75);
    expect(DEFAULT_MIN_ARTIST_SCORE).toBe(0.75);
    expect(DEFAULT_MIN_TITLE_SCORE).toBe(0.85);
    expect(JUNK_VARIANT_TAGS).toEqual(['karaoke', 'tribute', 'cover', 'lullaby', 'eight_bit']);
    expect(CONDITIONAL_VARIANT_TAGS).toEqual([
      'live',
      'acoustic',
      'remix',
      'instrumental',
      'sped_up',
      'slowed',
      'demo',
    ]);
  });

  it('CA-4: defines public matcher interfaces matching the design contract', () => {
    expectTypeOf<JunkVariantTag>().toEqualTypeOf<
      'karaoke' | 'tribute' | 'cover' | 'lullaby' | 'eight_bit'
    >();
    expectTypeOf<ConditionalVariantTag>().toEqualTypeOf<
      'live' | 'acoustic' | 'remix' | 'instrumental' | 'sped_up' | 'slowed' | 'demo'
    >();
    expectTypeOf<TrackVariantTag>().toEqualTypeOf<JunkVariantTag | ConditionalVariantTag>();

    const proposal: TrackProposal = { artist: 'Daft Punk', title: 'Get Lucky' };
    const candidate: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
      album: 'Random Access Memories',
      durationSec: 248,
      rank: 950000,
      popularityRank: 950000,
      previewUrl: null,
      coverUrl: null,
      isrc: 'USQX91300108',
    };
    const minimalItunesCandidate: TrackMatchCandidate = {
      artist: 'Daft Punk',
      title: 'Get Lucky',
    };
    const options: TrackMatchOptions = {
      minScore: 0.8,
      minArtistScore: 0.6,
      minTitleScore: 0.65,
    };
    const variants: ExtractedTrackVariants = { junk: [], conditional: [] };
    const breakdown: TrackScoreBreakdown = {
      artistScore: 1,
      titleScore: 1,
      penalty: 0,
      score: 1,
      matched: true,
      junkVariants: [],
      unexpectedVariants: [],
      missingRequestedVariants: [],
    };
    const matchResult: TrackMatchResult<TrackMatchCandidate> = {
      candidate,
      index: 0,
      breakdown,
    };
    const deduplicable: DeduplicableTrack = {
      isrc: null,
      artist: 'Daft Punk',
      title: 'Get Lucky',
    };

    expect(proposal.artist).toBe('Daft Punk');
    expect(minimalItunesCandidate.isrc).toBeUndefined();
    expect(options.minScore).toBe(0.8);
    expect(variants.junk).toEqual([]);
    expect(matchResult.index).toBe(0);
    expect(deduplicable.isrc).toBeNull();
  });
});

describe('normalizeTrackText', () => {
  it('CA-1: folds special Latin letters and strips Unicode diacritics consistently', () => {
    expect(normalizeTrackText('Sigur Rós')).toBe('sigur ros');
    expect(normalizeTrackText('Hoppípolla')).toBe('hoppipolla');
    expect(normalizeTrackText('Björk')).toBe('bjork');
    expect(normalizeTrackText('Röyksopp')).toBe('royksopp');
    expect(normalizeTrackText('MØ')).toBe('mo');
    expect(normalizeTrackText('Motörhead')).toBe('motorhead');
    expect(normalizeTrackText('Café Tacvba')).toBe('cafe tacvba');
    expect(normalizeTrackText('Straße')).toBe('strasse');
    expect(normalizeTrackText('Æon')).toBe('aeon');
    expect(normalizeTrackText('Cœur')).toBe('coeur');
    expect(normalizeTrackText('Łódź')).toBe('lodz');
    expect(normalizeTrackText('Đ')).toBe('d');
    expect(normalizeTrackText('ð')).toBe('d');
    expect(normalizeTrackText('þ')).toBe('th');

    const nfc = 'Café Tacvba';
    const nfd = nfc.normalize('NFD');
    expect(normalizeTrackText(nfd)).toBe(normalizeTrackText(nfc));
  });

  it('CA-1: preserves non-Latin Unicode scripts', () => {
    expect(normalizeTrackText('宇多田ヒカル')).toBe('宇多田ヒカル');
    expect(normalizeTrackText('Кино')).toBe('кино');
    expect(normalizeTrackText('방탄소년단')).toBe('방탄소년단');
    expect(normalizeTrackText('فيروز')).toBe('فيروز');
  });

  it('CA-1: normalizes punctuation, apostrophes, and conjunctions', () => {
    expect(normalizeTrackText('alt-J')).toBe('alt j');
    expect(normalizeTrackText('AC/DC')).toBe('ac dc');
    expect(normalizeTrackText("Don't")).toBe('dont');
    expect(normalizeTrackText('Don’t')).toBe('dont');
    expect(normalizeTrackText('Don`t')).toBe('dont');
    expect(normalizeTrackText('Don´t')).toBe('dont');
    expect(normalizeTrackText('Simon & Garfunkel')).toBe('simon and garfunkel');
    expect(normalizeTrackText('Simon and Garfunkel')).toBe('simon and garfunkel');
    expect(normalizeTrackText('Florence + The Machine')).toBe('florence and the machine');
    expect(normalizeTrackText('  Hello,   World!!  ')).toBe('hello world');
  });

  it('CA-1: returns empty string for blank or punctuation-only input and is idempotent', () => {
    expect(normalizeTrackText('')).toBe('');
    expect(normalizeTrackText('   ')).toBe('');
    expect(normalizeTrackText('...---!!!')).toBe('');

    const samples = ['Sigur Rós', 'Florence + The Machine', "Don't Stop!", '宇多田ヒカル'];
    for (const sample of samples) {
      const once = normalizeTrackText(sample);
      expect(normalizeTrackText(once)).toBe(once);
    }
  });
});

describe('normalizeArtist', () => {
  it('CA-1: removes leading "The" prefix without emptying short names', () => {
    expect(normalizeArtist('The Beatles')).toBe('beatles');
    expect(normalizeArtist('The Strokes')).toBe('strokes');
    expect(normalizeArtist('The The')).toBe('the');
    expect(normalizeArtist('The')).toBe('the');
  });

  it('CA-1: removes collaboration credits while keeping "With" in band names', () => {
    expect(normalizeArtist('Gorillaz (feat. Del the Funky Homosapien)')).toBe('gorillaz');
    expect(normalizeArtist('Mark Ronson [ft. Bruno Mars]')).toBe('mark ronson');
    expect(normalizeArtist('David Guetta (with Sia)')).toBe('david guetta');
    expect(normalizeArtist('David Guetta (With Sia)')).toBe('david guetta');
    expect(normalizeArtist('Daft Punk feat. Pharrell Williams')).toBe('daft punk');
    expect(normalizeArtist('Calvin Harris ft. Rihanna')).toBe('calvin harris');
    expect(normalizeArtist('Drake featuring Future')).toBe('drake');
    expect(normalizeArtist('Sleeping With Sirens')).toBe('sleeping with sirens');
  });

  it('CA-1: applies Unicode/punctuation normalization and never empties tag-only values', () => {
    expect(normalizeArtist('Sigur Rós')).toBe('sigur ros');
    expect(normalizeArtist('MØ')).toBe('mo');
    expect(normalizeArtist('Simon & Garfunkel')).toBe(normalizeArtist('Simon and Garfunkel'));
    expect(normalizeArtist('Florence + The Machine')).toBe('florence and the machine');
    expect(normalizeArtist('alt-J')).toBe('alt j');
    expect(normalizeArtist('AC/DC')).toBe('ac dc');
    expect(normalizeArtist('(feat. Someone)')).toBe('feat someone');
    expect(normalizeArtist('   ')).toBe('');
  });

  it('CA-1: is idempotent across representative artist names', () => {
    const samples = [
      'The Beatles',
      'The The',
      'Daft Punk feat. Pharrell Williams',
      'Sleeping With Sirens',
      'Röyksopp',
      'Кино',
    ];
    for (const sample of samples) {
      const once = normalizeArtist(sample);
      expect(normalizeArtist(once)).toBe(once);
    }
  });
});

describe('normalizeTitle', () => {
  it('CA-1: removes collaboration credits in parentheses, brackets, and inline', () => {
    expect(normalizeTitle('One Dance (feat. Wizkid & Kyla)')).toBe('one dance');
    expect(normalizeTitle('Umbrella [ft. Jay-Z]')).toBe('umbrella');
    expect(normalizeTitle('Get Lucky feat. Pharrell Williams')).toBe('get lucky');
    expect(normalizeTitle('Stay (with Justin Bieber)')).toBe('stay');
    expect(normalizeTitle('No Role Modelz featuring J. Cole')).toBe('no role modelz');
  });

  it('CA-1: removes benign edition tags', () => {
    expect(normalizeTitle('Bohemian Rhapsody (2011 Remaster)')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Come Together - Remastered 2009')).toBe('come together');
    expect(normalizeTitle('Get Lucky (Radio Edit)')).toBe('get lucky');
    expect(normalizeTitle('Dreams (Album Version)')).toBe('dreams');
    expect(normalizeTitle('Creep (Single Version)')).toBe('creep');
    expect(normalizeTitle('Strobe (Original Mix)')).toBe('strobe');
    expect(normalizeTitle('Yellow (Deluxe Edition)')).toBe('yellow');
    expect(normalizeTitle('Midnight City (Bonus Track)')).toBe('midnight city');
    expect(normalizeTitle('Nights (Explicit)')).toBe('nights');
    expect(normalizeTitle('Nights (Clean)')).toBe('nights');
    expect(normalizeTitle('Help! (Mono)')).toBe('help');
    expect(normalizeTitle('Help! (Stereo)')).toBe('help');
    expect(normalizeTitle('Time (LP Version)')).toBe('time');
  });

  it('CA-1: strips benign edition tags with optional digital, version, or edition modifiers', () => {
    expect(normalizeTitle('Bohemian Rhapsody (2011 Digital Remaster)')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Bohemian Rhapsody (Digital Remaster)')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Come Together - Remastered Version')).toBe('come together');
    expect(normalizeTitle('Come Together - 2009 Remastered Edition')).toBe('come together');
    expect(normalizeTitle('Nights (Explicit Version)')).toBe('nights');
    expect(normalizeTitle('Nights (Clean Version)')).toBe('nights');
    expect(normalizeTitle('Yellow (Deluxe Version)')).toBe('yellow');
    expect(normalizeTitle('Digital Love')).toBe('digital love');
    expect(normalizeTitle('Song (Version 2)')).toBe('song version 2');
  });

  it('CA-1: protects legitimate (With ...) blocks in song titles', () => {
    expect(normalizeTitle('Stay (With Me)')).toBe('stay with me');
    expect(normalizeTitle('Dance (With You)')).toBe('dance with you');
    expect(normalizeTitle('One (With Us)')).toBe('one with us');
    expect(normalizeTitle('Love (With Or Without You)')).toBe('love with or without you');
    expect(normalizeTitle('(With Or Without You)')).toBe('with or without you');
    expect(normalizeTitle('Run (With The Devil)')).toBe('run with the devil');
    expect(normalizeTitle('Stay (With Me) (Radio Edit)')).toBe('stay with me');
  });

  it('CA-1: removes variant suffixes from parentheses, brackets, and dashes', () => {
    expect(normalizeTitle('Hotel California (Live)')).toBe('hotel california');
    expect(normalizeTitle('About a Girl (MTV Unplugged)')).toBe('about a girl');
    expect(normalizeTitle('Layla (Acoustic)')).toBe('layla');
    expect(normalizeTitle('Blinding Lights (Remix)')).toBe('blinding lights');
    expect(normalizeTitle('Strobe (Club Mix)')).toBe('strobe');
    expect(normalizeTitle('Strobe [Extended Mix]')).toBe('strobe');
    expect(normalizeTitle('Strobe (VIP Mix)')).toBe('strobe');
    expect(normalizeTitle('Dreams - Instrumental')).toBe('dreams');
    expect(normalizeTitle('Sweater Weather (Sped Up)')).toBe('sweater weather');
    expect(normalizeTitle('Sweater Weather - Slowed + Reverb')).toBe('sweater weather');
    expect(normalizeTitle('Bohemian Rhapsody (Karaoke Version)')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Wonderwall (Cover)')).toBe('wonderwall');
    expect(normalizeTitle('Bohemian Rhapsody (Tribute)')).toBe('bohemian rhapsody');
    expect(normalizeTitle('Creep (Lullaby Version)')).toBe('creep');
    expect(normalizeTitle('Zelda Theme (8-Bit)')).toBe('zelda theme');
  });

  it('CA-1: preserves legitimate words and never empties tag-only titles', () => {
    expect(normalizeTitle('Live Forever')).toBe('live forever');
    expect(normalizeTitle('Live and Let Die')).toBe('live and let die');
    expect(normalizeTitle('Under Cover of Darkness')).toBe('under cover of darkness');
    expect(normalizeTitle('Undercover Martyn')).toBe('undercover martyn');
    expect(normalizeTitle('Tribute')).toBe('tribute');

    expect(normalizeTitle('Remastered')).toBe('remastered');
    expect(normalizeTitle('(Radio Edit)')).toBe('radio edit');
    expect(normalizeTitle('(Deluxe Edition)')).toBe('deluxe edition');
    expect(normalizeTitle('(Explicit)')).toBe('explicit');
    expect(normalizeTitle('(Clean)')).toBe('clean');
    expect(normalizeTitle('(Live)')).toBe('live');
    expect(normalizeTitle('   ')).toBe('');
  });

  it('CA-1: normalizes Unicode, apostrophes, non-Latin scripts, and is idempotent', () => {
    expect(normalizeTitle('Hoppípolla')).toBe('hoppipolla');
    expect(normalizeTitle("Don't Stop Me Now")).toBe(normalizeTitle('Don’t Stop Me Now'));
    expect(normalizeTitle('宇多田ヒカル')).toBe('宇多田ヒカル');

    const samples = [
      'Bohemian Rhapsody (2011 Remaster)',
      'About a Girl (MTV Unplugged)',
      'Under Cover of Darkness',
      'Tribute',
      "Don't Stop Me Now (Radio Edit)",
    ];
    for (const sample of samples) {
      const once = normalizeTitle(sample);
      expect(normalizeTitle(once)).toBe(once);
    }
  });
});

describe('normalizeIsrc', () => {
  it('CA-1: strips spaces and hyphens and uppercases valid ISRCs', () => {
    expect(normalizeIsrc('us-rc1-76-07839')).toBe('USRC17607839');
    expect(normalizeIsrc(' USRC17607839 ')).toBe('USRC17607839');
    expect(normalizeIsrc('USRC17607839')).toBe('USRC17607839');
    expect(normalizeIsrc('gb duw 00-00059')).toBe('GBDUW0000059');
  });

  it('CA-1: returns null for empty, whitespace, hyphen-only, null, or undefined ISRCs', () => {
    expect(normalizeIsrc('')).toBeNull();
    expect(normalizeIsrc('   ')).toBeNull();
    expect(normalizeIsrc('---')).toBeNull();
    expect(normalizeIsrc(null)).toBeNull();
    expect(normalizeIsrc(undefined)).toBeNull();
  });

  it('CA-2: exports ISO 3901 ISRC_PATTERN and isValidIsrc matching canonical 12-character codes', () => {
    expect(ISRC_PATTERN).toEqual(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/);

    const validCodes = [
      'USRC17607839',
      'GBDUW0000059',
      'FRZ010900010',
      'USQX91300108',
      'ZZTST2500001',
    ];
    for (const code of validCodes) {
      expect(ISRC_PATTERN.test(code), code).toBe(true);
      expect(isValidIsrc(code), code).toBe(true);
    }

    const invalidCodes = [
      '',
      'usrc17607839',
      'US-RC1-76-07839',
      'GB DUW 00 00059',
      'N/A',
      'UNKNOWN',
      'NONE',
      '000000000000',
      'US-123',
      'USRC1760783X',
      'USRC1A607839',
      '12RC17607839',
      'USRC1760783900',
    ];
    for (const code of invalidCodes) {
      expect(ISRC_PATTERN.test(code), code).toBe(false);
      expect(isValidIsrc(code), code).toBe(false);
    }
  });

  it('CA-2: normalizes valid ISO 3901 ISRCs with lowercase, spaces, or hyphens to canonical uppercase', () => {
    expect(normalizeIsrc('us-rc1-76-07839')).toBe('USRC17607839');
    expect(normalizeIsrc('GB DUW 00 00059')).toBe('GBDUW0000059');
    expect(normalizeIsrc('  gb-duw 00-00059  ')).toBe('GBDUW0000059');
    expect(normalizeIsrc('frz010900010')).toBe('FRZ010900010');
  });

  it('CA-2: returns null for placeholder and invalid ISO 3901 ISRCs', () => {
    const invalidInputs: Array<string | null | undefined> = [
      'N/A',
      'n/a',
      'UNKNOWN',
      'unknown',
      'NONE',
      'null',
      '000000000000',
      'US-123',
      'USRC1760783X',
      '12RC17607839',
      'USRC1A607839',
      'USRC1760783900',
      'US_RC1_76_07839',
      '---',
      '   ',
      '',
      null,
      undefined,
    ];

    for (const input of invalidInputs) {
      expect(normalizeIsrc(input), String(input)).toBeNull();
    }
  });
});

describe('buildTrackFallbackKey', () => {
  it('CA-1: builds canonical artist::title keys across formatting variants', () => {
    expect(buildTrackFallbackKey('The Beatles', 'Come Together - Remastered 2009')).toBe(
      'beatles::come together',
    );
    expect(buildTrackFallbackKey('Sigur Rós', 'Hoppípolla')).toBe('sigur ros::hoppipolla');
    expect(buildTrackFallbackKey('Daft Punk feat. Pharrell', 'Get Lucky (Radio Edit)')).toBe(
      'daft punk::get lucky',
    );
    expect(buildTrackFallbackKey('beatles', 'come together (2019 remaster)')).toBe(
      buildTrackFallbackKey('The Beatles', 'Come Together'),
    );
  });

  it('CA-1: appends conditional variants to fallback keys while keeping benign remasters on the studio key', () => {
    expect(buildTrackFallbackKey('Eagles', 'Hotel California')).toBe('eagles::hotel california');
    expect(buildTrackFallbackKey('Eagles', 'Hotel California (2013 Remaster)')).toBe(
      'eagles::hotel california',
    );
    expect(buildTrackFallbackKey('Eagles', 'Hotel California (Live)')).toBe(
      'eagles::hotel california::live',
    );
    expect(buildTrackFallbackKey('Eagles', 'Hotel California (Live) (2013 Remaster)')).toBe(
      'eagles::hotel california::live',
    );
    expect(buildTrackFallbackKey('Eric Clapton', 'Layla (Acoustic)')).toBe(
      'eric clapton::layla::acoustic',
    );
    expect(buildTrackFallbackKey('The Weeknd', 'Blinding Lights (Remix)')).toBe(
      'weeknd::blinding lights::remix',
    );
    expect(buildTrackFallbackKey('Fleetwood Mac', 'Dreams - Instrumental')).toBe(
      'fleetwood mac::dreams::instrumental',
    );
    expect(buildTrackFallbackKey('The Neighbourhood', 'Sweater Weather (Sped Up)')).toBe(
      'neighbourhood::sweater weather::sped_up',
    );
    expect(buildTrackFallbackKey('The Neighbourhood', 'Sweater Weather - Slowed + Reverb')).toBe(
      'neighbourhood::sweater weather::slowed',
    );
    expect(buildTrackFallbackKey('Oasis', 'Live Forever')).toBe('oasis::live forever');

    const liveAcoustic = buildTrackFallbackKey('Eric Clapton', 'Layla (Live Acoustic)');
    const acousticLive = buildTrackFallbackKey('Eric Clapton', 'Layla (Acoustic Live)');
    expect(liveAcoustic).toBe(acousticLive);
    expect(liveAcoustic).toMatch(/^eric clapton::layla::.+$/);
    expect(liveAcoustic).toContain('live');
    expect(liveAcoustic).toContain('acoustic');
    expect(liveAcoustic).not.toBe(buildTrackFallbackKey('Eric Clapton', 'Layla (Live)'));
    expect(liveAcoustic).not.toBe(buildTrackFallbackKey('Eric Clapton', 'Layla (Acoustic)'));
    expect(liveAcoustic).not.toBe(buildTrackFallbackKey('Eric Clapton', 'Layla'));
  });

  it('CA-1: returns null when normalized artist or title is empty', () => {
    expect(buildTrackFallbackKey('', 'Come Together')).toBeNull();
    expect(buildTrackFallbackKey('   ', 'Come Together')).toBeNull();
    expect(buildTrackFallbackKey('The Beatles', '')).toBeNull();
    expect(buildTrackFallbackKey('The Beatles', '!!!')).toBeNull();
    expect(buildTrackFallbackKey('', '')).toBeNull();
  });
});

describe('extractTrackVariants', () => {
  it('CA-1: returns empty lists for clean studio tracks', () => {
    expect(
      extractTrackVariants({
        artist: 'Daft Punk',
        title: 'Get Lucky (Radio Edit)',
        album: 'Random Access Memories',
      }),
    ).toEqual({ junk: [], conditional: [] });
  });

  it('CA-1: detects junk variants in title, artist, and album', () => {
    expect(extractTrackVariants({ title: 'Bohemian Rhapsody (Karaoke Version)' }).junk).toContain(
      'karaoke',
    );
    expect(
      extractTrackVariants({ title: 'Bohemian Rhapsody', album: 'Karaoke Hits' }).junk,
    ).toContain('karaoke');
    expect(extractTrackVariants({ title: 'Wonderwall (Made Famous By Oasis)' }).junk).toContain(
      'karaoke',
    );
    expect(extractTrackVariants({ title: 'Wonderwall (In the Style of Oasis)' }).junk).toContain(
      'karaoke',
    );

    expect(extractTrackVariants({ title: 'Bohemian Rhapsody (Tribute)' }).junk).toContain(
      'tribute',
    );
    expect(extractTrackVariants({ title: 'Tribute to Queen' }).junk).toContain('tribute');
    expect(
      extractTrackVariants({ title: 'Bohemian Rhapsody', artist: 'Queen Tribute Band' }).junk,
    ).toContain('tribute');
    expect(
      extractTrackVariants({ title: 'Come As You Are', album: 'A Tribute to Nirvana' }).junk,
    ).toContain('tribute');

    expect(extractTrackVariants({ title: 'Wonderwall (Cover)' }).junk).toContain('cover');
    expect(extractTrackVariants({ title: 'Wonderwall (Cover Version)' }).junk).toContain('cover');
    expect(extractTrackVariants({ title: 'Wonderwall (Piano Cover)' }).junk).toContain('cover');
    expect(extractTrackVariants({ title: 'Wonderwall', artist: 'Cover Band' }).junk).toContain(
      'cover',
    );
    expect(extractTrackVariants({ title: 'Wonderwall', album: 'Cover Classics' }).junk).toContain(
      'cover',
    );

    expect(extractTrackVariants({ title: 'Creep (Lullaby Version)' }).junk).toContain('lullaby');
    expect(
      extractTrackVariants({
        title: 'Creep',
        album: 'Lullaby Renditions of Radiohead',
      }).junk,
    ).toContain('lullaby');

    expect(extractTrackVariants({ title: 'Smells Like Teen Spirit (8-Bit)' }).junk).toContain(
      'eight_bit',
    );
    expect(extractTrackVariants({ title: 'Smells Like Teen Spirit (8bit)' }).junk).toContain(
      'eight_bit',
    );
  });

  it('CA-1: detects conditional variants in title only', () => {
    expect(extractTrackVariants({ title: 'Hotel California (Live)' }).conditional).toContain(
      'live',
    );
    expect(
      extractTrackVariants({ title: 'We Will Rock You - Live at Wembley' }).conditional,
    ).toContain('live');
    expect(extractTrackVariants({ title: 'About a Girl (MTV Unplugged)' }).conditional).toContain(
      'live',
    );
    expect(extractTrackVariants({ title: 'Layla (Acoustic)' }).conditional).toContain('acoustic');
    expect(extractTrackVariants({ title: 'Blinding Lights (Remix)' }).conditional).toContain(
      'remix',
    );
    expect(extractTrackVariants({ title: 'Strobe (Club Mix)' }).conditional).toContain('remix');
    expect(extractTrackVariants({ title: 'Strobe (Extended Mix)' }).conditional).toContain('remix');
    expect(extractTrackVariants({ title: 'Strobe (VIP Mix)' }).conditional).toContain('remix');
    expect(extractTrackVariants({ title: 'Dreams (Instrumental)' }).conditional).toContain(
      'instrumental',
    );
    expect(extractTrackVariants({ title: 'Sweater Weather (Sped Up)' }).conditional).toContain(
      'sped_up',
    );
    expect(extractTrackVariants({ title: 'Sweater Weather (Nightcore)' }).conditional).toContain(
      'sped_up',
    );
    expect(
      extractTrackVariants({ title: 'Sweater Weather (Slowed + Reverb)' }).conditional,
    ).toContain('slowed');

    expect(
      extractTrackVariants({
        title: 'We Will Rock You',
        artist: 'Queen',
        album: 'Live at Wembley',
      }).conditional,
    ).toEqual([]);
  });

  it('CA-1: deduplicates repeated tags and avoids false positives on legitimate songs', () => {
    const repeated = extractTrackVariants({
      title: 'Song (Karaoke Version)',
      artist: 'Karaoke Band',
      album: 'Karaoke Hits',
    });
    expect(repeated.junk).toEqual(['karaoke']);

    const combined = extractTrackVariants({
      title: 'Layla (Live Acoustic)',
    });
    expect(combined.conditional).toContain('live');
    expect(combined.conditional).toContain('acoustic');

    const legitimateTracks = [
      { artist: 'Oasis', title: 'Live Forever' },
      { artist: 'Wings', title: 'Live and Let Die' },
      { artist: 'The Strokes', title: 'Under Cover of Darkness' },
      { artist: 'Two Door Cinema Club', title: 'Undercover Martyn' },
      { artist: 'Tenacious D', title: 'Tribute' },
      { artist: 'Sleeping With Sirens', title: 'If You Can’t Hang' },
    ];
    for (const track of legitimateTracks) {
      expect(extractTrackVariants(track)).toEqual({ junk: [], conditional: [] });
    }
  });
});

describe('normalizeArtistKey', () => {
  it('CA-1: normalizes casing, accents, and leading "The" while preserving punctuation-only names', () => {
    expect(normalizeArtistKey('The Beatles')).toBe('beatles');
    expect(normalizeArtistKey('The Weeknd')).toBe('weeknd');
    expect(normalizeArtistKey('The')).toBe('the');
    expect(normalizeArtistKey('Sigur Rós')).toBe('sigur ros');
    expect(normalizeArtistKey('Sofía')).toBe('sofia');
    expect(normalizeArtistKey('Rosalía')).toBe('rosalia');
    expect(normalizeArtistKey('!!!')).toBe('!!!');
    expect(normalizeArtistKey('  !!!  ')).toBe('!!!');
    expect(normalizeArtistKey('')).toBe('');
    expect(normalizeArtistKey('   ')).toBe('');
  });
});

describe('extractCreditedArtists', () => {
  it('CA-1: accepts CreditedTrackInput with optional title and extracts explicit credits from title', () => {
    const withoutTitle: CreditedTrackInput = { artist: 'Alba' };
    expect(extractCreditedArtists(withoutTitle)).toEqual(['alba']);

    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz (feat. Bruno)' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz (ft. Bruno)' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz [ft. Bruno]' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz feat. Bruno' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz featuring Bruno' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(
      extractCreditedArtists({ artist: 'Alba', title: 'Luz (feat. Bruno) - 2020 Remaster' }),
    ).toEqual(['alba', 'bruno']);
    expect(
      extractCreditedArtists({ artist: 'Alba', title: 'Luz feat. Bruno (Radio Edit)' }),
    ).toEqual(['alba', 'bruno']);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz feat. Bruno - Remix' })).toEqual([
      'alba',
      'bruno',
    ]);
    expect(
      extractCreditedArtists({ artist: 'Kendrick Lamar', title: 'All The Stars (with SZA)' }),
    ).toEqual(['kendrick lamar', 'sza']);
  });

  it('CA-1: extracts multiple guests and strips accents across delimiters in title', () => {
    const sofiaAndBruno = extractCreditedArtists({
      artist: 'Alba',
      title: 'Luz (feat. Sofía & Bruno)',
    });
    expect(sofiaAndBruno).toContain('alba');
    expect(sofiaAndBruno).toContain('sofia');
    expect(sofiaAndBruno).toContain('bruno');
    expect(sofiaAndBruno).toContain('sofia and bruno');

    const threeGuests = extractCreditedArtists({
      artist: 'Alba',
      title: 'Luz (ft. Bruno, Carla & Diego)',
    });
    expect(threeGuests).toContain('alba');
    expect(threeGuests).toContain('bruno');
    expect(threeGuests).toContain('carla');
    expect(threeGuests).toContain('diego');

    const spanishConjunction = extractCreditedArtists({
      artist: 'Alba',
      title: 'Luz (feat. Rosalía y Bad Bunny)',
    });
    expect(spanishConjunction).toContain('alba');
    expect(spanishConjunction).toContain('rosalia');
    expect(spanishConjunction).toContain('bad bunny');

    const xDelimiter = extractCreditedArtists({
      artist: 'Alba',
      title: 'Luz [feat. Bruno x Carla]',
    });
    expect(xDelimiter).toContain('alba');
    expect(xDelimiter).toContain('bruno');
    expect(xDelimiter).toContain('carla');
  });

  it('CA-1: ignores non-credit mentions and prevents substring false positives in title', () => {
    const falsePositives = [
      'Canción para Bruno',
      'Bruno',
      'Walking with Bruno',
      'Me & Bruno',
      'Defeat Bruno',
      'Left Bruno',
      'Soft Bruno',
      'Feature Bruno',
      'Stay (With Me)',
      'Love (With Or Without You)',
      'Dance (With You)',
    ];

    for (const title of falsePositives) {
      expect(extractCreditedArtists({ artist: 'Alba', title })).toEqual(['alba']);
    }

    const brunoMars = extractCreditedArtists({
      artist: 'Alba',
      title: 'Luz (feat. Bruno Mars)',
    });
    expect(brunoMars).toEqual(['alba', 'bruno mars']);
    expect(brunoMars).not.toContain('bruno');
  });

  it('CA-1: continues extracting credits, collaborations, commas, and punctuation-only names from artist', () => {
    expect(extractCreditedArtists({ artist: 'Future & Drake' })).toContain('future');
    expect(extractCreditedArtists({ artist: 'Future & Drake' })).toContain('drake');
    expect(extractCreditedArtists({ artist: 'Future feat. Drake' })).toContain('drake');
    expect(extractCreditedArtists({ artist: 'Future (ft. Drake)' })).toContain('drake');
    expect(extractCreditedArtists({ artist: 'Future (with Drake)' })).toContain('drake');
    expect(
      extractCreditedArtists({ artist: 'Metro Boomin [featuring Drake & Travis Scott]' }),
    ).toEqual(expect.arrayContaining(['metro boomin', 'drake', 'travis scott']));
    expect(extractCreditedArtists({ artist: 'Tyler, The Creator' })).toContain('tyler the creator');
    expect(extractCreditedArtists({ artist: '!!!' })).toEqual(['!!!']);
    expect(extractCreditedArtists({ artist: 'Alba', title: 'Luz (feat. Alba)' })).toEqual(['alba']);
  });
});
