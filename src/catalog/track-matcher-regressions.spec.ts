import { describe, expect, it } from 'vitest';
import {
  deduplicateTracks,
  filterRequestedVersion,
  scoreTrackCandidate,
  selectBestTrackMatch,
} from './track-matcher';
import { extractTrackVariants, normalizeTitle, normalizeTrackText } from './track-normalizer';

type Pair = [artist: string, title: string, candidateArtist: string, candidateTitle: string];

function matches([artist, title, candidateArtist, candidateTitle]: Pair): boolean {
  return scoreTrackCandidate({ artist, title }, { artist: candidateArtist, title: candidateTitle })
    .matched;
}

describe('artist collaborators', () => {
  it.each<Pair>([
    ['Bob Marley', 'Three Little Birds', 'Bob Marley & The Wailers', 'Three Little Birds'],
    ['Bob Marley & The Wailers', 'Three Little Birds', 'Bob Marley', 'Three Little Birds'],
    ['Nick Cave', 'Red Right Hand', 'Nick Cave & The Bad Seeds', 'Red Right Hand'],
    ['Tom Petty', 'Free Fallin', 'Tom Petty and the Heartbreakers', "Free Fallin'"],
    ['Kendrick Lamar & SZA', 'All The Stars', 'Kendrick Lamar', 'All The Stars'],
    ['Queen & David Bowie', 'Under Pressure', 'Queen', 'Under Pressure (feat. David Bowie)'],
    ['David Bowie & Queen', 'Under Pressure', 'Queen', 'Under Pressure'],
    ['Daft Punk', 'Get Lucky', 'Daft Punk, Pharrell Williams & Nile Rodgers', 'Get Lucky'],
    ['Bad Bunny x Jhayco', 'Dákiti', 'Bad Bunny', 'DÁKITI'],
    ['Florence', 'Dog Days Are Over', 'Florence + The Machine', 'Dog Days Are Over'],
    ['Wisin y Yandel', 'Rakata', 'Wisin & Yandel', 'Rakata'],
    ["Guns N' Roses", 'Patience', 'Guns and Roses', 'Patience'],
  ])('CA-2: accepts %s - %s against %s - %s', (...pair) => {
    expect(matches(pair)).toBe(true);
  });

  it.each<Pair>([
    ['Queen', 'Bohemian Rhapsody', 'Queen Latifah', 'Bohemian Rhapsody'],
    ['Prince Royce', 'Darte un Beso', 'Prince', 'Darte un Beso'],
    ['Janet Jackson', 'Bad', 'Michael Jackson', 'Bad'],
    ['Queen & David Bowie', 'Under Pressure', 'Queen Latifah', 'Under Pressure'],
    ['Queen & David Bowie', 'Under Pressure', 'Queen & Adam Lambert', 'Under Pressure'],
  ])('CA-2: rejects %s - %s against %s - %s', (...pair) => {
    expect(matches(pair)).toBe(false);
  });

  it('CA-2: prefers the exact artist over a collaborator match', () => {
    const result = selectBestTrackMatch({ artist: 'Bob Marley', title: 'One Love' }, [
      { artist: 'Bob Marley & The Wailers', title: 'One Love', previewUrl: 'https://p/1' },
      { artist: 'Bob Marley', title: 'One Love' },
    ]);
    expect(result?.index).toBe(1);
  });
});

describe('titles by the same artist', () => {
  it.each<Pair>([
    ['Taylor Swift', 'Love Story', 'Taylor Swift', 'Lover'],
    ['Adele', 'Someone Like You', 'Adele', 'Someone Like Me'],
    ['Radiohead', 'No Surprises', 'Radiohead', 'No Surprise Song'],
    [
      'Pink Floyd',
      'Another Brick in the Wall, Pt. 2',
      'Pink Floyd',
      'Another Brick in the Wall, Pt. 1',
    ],
    [
      'Pink Floyd',
      'Another Brick in the Wall, Pt. 2',
      'Pink Floyd',
      'Another Brick in the Wall (Part I)',
    ],
    ['Beethoven', 'Symphony No. 5 in C Minor', 'Beethoven', 'Symphony No. 9 in C Minor'],
    ['Sam Smith', 'Stay', 'Sam Smith', 'Stay (With Me)'],
    ['Nirvana', 'Lithium', 'Nirvana', 'Lithium (Demo)'],
    ['Adele', 'Easy On Me', 'Adele', 'Easy On Me (Commentary)'],
    ['Pink Floyd', 'Time', 'Pink Floyd', 'Time - Reprise'],
    ['Pink Floyd', 'Time (Reprise)', 'Pink Floyd', 'Time'],
  ])('CA-2: rejects %s - %s against %s - %s', (...pair) => {
    expect(matches(pair)).toBe(false);
  });

  it.each<Pair>([
    [
      'Pink Floyd',
      'Another Brick in the Wall, Pt. 2',
      'Pink Floyd',
      'Another Brick in the Wall (Part II)',
    ],
    ['Pink Floyd', 'Another Brick in the Wall', 'Pink Floyd', 'Another Brick in the Wall, Pt. 2'],
    ['Taylor Swift', 'Love Story', 'Taylor Swift', "Love Story (Taylor's Version)"],
    [
      'Kendrick Lamar',
      'All The Stars',
      'Kendrick Lamar',
      'All The Stars (From "Black Panther: The Album")',
    ],
    ['The Beatles', 'Hey Jude', 'The Beatles', 'Hey Jude - 2015 Mix'],
    ['The Rolling Stones', 'Satisfaction', 'The Rolling Stones', "(I Can't Get No) Satisfaction"],
    ['Simon & Garfunkel', 'Sound of Silence', 'Simon & Garfunkel', 'The Sounds of Silence'],
    ['Journey', "Don't Stop Believing", 'Journey', "Don't Stop Believin'"],
    ['Metro Boomin', 'Creepin', 'Metro Boomin', "Creepin' (with 21 Savage)"],
    ['The Kid LAROI', 'Stay', 'The Kid LAROI', 'STAY (with Justin Bieber) (Radio Edit)'],
    ['Soda Stereo', 'De Musica Ligera', 'Soda Stereo', 'De Música Ligera Remasterizado 2007'],
    ['Pink Floyd', 'Breathe (Reprise)', 'Pink Floyd', 'Breathe - Reprise'],
    ['M83', 'Intro', 'M83', 'Intro (2021 Remaster)'],
    ['Ed Sheeran', '÷', 'Ed Sheeran', '÷'],
    ['!!!', 'Must Be the Moon', '!!!', 'Must Be the Moon'],
  ])('CA-2: accepts %s - %s against %s - %s', (...pair) => {
    expect(matches(pair)).toBe(true);
  });
});

describe('Spanish and Portuguese variants', () => {
  it.each(['En Vivo', 'Ao Vivo', 'En Directo', 'En Vivo en Buenos Aires'])(
    'CA-1: treats (%s) as live',
    (tag) => {
      const title = `De Música Ligera (${tag})`;
      expect(extractTrackVariants({ title }).conditional).toEqual(['live']);
      expect(normalizeTitle(title)).toBe('de musica ligera');
      expect(matches(['Soda Stereo', 'De Música Ligera', 'Soda Stereo', title])).toBe(false);
      expect(matches(['Soda Stereo', title, 'Soda Stereo', title])).toBe(true);
    },
  );

  it.each([
    ['Crimen', 'Crimen En Vivo en Monterrey'],
    ['Ojos Así', 'Ojos Así En Vivo'],
    ['Entre dos tierras', 'Entre dos tierras (Directo)'],
    ['19 Días y 500 Noches', '19 Días y 500 Noches En Directo'],
    ['En la Ciudad de la Furia', 'En la Ciudad de la Furia MTV Unplugged'],
  ])('CA-1: recognizes the live version of %s in %s', (studio, live) => {
    expect(extractTrackVariants({ title: live }).conditional).toEqual(['live']);
    expect(normalizeTitle(live)).toBe(normalizeTitle(studio));
    expect(matches(['Artist', `${studio} (En Vivo)`, 'Artist', live])).toBe(true);
    expect(matches(['Artist', studio, 'Artist', live])).toBe(false);
  });

  it.each(['En Vivo', 'Directo', 'Directo al Corazón', 'Vivo en Directo Contigo', 'Long Live'])(
    'CA-1: does not treat the song name %s as live',
    (title) => {
      expect(extractTrackVariants({ title }).conditional).toEqual([]);
    },
  );

  it('CA-1: treats (Acústico) and (Versión Acústica) as acoustic', () => {
    expect(extractTrackVariants({ title: 'Flaca (Acústico)' }).conditional).toEqual(['acoustic']);
    expect(extractTrackVariants({ title: 'Flaca - Versión Acústica' }).conditional).toEqual([
      'acoustic',
    ]);
  });

  it('CA-1: does not tag undelimited words as variants', () => {
    expect(extractTrackVariants({ title: 'Vivo en el Limbo' }).conditional).toEqual([]);
    expect(extractTrackVariants({ title: 'Demo de Amor' }).conditional).toEqual([]);
  });
});

describe('self-titled albums', () => {
  it.each([
    ['The Cure', 'Lullaby', 'Lullaby'],
    ['The Cure', 'Lullaby', 'Lullaby - Single'],
    ['Tenacious D', 'Tribute', 'Tribute EP'],
  ])('CA-2: accepts %s - %s from album %s', (artist, title, album) => {
    expect(scoreTrackCandidate({ artist, title }, { artist, title, album }).matched).toBe(true);
  });

  it('CA-2: still rejects junk albums', () => {
    const track = { artist: 'Radiohead', title: 'Creep' };
    for (const album of ['Lullaby Renditions of Radiohead', 'Creep (Karaoke)']) {
      expect(scoreTrackCandidate(track, { ...track, album }).matched).toBe(false);
    }
  });
});

describe('non-Latin letters', () => {
  it('CA-1: keeps marks that distinguish letters outside Latin and Greek', () => {
    expect(normalizeTrackText('ガール')).toBe('ガール');
    expect(normalizeTrackText('Цой')).toBe('цой');
    expect(normalizeTrackText('हिन्दी')).toBe('हिन्दी');
    expect(normalizeTrackText('Μαρία')).toBe('μαρια');
  });

  it('CA-1: does not leave invisible marks behind when removing emoji', () => {
    expect(normalizeTrackText('❤️')).toBe('');
    expect(normalizeTrackText('Love ❤️ Song')).toBe('love song');
  });
});

describe('deduplication keys', () => {
  it('CA-3: unifies part notation but keeps distinct parts and demos', () => {
    const track = (title: string) => ({ artist: 'Pink Floyd', isrc: null, title });
    expect(deduplicateTracks([track('Wall, Pt. 2'), track('Wall (Part II)')])).toHaveLength(1);
    expect(deduplicateTracks([track('Wall, Pt. 1'), track('Wall, Pt. 2')])).toHaveLength(2);
    expect(deduplicateTracks([track('Wall'), track('Wall (Demo)')])).toHaveLength(2);
  });
});

describe('combined live variants, album-backed live and undelimited subtitles (#66)', () => {
  it('CA-1: accepts Acoustic Live for a live/unplugged request and rejects it for studio', () => {
    expect(
      matches(['Eric Clapton', 'Layla (Unplugged)', 'Eric Clapton', 'Layla (Acoustic Live)']),
    ).toBe(true);
    expect(matches(['Eric Clapton', 'Layla (Live)', 'Eric Clapton', 'Layla (Acoustic Live)'])).toBe(
      true,
    );
    expect(matches(['Eric Clapton', 'Layla', 'Eric Clapton', 'Layla (Acoustic Live)'])).toBe(false);
    expect(matches(['Eric Clapton', 'Layla (Live)', 'Eric Clapton', 'Layla (Acoustic)'])).toBe(
      false,
    );
  });

  it('CA-2: recognizes undelimited Live/Directo only when album evidence supports it', () => {
    const liveProposal = { artist: 'Charly García', title: 'Demoliendo Hoteles (Unplugged)' };
    const studioProposal = { artist: 'Charly García', title: 'Demoliendo Hoteles' };
    const withLiveAlbum = {
      artist: 'Charly García',
      title: 'Demoliendo Hoteles Live',
      album: 'Unplugged',
    };
    const withoutLiveAlbum = {
      artist: 'Charly García',
      title: 'Demoliendo Hoteles Live',
      album: 'Piano Bar',
    };

    expect(extractTrackVariants(withLiveAlbum).conditional).toEqual(['live']);
    expect(extractTrackVariants(withoutLiveAlbum).conditional).toEqual([]);
    expect(scoreTrackCandidate(liveProposal, withLiveAlbum).matched).toBe(true);
    expect(scoreTrackCandidate(studioProposal, withLiveAlbum).matched).toBe(false);
    expect(filterRequestedVersion(liveProposal, [withLiveAlbum, withoutLiveAlbum])).toEqual([
      withLiveAlbum,
    ]);

    expect(
      scoreTrackCandidate(
        { artist: 'Héroes del Silencio', title: 'Entre dos tierras (En Directo)' },
        {
          artist: 'Héroes del Silencio',
          title: 'Entre dos tierras Directo',
          album: 'En Directo',
        },
      ).matched,
    ).toBe(true);

    expect(
      extractTrackVariants({ artist: 'Taylor Swift', title: 'Long Live', album: 'Speak Now' })
        .conditional,
    ).toEqual([]);
    expect(
      scoreTrackCandidate(
        { artist: 'Taylor Swift', title: 'Long Live' },
        { artist: 'Taylor Swift', title: 'Long Live', album: 'Speak Now' },
      ).matched,
    ).toBe(true);
  });

  it('CA-3: matches undelimited subtitles while still rejecting different songs and variants', () => {
    expect(matches(['ROSALÍA', 'MALAMENTE', 'ROSALÍA', 'MALAMENTE Cap.1: Augurio'])).toBe(true);
    expect(matches(['ROSALÍA', 'MALAMENTE Cap.1: Augurio', 'ROSALÍA', 'MALAMENTE'])).toBe(true);
    expect(
      matches(['ROSALÍA', 'PIENSO EN TU MIRÁ', 'ROSALÍA', 'PIENSO EN TU MIRÁ Cap.3: Celos']),
    ).toBe(true);

    expect(matches(['ROSALÍA', 'MALAMENTE', 'ROSALÍA', 'MALAMENTE Forever'])).toBe(false);
    expect(matches(['ROSALÍA', 'MALAMENTE', 'ROSALÍA', 'MALAMENTE: Live'])).toBe(false);
    expect(
      matches(['ROSALÍA', 'MALAMENTE Cap.1: Augurio', 'ROSALÍA', 'MALAMENTE Cap.2: Boda']),
    ).toBe(false);
    expect(matches(['Artist', 'Interlude: Dawn', 'Artist', 'Interlude: Dusk'])).toBe(false);
    expect(matches(['Pink Floyd', 'Time', 'Pink Floyd', 'Time: Reprise'])).toBe(false);
  });
});
