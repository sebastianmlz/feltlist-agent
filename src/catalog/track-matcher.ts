import {
  DEFAULT_MIN_ARTIST_SCORE,
  DEFAULT_MIN_MATCH_SCORE,
  DEFAULT_MIN_TITLE_SCORE,
  type DeduplicableTrack,
  type TrackDeduplicateOptions,
  type TrackMatchCandidate,
  type TrackMatchOptions,
  type TrackMatchResult,
  type TrackProposal,
  type TrackScoreBreakdown,
} from './track-matcher.types';
import {
  buildTrackFallbackKey,
  extractTrackVariants,
  hasInlineAmbiguousLive,
  hasUndelimitedSubtitle,
  isTitleSegment,
  normalizeArtist,
  normalizeCoreTitle,
  normalizeIsrc,
  normalizeTitle,
  splitArtistMembers,
  stripInlineAmbiguousLive,
  stripUndelimitedSubtitle,
} from './track-normalizer';

const SCORE_EPSILON = 1e-9;
// Por debajo de 1 para que siempre gane la coincidencia exacta.
const COLLABORATOR_SCORE = 0.9;
const CORE_TITLE_SCORE = 0.85;

function presence(value: string | null | undefined): number {
  return value?.trim() ? 1 : 0;
}

function effectiveRank(track: TrackMatchCandidate): number {
  const rank = track.rank ?? track.popularityRank ?? 0;
  return Number.isFinite(rank) && rank > 0 ? rank : 0;
}

export function compareTrackQuality(a: TrackMatchCandidate, b: TrackMatchCandidate): number {
  return (
    presence(a.previewUrl) - presence(b.previewUrl) ||
    presence(a.coverUrl) - presence(b.coverUrl) ||
    presence(normalizeIsrc(a.isrc)) - presence(normalizeIsrc(b.isrc)) ||
    presence(a.album) - presence(b.album) ||
    effectiveRank(a) - effectiveRank(b)
  );
}

function cleanlinessTier(track: TrackMatchCandidate): number {
  if (track.explicit === false) return 2;
  if (track.explicit === true) return 0;
  return 1;
}

function compareCandidates(
  a: TrackMatchCandidate,
  b: TrackMatchCandidate,
  preferClean: boolean | undefined,
  scoreDifference: number,
): number {
  if (preferClean === true) {
    const tierDifference = cleanlinessTier(a) - cleanlinessTier(b);
    if (tierDifference !== 0) return tierDifference;
  }
  if (Math.abs(scoreDifference) > SCORE_EPSILON) return scoreDifference;
  return compareTrackQuality(a, b);
}

function levenshteinSimilarity(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  // Se reutiliza una fila, guardando la diagonal antes de sobrescribir cada celda.
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const char of left) {
    let diagonal = row[0]!;
    row[0] = diagonal + 1;
    for (let j = 1; j <= right.length; j++) {
      const above = row[j]!;
      const substitution = diagonal + (char === right[j - 1] ? 0 : 1);
      row[j] = Math.min(above + 1, row[j - 1]! + 1, substitution);
      diagonal = above;
    }
  }
  return 1 - row[right.length]! / Math.max(left.length, right.length);
}

function similarity(a: string, b: string, field: 'artist' | 'title'): number {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const compactA = a.replaceAll(' ', '');
  const compactB = b.replaceAll(' ', '');
  if (compactA === compactB) return 1;

  const tokensA = new Set(a.split(' '));
  const tokensB = new Set(b.split(' '));
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) shared++;
  }
  const dice = (2 * shared) / (tokensA.size + tokensB.size);
  if (dice === 1) return 1;
  // Si un nombre está contenido en otro, ponderamos Dice por la cobertura del más largo.
  if (field === 'artist' && shared === Math.min(tokensA.size, tokensB.size)) {
    return dice * (shared / Math.max(tokensA.size, tokensB.size));
  }
  const spaced = levenshteinSimilarity(a, b);
  if (compactA === a && compactB === b) return spaced;
  return Math.max(dice, spaced, levenshteinSimilarity(compactA, compactB));
}

/** Los nombres de solo símbolos (`÷`, `!!!`) se comparan tal cual. */
function normalizePair(
  a: string,
  b: string,
  normalize: (value: string) => string,
): [string, string] {
  const left = normalize(a);
  const right = normalize(b);
  return left || right ? [left, right] : [a.trim(), b.trim()];
}

function scoreArtist(a: string, b: string, normalizedA: string, normalizedB: string): number {
  const score = similarity(normalizedA, normalizedB, 'artist');
  const membersA = splitArtistMembers(a);
  const membersB = splitArtistMembers(b);
  const [fewer, more] =
    membersA.length <= membersB.length ? [membersA, membersB] : [membersB, membersA];
  const contained = fewer.length > 0 && fewer.every((member) => more.includes(member));
  return contained ? Math.max(score, COLLABORATOR_SCORE) : score;
}

/** Dos números presentes y distintos identifican canciones distintas (`Pt. 1` / `Pt. 2`). */
function numbersConflict(a: string, b: string, pattern: RegExp): boolean {
  const left = (a.match(pattern) ?? []).join(' ');
  const right = (b.match(pattern) ?? []).join(' ');
  return Boolean(left && right && left !== right);
}

function scoreTitle(a: string, b: string, normalizedA: string, normalizedB: string): number {
  if (normalizedA === normalizedB) return similarity(normalizedA, normalizedB, 'title');
  const coreA = normalizeCoreTitle(a);
  const coreB = normalizeCoreTitle(b);
  if (
    isTitleSegment(a) !== isTitleSegment(b) ||
    numbersConflict(normalizedA, normalizedB, /\bpart \d+/gu) ||
    numbersConflict(coreA, coreB, /\d+/gu)
  ) {
    return 0;
  }
  const score = similarity(
    normalizedA.replace(/^the /u, ''),
    normalizedB.replace(/^the /u, ''),
    'title',
  );
  if (coreA && coreA === coreB) return Math.max(score, CORE_TITLE_SCORE);
  const aHasSubtitle = hasUndelimitedSubtitle(a);
  const bHasSubtitle = hasUndelimitedSubtitle(b);
  if (aHasSubtitle !== bHasSubtitle) {
    const baseA = aHasSubtitle ? stripUndelimitedSubtitle(a) : coreA;
    const baseB = bHasSubtitle ? stripUndelimitedSubtitle(b) : coreB;
    if (baseA && baseA === baseB) return Math.max(score, CORE_TITLE_SCORE);
  }
  return score;
}

function threshold(value: number | undefined, fallback: number): number {
  return value !== undefined && value >= 0 && value <= 1 ? value : fallback;
}

export function scoreTrackCandidate(
  proposal: TrackProposal,
  candidate: TrackMatchCandidate,
  options: TrackMatchOptions = {},
): TrackScoreBreakdown {
  const [artist, candidateArtist] = normalizePair(
    proposal.artist,
    candidate.artist,
    normalizeArtist,
  );
  const [title, candidateTitle] = normalizePair(proposal.title, candidate.title, normalizeTitle);
  const artistScore = scoreArtist(proposal.artist, candidate.artist, artist, candidateArtist);
  let titleScore = scoreTitle(proposal.title, candidate.title, title, candidateTitle);
  if (hasInlineAmbiguousLive(candidate.title, candidate.album)) {
    const strippedTitle = stripInlineAmbiguousLive(candidate.title);
    const [, strippedCandidateTitle] = normalizePair(proposal.title, strippedTitle, normalizeTitle);
    titleScore = Math.max(
      titleScore,
      scoreTitle(proposal.title, strippedTitle, title, strippedCandidateTitle),
    );
  }

  const requested = extractTrackVariants(proposal).conditional;
  const { junk: junkVariants, conditional } = extractTrackVariants(candidate);
  const unexpectedVariants = conditional.filter(
    (tag) =>
      !requested.includes(tag) &&
      !(tag === 'acoustic' && requested.includes('live') && conditional.includes('live')),
  );
  const missingRequestedVariants = requested.filter((tag) => !conditional.includes(tag));
  const penalty =
    (junkVariants.length ? 0.6 : 0) +
    (unexpectedVariants.length ? 0.3 : 0) +
    (missingRequestedVariants.length ? 0.1 : 0);

  const complete = Boolean(artist && title && candidateArtist && candidateTitle);
  const baseScore = 0.45 * artistScore + 0.55 * titleScore;
  const score = complete ? Math.max(0, Math.min(1, baseScore - penalty)) : 0;
  const matched =
    complete &&
    junkVariants.length === 0 &&
    artistScore >= threshold(options.minArtistScore, DEFAULT_MIN_ARTIST_SCORE) &&
    titleScore >= threshold(options.minTitleScore, DEFAULT_MIN_TITLE_SCORE) &&
    score >= threshold(options.minScore, DEFAULT_MIN_MATCH_SCORE);

  return {
    artistScore,
    titleScore,
    penalty,
    score,
    matched,
    junkVariants,
    unexpectedVariants,
    missingRequestedVariants,
  };
}

/** Descarta otras grabaciones: un estudio no reemplaza al live, remix o acústico pedido. */
export function filterRequestedVersion<T extends TrackMatchCandidate>(
  proposal: TrackProposal,
  candidates: readonly T[],
): T[] {
  const requested = extractTrackVariants(proposal).conditional;
  return candidates.filter((candidate) => {
    const { conditional } = extractTrackVariants(candidate);
    return requested.every((tag) => conditional.includes(tag));
  });
}

export function selectBestTrackMatch<T extends TrackMatchCandidate>(
  proposal: TrackProposal,
  candidates: readonly T[],
  options?: TrackMatchOptions,
): TrackMatchResult<T> | null {
  let best: TrackMatchResult<T> | null = null;
  for (const [index, candidate] of candidates.entries()) {
    const breakdown = scoreTrackCandidate(proposal, candidate, options);
    if (!breakdown.matched) continue;
    if (best) {
      const difference = breakdown.score - best.breakdown.score;
      if (compareCandidates(candidate, best.candidate, options?.preferClean, difference) <= 0) {
        continue;
      }
    }
    best = { candidate, index, breakdown };
  }
  return best;
}

export function groupTracksByIdentity<T extends DeduplicableTrack>(tracks: readonly T[]): T[][] {
  const byIsrc = new Map<string, number>();
  const byFallback = new Map<string, number>();
  const parents = tracks.map((_, index) => index);

  function root(index: number): number {
    let parent = parents[index]!;
    while (parent !== index) {
      const grandparent = parents[parent]!;
      parents[index] = grandparent;
      index = parent;
      parent = grandparent;
    }
    return index;
  }

  function link(keys: Map<string, number>, key: string | null, index: number): void {
    if (key === null) return;
    const previous = keys.get(key);
    if (previous === undefined) {
      keys.set(key, index);
      return;
    }
    const a = root(previous);
    const b = root(index);
    parents[Math.max(a, b)] = Math.min(a, b);
  }

  for (const [index, track] of tracks.entries()) {
    link(byIsrc, normalizeIsrc(track.isrc), index);
    link(byFallback, buildTrackFallbackKey(track.artist, track.title), index);
  }

  // Resolver los puentes antes de comparar conserva el orden original incluso en empates.
  const groups = new Map<number, T[]>();
  for (const [index, track] of tracks.entries()) {
    const key = root(index);
    const group = groups.get(key);
    if (group) group.push(track);
    else groups.set(key, [track]);
  }
  return [...groups.values()];
}

export function deduplicateTracks<T extends DeduplicableTrack>(
  tracks: readonly T[],
  options?: TrackDeduplicateOptions,
): T[] {
  return groupTracksByIdentity(tracks).map((group) =>
    group.reduce((winner, track) =>
      compareCandidates(track, winner, options?.preferClean, 0) > 0 ? track : winner,
    ),
  );
}
