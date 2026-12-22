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
  return value
    .replace(/['’`´]/gu, '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{Diacritic}/gu, '')
    .normalize('NFC')
    .replace(/[øæœßłđðþ]/gu, (letter) => LATIN_FOLDS[letter] ?? letter)
    .replace(/&|\s+\+(?=\s)/gu, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const BRACKETS = /\([^()]*\)|\[[^[\]]*\]/gu;
const DASH = /\s+-\s+|[–—]/u;
const WITH_PHRASE = /^(?:me|you|us|him|her|them|it|or|the|a|an|my|your|our|his|their)\b/iu;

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
      return final && /^\p{Lu}/u.test(guest) && !WITH_PHRASE.test(guest) ? ' ' : block;
    })
    .replace(/\s+(?:feat(?:uring)?|ft)\b.*/iu, '');
}

export function normalizeArtist(artist: string): string {
  return (
    normalizeTrackText(stripCredits(artist, 'artist')).replace(/^(?:the )+/u, '') ||
    normalizeTrackText(artist)
  );
}

const REMASTER = /^(?:\d{4} )?(?:digital )?remaster(?:ed)?(?: \d{4})?(?: version| edition)?$/u;
const EDITION =
  /^(?:(?:deluxe|explicit|clean|mono|stereo)(?: version| edition)?|radio edit|(?:album|single|lp) version|original (?:mix|version)|bonus track|edit)$/u;

// Dentro de una etiqueta delimitada basta la palabra. En texto libre exigimos contexto.
const TAGS: Record<TrackVariantTag, RegExp> = {
  karaoke: /\b(?:karaoke|made famous by|in the style of)\b/u,
  tribute: /\btribute\b/u,
  cover: /\bcover\b/u,
  lullaby: /\blullaby\b/u,
  eight_bit: /\b8 ?bit\b/u,
  live: /\b(?:live|unplugged)\b/u,
  acoustic: /\bacoustic\b/u,
  remix: /\b(?:remix|(?:club|extended|vip) mix)\b/u,
  instrumental: /\binstrumental\b/u,
  sped_up: /\b(?:sped up|nightcore)\b/u,
  slowed: /\bslowed\b/u,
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
};

const VARIANT_PATTERNS = Object.values(TAGS);

function isEditionOrVariant(block: string): boolean {
  const text = normalizeTrackText(block);
  return (
    REMASTER.test(text) ||
    EDITION.test(text) ||
    VARIANT_PATTERNS.some((pattern) => pattern.test(text))
  );
}

export function normalizeTitle(title: string): string {
  const clean = stripCredits(title, 'title')
    .replace(BRACKETS, (block) => (isEditionOrVariant(block) ? ' ' : block))
    .split(DASH)
    .filter((part, index) => index === 0 || !isEditionOrVariant(part))
    .join(' ');
  return normalizeTrackText(clean) || normalizeTrackText(title);
}

export function normalizeIsrc(isrc: string | null | undefined): string | null {
  return isrc?.replace(/[\s-]/gu, '').toUpperCase() || null;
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
  const blocks = [...(input.title.match(BRACKETS) ?? []), ...input.title.split(DASH).slice(1)].map(
    normalizeTrackText,
  );
  const metadata = [input.artist ?? '', input.album ?? ''].map(normalizeTrackText);
  const inTitle = (tag: TrackVariantTag) =>
    PHRASES[tag].test(title) || blocks.some((block) => TAGS[tag].test(block));

  return {
    junk: JUNK_VARIANT_TAGS.filter(
      (tag) => inTitle(tag) || metadata.some((value) => TAGS[tag].test(value)),
    ),
    conditional: CONDITIONAL_VARIANT_TAGS.filter(inTitle),
  };
}
