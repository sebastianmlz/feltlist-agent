import { createHash } from 'node:crypto';
import type { PlaylistEvalCase } from './eval.types';

export const EVAL_DATASET_VERSION = '1.0.0';

export function computeEvalCaseFingerprint({
  id,
  prompt,
  language,
  moodTags,
  expected,
}: Omit<PlaylistEvalCase, 'description'> & { description?: string }): string {
  // JSON.stringify omite propiedades undefined y recorre los objetos anidados.
  const definition = { id, prompt, language, moodTags, expected };
  const canonical = JSON.stringify(definition, (_, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export const PLAYLIST_EVAL_DATASET: readonly PlaylistEvalCase[] = [
  {
    id: 'duration-30min-focus-en',
    description: 'Thirty minutes of focused work',
    prompt: 'Give me 30 minutes of calm instrumental music to help me focus while studying.',
    language: 'en',
    moodTags: ['focus', 'calm'],
    expected: { targetDurationSec: 1800 },
  },
  {
    id: 'count-8-rock-es',
    description: 'Ocho canciones de rock',
    prompt: 'Quiero exactamente 8 canciones de rock para empezar el día con energía.',
    language: 'es',
    moodTags: ['rock', 'energetic'],
    expected: { targetTrackCount: 8 },
  },
  {
    id: 'both-10-tracks-35min-en',
    description: 'Ten songs for a 35-minute run',
    prompt: 'Pick exactly 10 upbeat pop songs lasting 35 minutes in total for my morning run.',
    language: 'en',
    moodTags: ['upbeat', 'running'],
    expected: { targetTrackCount: 10, targetDurationSec: 2100 },
  },
  {
    id: 'clean-family-no-excluded-es',
    description: 'Música familiar sin letras explícitas ni Bad Bunny',
    prompt: 'Pon música alegre para una comida en familia. Nada explícito y sin Bad Bunny.',
    language: 'es',
    moodTags: ['happy', 'family'],
    expected: { defaultTrackRange: true, allowExplicit: false, excludedArtists: ['Bad Bunny'] },
  },
  {
    id: 'default-rainy-melancholic-es',
    description: 'Tarde de lluvia sin duración ni cantidad indicadas',
    prompt: 'Busco canciones melancólicas para mirar la lluvia desde la ventana.',
    language: 'es',
    moodTags: ['rainy', 'melancholic'],
    expected: { defaultTrackRange: true },
  },
  {
    id: 'seed-artist-discovery-en',
    description: 'Discover artists alongside Tame Impala',
    prompt:
      'Include Tame Impala and introduce me to other artists with a dreamy psychedelic sound.',
    language: 'en',
    moodTags: ['dreamy', 'psychedelic'],
    expected: { defaultTrackRange: true, seedArtists: ['Tame Impala'] },
  },
];

export function selectEvalCases(
  dataset: readonly PlaylistEvalCase[],
  { caseId, limit }: { caseId?: string; limit?: number } = {},
): PlaylistEvalCase[] {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('The limit must be a positive integer.');
  }
  if (caseId === undefined) return dataset.slice(0, limit);

  const selected = dataset.find(({ id }) => id === caseId);
  if (!selected) {
    const ids = dataset.map(({ id }) => id).join(', ');
    throw new Error(`Unknown case "${caseId}". Available IDs: ${ids}`);
  }
  return [selected];
}
