import {
  CONDITIONAL_VARIANT_TAGS,
  JUNK_VARIANT_TAGS,
  type ExtractedTrackVariants,
  type TrackVariantTag,
} from './track-matcher.types';

const LATIN_FOLDS: Record<string, string> = {
  ø: 'o',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
};

export function normalizeTrackText(value: string): string {
  return (
    value
      .replace(/['’`´]/gu, '')
      .normalize('NFKD')
      .toLowerCase()
      // En otros alfabetos la marca distingue letras (が/か, й/и): solo se quita en latino y griego.
      .replace(/([\p{Script=Latin}\p{Script=Greek}])\p{M}+/gu, '$1')
      .replace(/(?<![\p{L}\p{M}])\p{M}+/gu, '')
      .normalize('NFC')
      .replace(/[øæœßłđðþ]/gu, (letter) => LATIN_FOLDS[letter] ?? letter)
      .replace(/&|\s+\+(?=\s)/gu, ' and ')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim()
  );
}

const BRACKETS = /\([^()]*\)|\[[^[\]]*\]/gu;
const DASH = /\s+-\s+|[–—]/u;
const WITH_PHRASE = /^(?:me|you|us|him|her|them|it|or|the|a|an|my|your|our|his|their)\b/iu;

function isWithGuest(guest: string): boolean {
  return /^\p{Lu}/u.test(guest) && !WITH_PHRASE.test(guest);
}

function stripCredits(value: string, field: 'artist' | 'title'): string {
  return value
    .replace(BRACKETS, (block: string, offset: number) => {
      const content = block.slice(1, -1).trim();
      if (/^(?:feat(?:uring)?|ft)\b/iu.test(content)) return ' ';
      const guest = /^with\s+(.+)$/iu.exec(content)?.[1];
      if (!guest) return block;
      if (field === 'artist') return ' ';
      // En títulos, conservar frases ambiguas y exigir un nombre propio al final.
      const final = !value.slice(offset + block.length).trim();
      return final && isWithGuest(guest) ? ' ' : block;
    })
    .replace(/\s+(?:feat(?:uring)?|ft)\b.*/iu, '');
}

export function normalizeArtist(artist: string): string {
  return (
    normalizeTrackText(stripCredits(artist, 'artist')).replace(/^(?:the )+/u, '') ||
    normalizeTrackText(artist)
  );
}

/** Nombres completos que integran un crédito como `Queen & David Bowie`. */
export function splitArtistMembers(artist: string): string[] {
  return stripCredits(artist, 'artist')
    .split(/[&+,]|\s(?:and|x)\s/iu)
    .map(normalizeArtist)
    .filter(Boolean);
}

export interface CreditedTrackInput {
  artist: string;
  title?: string;
}

export function normalizeArtistKey(name: string): string {
  return normalizeArtist(name) || name.trim().toLowerCase();
}

function hasOnlyEditionSuffix(suffix: string): boolean {
  const rest = suffix.replace(BRACKETS, (block) => (isEditionOrVariant(block) ? ' ' : block));
  const [base, ...editions] = rest.split(DASH);
  return !base?.trim() && editions.every(isEditionOrVariant);
}

function addGuests(keys: Set<string>, raw: string): void {
  const guests = raw.trim().replace(/[,;:]+$/u, '');
  keys.add(normalizeArtistKey(guests));
  const members = guests.split(/[&+,]|\s+(?:and|x|y)\s+/iu);
  if (members.length > 1) {
    for (const member of members) keys.add(normalizeArtistKey(member));
  }
}

function collectCredits(keys: Set<string>, value: string, field: 'artist' | 'title'): void {
  for (const match of value.matchAll(BRACKETS)) {
    const content = match[0].slice(1, -1).trim();
    const guests = /^(?:feat(?:uring)?|ft)(?:\.\s*|\s+)(.+)$/iu.exec(content)?.[1];
    if (guests) {
      addGuests(keys, guests);
      continue;
    }
    const withGuest = /^with\s+(.+)$/iu.exec(content)?.[1];
    if (!withGuest) continue;
    const suffix = value.slice(match.index + match[0].length);
    if (field === 'artist' || (isWithGuest(withGuest) && hasOnlyEditionSuffix(suffix))) {
      addGuests(keys, withGuest);
    }
  }

  // Mantener los límites de los bloques sin volver a interpretar su contenido en línea.
  const inline = /(?:^|\s)(?:feat(?:uring)?|ft)(?:\.\s*|\s+)([^()[\]]+)/giu;
  for (const [, guests = ''] of value.replace(BRACKETS, '()').matchAll(inline)) {
    addGuests(keys, field === 'title' ? (guests.split(DASH, 1)[0] ?? '') : guests);
  }
}

export function extractCreditedArtists({ artist, title }: CreditedTrackInput): string[] {
  const keys = new Set([normalizeArtistKey(artist), ...splitArtistMembers(artist)]);
  collectCredits(keys, artist, 'artist');
  if (title) collectCredits(keys, title, 'title');
  keys.delete('');
  return [...keys];
}

const REMASTER =
  /^(?:\d{4} )?(?:digital )?remaster(?:ed|izad[oa])?(?: \d{4})?(?: version| edition)?$/u;
// Deezer también publica el remaster sin paréntesis ni guion.
const INLINE_REMASTER = /\s+(?:remasterizad[oa](?:\s+\d{4})?|remaster(?:ed)?\s+\d{4})\s*$/iu;
// Deezer también escribe la versión en vivo sin delimitar: `Crimen En Vivo en Monterrey`.
const INLINE_LIVE =
  /(?<=[^\s–—-])\s+((?:(?:en|ao)\s+vivo|en\s+directo)(?:\s+en\s+[^()[\]]+)?|mtv\s+unplugged)\s*$/iu;
// `Live` / `Directo` sin delimitador es ambiguo (`Long Live`): solo cuenta con evidencia en el álbum.
const INLINE_AMBIGUOUS_LIVE = /(?<=[^\s–—-])\s+(live|directo)\s*$/iu;
// Subtítulos sin paréntesis ni guion, como `MALAMENTE Cap.1: Augurio` o `Título: Subtítulo`.
const UNDELIMITED_SUBTITLE = /\s*(?::|\bcap(?:[ií]tulo)?\.?\s*\d+\b).*$/iu;
const EDITION =
  /^(?:(?:deluxe|explicit|clean|mono|stereo)(?: version| edition)?|radio edit|(?:album|single|lp) version|original (?:mix|version)|bonus track|edit)$/u;

// Dentro de una etiqueta delimitada basta la palabra. En texto libre exigimos contexto.
const TAGS: Record<TrackVariantTag, RegExp> = {
  karaoke: /\b(?:karaoke|made famous by|in the style of)\b/u,
  tribute: /\btribute\b/u,
  cover: /\bcover\b/u,
  lullaby: /\blullaby\b/u,
  eight_bit: /\b8 ?bit\b/u,
  live: /\b(?:live|unplugged|(?:en|ao) vivo|en directo)\b|^directo$/u,
  acoustic: /\b(?:acoustic|acustic[oa])\b/u,
  remix: /\b(?:remix|(?:club|extended|vip) mix)\b/u,
  instrumental: /\binstrumental\b/u,
  sped_up: /\b(?:sped up|nightcore)\b/u,
  slowed: /\bslowed\b/u,
  demo: /\bdemo\b/u,
};

const PHRASES: Record<TrackVariantTag, RegExp> = {
  karaoke: TAGS.karaoke,
  tribute: /\btribute to\b/u,
  cover: /\b(?:cover version|piano cover)\b/u,
  lullaby: /\blullaby (?:version|renditions?)\b/u,
  eight_bit: TAGS.eight_bit,
  live: /\b(?:live (?:at|from|version)|mtv unplugged)\b/u,
  acoustic: /\bacoustic (?:version|session)\b/u,
  remix: TAGS.remix,
  instrumental: /\binstrumental version\b/u,
  sped_up: TAGS.sped_up,
  slowed: /\bslowed (?:and )?reverb\b/u,
  demo: /\bdemo version\b/u,
};

const VARIANT_PATTERNS = Object.values(TAGS);

function isEdition(block: string): boolean {
  const text = normalizeTrackText(block);
  return REMASTER.test(text) || EDITION.test(text);
}

function isEditionOrVariant(block: string): boolean {
  const text = normalizeTrackText(block);
  return isEdition(block) || VARIANT_PATTERNS.some((pattern) => pattern.test(text));
}

function delimitInlineLive(title: string): string {
  return title.replace(INLINE_LIVE, ' ($1)');
}

/** Título para buscar en otro catálogo: sin remaster ni edición, pero con la versión pedida. */
export function buildSearchTitle(title: string): string {
  const unbracketed = title.replace(BRACKETS, (block) => (isEdition(block) ? ' ' : block));
  const parts = unbracketed.split(DASH);
  const kept = parts.filter((part, index) => index === 0 || !isEdition(part));
  const clean = (kept.length === parts.length ? unbracketed : kept.join(' '))
    .replace(INLINE_REMASTER, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return clean || title.trim();
}

const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'];
const PART = /\b(?:part|pt) (\d+|[ivx]+)\b/gu;

function unifyParts(text: string): string {
  return text.replace(PART, (match, value: string) => {
    const number = ROMAN.indexOf(value) + 1 || Number(value);
    return number ? `part ${number}` : match;
  });
}

export function normalizeTitle(title: string): string {
  const clean = stripCredits(delimitInlineLive(title), 'title')
    .replace(INLINE_REMASTER, '')
    .replace(BRACKETS, (block) => (isEditionOrVariant(block) ? ' ' : block))
    .split(DASH)
    .filter((part, index) => index === 0 || !isEditionOrVariant(part))
    .join(' ');
  return unifyParts(normalizeTrackText(clean) || normalizeTrackText(title));
}

/** Título sin descriptores delimitados ni número de parte: `Hey Jude - 2015 Mix` → `hey jude`. */
export function normalizeCoreTitle(title: string): string {
  const undelimited = delimitInlineLive(title)
    .replace(BRACKETS, (block) => {
      const guest = /^with\s+(.+)$/iu.exec(block.slice(1, -1).trim())?.[1];
      return guest && WITH_PHRASE.test(guest) ? block : ' ';
    })
    .split(DASH)[0]!;
  const core = normalizeTitle(undelimited).replace(PART, '').replace(/^the /u, '').trim();
  return core || normalizeTitle(title);
}

const SEGMENT = /\b(?:intro|outro|interlude|prelude|reprise|skit|commentary)\b/u;

function undelimitedBase(rawTitle: string): string {
  return delimitInlineLive(rawTitle).replace(BRACKETS, ' ').split(DASH)[0]!;
}

export function hasUndelimitedSubtitle(rawTitle: string): boolean {
  const base = undelimitedBase(rawTitle);
  const match = UNDELIMITED_SUBTITLE.exec(base);
  return Boolean(match && base.slice(0, match.index).trim());
}

export function stripUndelimitedSubtitle(rawTitle: string): string {
  const base = undelimitedBase(rawTitle);
  const stripped = base.replace(UNDELIMITED_SUBTITLE, '').trim();
  return normalizeCoreTitle(stripped || rawTitle);
}

export function hasInlineAmbiguousLive(title: string, album?: string): boolean {
  if (!INLINE_AMBIGUOUS_LIVE.test(title) || !album) return false;
  const normalizedTitle = normalizeTrackText(title);
  const normalizedAlbum = normalizeTrackText(album);
  const selfTitled = normalizedAlbum.replace(/ (?:single|ep)$/u, '') === normalizedTitle;
  return !selfTitled && TAGS.live.test(normalizedAlbum);
}

export function stripInlineAmbiguousLive(title: string): string {
  return title.replace(INLINE_AMBIGUOUS_LIVE, '').trim();
}

function delimitedBlocks(rawTitle: string): string[] {
  const title = delimitInlineLive(rawTitle);
  const subtitle = UNDELIMITED_SUBTITLE.exec(undelimitedBase(rawTitle))?.[0];
  return [
    ...(title.match(BRACKETS) ?? []),
    ...title.split(DASH).slice(1),
    ...(subtitle ? [subtitle] : []),
  ].map(normalizeTrackText);
}

/** `Time (Reprise)` o `Easy On Me (Commentary)`: otra pista, no una edición de la canción. */
export function isTitleSegment(title: string): boolean {
  return delimitedBlocks(title).some((block) => SEGMENT.test(block));
}

export const ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;

export function isValidIsrc(value: string): boolean {
  return ISRC_PATTERN.test(value);
}

export function normalizeIsrc(isrc: string | null | undefined): string | null {
  if (typeof isrc !== 'string') return null;
  const normalized = isrc.replace(/[\s-]/gu, '').toUpperCase();
  return isValidIsrc(normalized) ? normalized : null;
}

export function buildTrackFallbackKey(artist: string, title: string): string | null {
  const artistKey = normalizeArtist(artist);
  const titleKey = normalizeTitle(title);
  if (!artistKey || !titleKey) return null;
  const { conditional } = extractTrackVariants({ title });
  return [artistKey, titleKey, ...conditional].join('::');
}

export function extractTrackVariants(input: {
  title: string;
  artist?: string;
  album?: string;
}): ExtractedTrackVariants {
  const title = normalizeTrackText(input.title);
  const blocks = delimitedBlocks(input.title);
  const album = normalizeTrackText(input.album ?? '');
  // Un álbum homónimo (`Lullaby - Single`) no aporta evidencia de que sea una versión junk.
  const selfTitled = album.replace(/ (?:single|ep)$/u, '') === title;
  const metadata = [normalizeTrackText(input.artist ?? ''), selfTitled ? '' : album];
  const inTitle = (tag: TrackVariantTag) =>
    PHRASES[tag].test(title) || blocks.some((block) => TAGS[tag].test(block));

  const conditional = CONDITIONAL_VARIANT_TAGS.filter(inTitle);
  if (!conditional.includes('live') && hasInlineAmbiguousLive(input.title, input.album)) {
    conditional.push('live');
  }

  return {
    junk: JUNK_VARIANT_TAGS.filter(
      (tag) => inTitle(tag) || metadata.some((value) => TAGS[tag].test(value)),
    ),
    conditional,
  };
}
