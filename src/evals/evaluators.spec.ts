import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { DEEZER_ATTRIBUTION, type ResolvedCatalogTrack } from '@/catalog';
import {
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  type ParsedConstraints,
  type ProposedTrack,
} from '@/agent/schemas';
import type { AssembledPlaylist, PlaylistGraphStateType } from '@/agent/state';
import { EVAL_DATASET_VERSION, PLAYLIST_EVAL_DATASET, selectEvalCases } from './dataset';
import {
  EVALUATOR_NAMES,
  type CaseEvaluatorScores,
  type EvalCaseResult,
  type EvalLanguage,
  type EvalRunReport,
  type EvaluatorName,
  type EvaluatorScore,
  type EvaluatorSummaryScores,
  type PlaylistEvalCase,
  type PlaylistEvalExpected,
} from './eval.types';
import {
  aggregateEvalScores,
  evaluateConstraintCompliance,
  evaluateLlmBudget,
  evaluateNoDuplicates,
  evaluatePlaylistCase,
  evaluatePreviewCoverage,
  evaluateResolutionRate,
} from './evaluators';

function createTrack(
  index: number,
  overrides: Partial<ResolvedCatalogTrack> = {},
): ResolvedCatalogTrack {
  const padded = String(index).padStart(4, '0');
  return {
    isrc: `ZZTST250${padded}`,
    deezerTrackId: `${100000 + index}`,
    title: `Synthetic Track ${index}`,
    artist: `Synthetic Artist ${index}`,
    album: `Synthetic Album ${index}`,
    durationSec: 180,
    explicit: false,
    popularityRank: 500000 - index * 1000,
    coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/synth-${padded}/500x500.jpg`,
    previewUrl: `https://cdns-preview-d.dzcdn.net/stream/c-synth-${padded}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${100000 + index}`,
    reason: 'Matches synthetic mood criteria.',
    ...overrides,
  };
}

function createTracks(
  count: number,
  overrides: (index: number) => Partial<ResolvedCatalogTrack> = () => ({}),
): ResolvedCatalogTrack[] {
  return Array.from({ length: count }, (_, idx) => createTrack(idx + 1, overrides(idx + 1)));
}

function createConstraints(overrides: Partial<ParsedConstraints> = {}): ParsedConstraints {
  return {
    allowExplicit: true,
    popularityBalance: 'balanced',
    moodTags: ['focus', 'calm'],
    ...overrides,
  };
}

function createPlaylist(overrides: Partial<AssembledPlaylist> = {}): AssembledPlaylist {
  const tracks = overrides.tracks ?? createTracks(10);
  const totalDurationSec =
    overrides.totalDurationSec ?? tracks.reduce((sum, track) => sum + track.durationSec, 0);
  const trackCount = overrides.trackCount ?? tracks.length;
  return {
    title: 'Synthetic Focus Playlist',
    moodSummary: 'Calm synthetic mood for evaluation.',
    coverCollageUrls: tracks.slice(0, 4).flatMap((t) => (t.coverUrl ? [t.coverUrl] : [])),
    totalDurationSec,
    trackCount,
    fulfillment: overrides.fulfillment ?? {
      status: 'complete',
      reason: null,
      missingTracks: 0,
      missingDurationSec: 0,
      durationDeltaSec: null,
      durationWithinTolerance: null,
    },
    constraintsApplied: overrides.constraintsApplied ?? createConstraints(),
    attribution: overrides.attribution ?? {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    metrics: overrides.metrics ?? {
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'not_needed',
      resolvedCount: tracks.length,
      fallbackUsedCount: 0,
      latencyMs: 120,
    },
    tracks,
  };
}

function createProposedTracks(count: number): ProposedTrack[] {
  return Array.from({ length: count }, (_, idx) => ({
    artist: `Synthetic Artist ${idx + 1}`,
    title: `Synthetic Track ${idx + 1}`,
    reason: 'Fits prompt.',
  }));
}

function createGraphState(overrides: Partial<PlaylistGraphStateType> = {}): PlaylistGraphStateType {
  const tracks = overrides.resolvedTracks ?? createTracks(10);
  const proposedTracks = overrides.proposedTracks ?? createProposedTracks(tracks.length);
  const finalPlaylist =
    overrides.finalPlaylist === undefined
      ? createPlaylist({
          tracks,
          metrics: {
            llmCalls: 1,
            retryCount: 0,
            retryOutcome: overrides.retryOutcome ?? 'not_needed',
            resolvedCount: tracks.length,
            fallbackUsedCount: 0,
            latencyMs: 120,
          },
        })
      : overrides.finalPlaylist;

  return {
    prompt: 'Synthetic prompt',
    title: 'Synthetic Focus Playlist',
    moodSummary: 'Calm synthetic mood for evaluation.',
    constraints: createConstraints(),
    pendingProposals: [],
    proposedTracks,
    resolvedTracks: tracks,
    unresolvedProposals: [],
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: tracks,
    rejectedTracks: [],
    gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1,
    },
    finalPlaylist,
    ...overrides,
  };
}

function createEvalCase(
  expected: PlaylistEvalExpected = {},
  overrides: Partial<PlaylistEvalCase> = {},
): PlaylistEvalCase {
  return {
    id: 'test-case',
    description: 'Synthetic evaluation case',
    prompt: 'Create a calm focus playlist',
    language: 'en',
    moodTags: ['focus'],
    expected,
    ...overrides,
  };
}

describe('PLAYLIST_EVAL_DATASET and selectEvalCases', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-1: defines a versioned dataset of 6 synthetic cases with unique IDs and required coverage', () => {
    expect(EVAL_DATASET_VERSION).toBe('1.0.0');
    expect(PLAYLIST_EVAL_DATASET).toHaveLength(6);

    const ids = PLAYLIST_EVAL_DATASET.map((c) => c.id);
    expect(new Set(ids).size).toBe(6);
    expect(ids).toEqual([
      'duration-30min-focus-en',
      'count-8-rock-es',
      'both-10-tracks-35min-en',
      'clean-family-no-excluded-es',
      'default-rainy-melancholic-es',
      'seed-artist-discovery-en',
    ]);

    for (const evalCase of PLAYLIST_EVAL_DATASET) {
      expect(evalCase.prompt.trim().length).toBeGreaterThan(0);
      expect(evalCase.description.trim().length).toBeGreaterThan(0);
      expect(evalCase.moodTags.length).toBeGreaterThan(0);
    }

    const languages = new Set<EvalLanguage>(PLAYLIST_EVAL_DATASET.map((c) => c.language));
    expect(languages).toEqual(new Set(['es', 'en']));

    expect(PLAYLIST_EVAL_DATASET.some((c) => c.expected.targetDurationSec === 1800)).toBe(true);
    expect(PLAYLIST_EVAL_DATASET.some((c) => c.expected.targetTrackCount === 8)).toBe(true);
    expect(
      PLAYLIST_EVAL_DATASET.some(
        (c) => c.expected.targetTrackCount === 10 && c.expected.targetDurationSec === 2100,
      ),
    ).toBe(true);
    expect(
      PLAYLIST_EVAL_DATASET.some(
        (c) =>
          c.expected.defaultTrackRange === true &&
          c.expected.allowExplicit === false &&
          c.expected.excludedArtists?.includes('Bad Bunny'),
      ),
    ).toBe(true);
    expect(
      PLAYLIST_EVAL_DATASET.some(
        (c) =>
          c.expected.defaultTrackRange === true && c.language === 'es' && !c.expected.allowExplicit,
      ),
    ).toBe(true);
    expect(
      PLAYLIST_EVAL_DATASET.some(
        (c) =>
          c.expected.defaultTrackRange === true && c.expected.seedArtists?.includes('Tame Impala'),
      ),
    ).toBe(true);
  });

  it('CA-1: selects all cases by default and returns a new array copy', () => {
    const selected = selectEvalCases(PLAYLIST_EVAL_DATASET);

    expect(selected).toHaveLength(6);
    expect(selected).not.toBe(PLAYLIST_EVAL_DATASET);
    expect(selected).toEqual(PLAYLIST_EVAL_DATASET);
  });

  it('CA-1: selects a single case by valid caseId', () => {
    const selected = selectEvalCases(PLAYLIST_EVAL_DATASET, { caseId: 'count-8-rock-es' });

    expect(selected).toHaveLength(1);
    expect(selected[0]?.id).toBe('count-8-rock-es');
  });

  it('CA-1: throws an error listing available IDs when caseId does not exist', () => {
    expect(() => selectEvalCases(PLAYLIST_EVAL_DATASET, { caseId: 'unknown-case' })).toThrow(
      /unknown-case[\s\S]*duration-30min-focus-en[\s\S]*seed-artist-discovery-en/,
    );
  });

  it('CA-1: limits selected cases when limit is a positive integer', () => {
    const selected = selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: 2 });

    expect(selected.map((c) => c.id)).toEqual(['duration-30min-focus-en', 'count-8-rock-es']);

    expect(selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: 20 })).toHaveLength(6);
  });

  it('CA-1: rejects non-positive or non-integer limit values', () => {
    expect(() => selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: 0 })).toThrow(/limit/i);
    expect(() => selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: -3 })).toThrow(/limit/i);
    expect(() => selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: 1.5 })).toThrow(/limit/i);
    expect(() => selectEvalCases(PLAYLIST_EVAL_DATASET, { limit: Number.NaN })).toThrow(/limit/i);
  });
});

describe('evaluateConstraintCompliance', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: returns score 0 with no_playlist when playlist is null or empty', () => {
    const evalCase = createEvalCase({ targetTrackCount: 5 });

    expect(evaluateConstraintCompliance(evalCase, null)).toEqual({
      score: 0,
      passed: false,
      details: 'no_playlist',
    });

    expect(evaluateConstraintCompliance(evalCase, createPlaylist({ tracks: [] }))).toEqual({
      score: 0,
      passed: false,
      details: 'no_playlist',
    });
  });

  it('CA-4: scores 1 when all applicable constraints are satisfied', () => {
    const tracks = createTracks(10, (idx) => ({
      durationSec: 210,
      explicit: false,
      artist: idx === 1 ? 'Tame Impala' : `Indie Artist ${idx}`,
    }));
    const playlist = createPlaylist({
      tracks,
      totalDurationSec: 2100,
      trackCount: 10,
      constraintsApplied: createConstraints({ allowExplicit: false }),
    });
    const evalCase = createEvalCase({
      targetDurationSec: 2100,
      targetTrackCount: 10,
      allowExplicit: false,
      excludedArtists: ['Bad Bunny'],
      seedArtists: ['Tame Impala'],
    });

    const result = evaluateConstraintCompliance(evalCase, playlist);

    expect(result.score).toBe(1);
    expect(result.passed).toBe(true);
  });

  it('CA-4: returns exact rounded fraction on partial constraint failures', () => {
    const tracks = createTracks(8, () => ({ durationSec: 200, explicit: true }));
    const playlist = createPlaylist({
      tracks,
      totalDurationSec: 1600,
      trackCount: 8,
      constraintsApplied: createConstraints({ allowExplicit: false }),
    });
    // targetTrackCount passes (1/3), targetDurationSec fails (1600 vs 2000), allowExplicit fails (has explicit track)
    const evalCase = createEvalCase({
      targetTrackCount: 8,
      targetDurationSec: 2000,
      allowExplicit: false,
    });

    const result = evaluateConstraintCompliance(evalCase, playlist);

    expect(result.score).toBe(0.3333);
    expect(result.passed).toBe(false);
  });

  it('CA-4: enforces ±5% tolerance boundaries on targetDurationSec', () => {
    const evalCase = createEvalCase({ targetDurationSec: 2000 });
    const baseTracks = createTracks(10);

    // Exact +5% (2100) and -5% (1900) pass
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: baseTracks, totalDurationSec: 2100 }),
      ).passed,
    ).toBe(true);
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: baseTracks, totalDurationSec: 1900 }),
      ).passed,
    ).toBe(true);

    // +6% (2120) and -6% (1880) fail
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: baseTracks, totalDurationSec: 2120 }),
      ),
    ).toMatchObject({ score: 0, passed: false });
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: baseTracks, totalDurationSec: 1880 }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-4: validates targetTrackCount against both trackCount and tracks.length', () => {
    const evalCase = createEvalCase({ targetTrackCount: 8 });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(8), trackCount: 8 }),
      ),
    ).toMatchObject({ score: 1, passed: true });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(8), trackCount: 9 }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-4: enforces defaultTrackRange boundaries (10 to 15)', () => {
    const evalCase = createEvalCase({ defaultTrackRange: true });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(DEFAULT_MIN_TRACKS) }),
      ).passed,
    ).toBe(true);
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(DEFAULT_MAX_TRACKS) }),
      ).passed,
    ).toBe(true);
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(DEFAULT_MIN_TRACKS - 1) }),
      ),
    ).toMatchObject({ score: 0, passed: false });
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(DEFAULT_MAX_TRACKS + 1) }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-4: fails allowExplicit=false when any track is explicit or constraintsApplied is true', () => {
    const evalCase = createEvalCase({ allowExplicit: false });

    const withExplicitTrack = createPlaylist({
      tracks: createTracks(3, (idx) => ({ explicit: idx === 2 })),
      constraintsApplied: createConstraints({ allowExplicit: false }),
    });
    expect(evaluateConstraintCompliance(evalCase, withExplicitTrack)).toMatchObject({
      score: 0,
      passed: false,
    });

    const withAllowTrue = createPlaylist({
      tracks: createTracks(3, () => ({ explicit: false })),
      constraintsApplied: createConstraints({ allowExplicit: true }),
    });
    expect(evaluateConstraintCompliance(evalCase, withAllowTrue)).toMatchObject({
      score: 0,
      passed: false,
    });
  });

  it('CA-4: detects excludedArtists with casing, accents, collaborations, and feat credits', () => {
    const evalCase = createEvalCase({ excludedArtists: ['Bad Bunny', 'Rosalía'] });

    // Clean playlist passes
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(3, (idx) => ({ artist: `Indie Band ${idx}` })) }),
      ),
    ).toMatchObject({ score: 1, passed: true });

    // Normalized accent/casing match fails
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: createTracks(2, (idx) => ({ artist: idx === 1 ? 'rosalia' : 'Artist' })),
        }),
      ),
    ).toMatchObject({ score: 0, passed: false });

    // Collaboration with & fails
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: createTracks(2, (idx) => ({
            artist: idx === 2 ? 'J Balvin & Bad Bunny' : 'Artist',
          })),
        }),
      ),
    ).toMatchObject({ score: 0, passed: false });

    // Main artist with feat credit fails
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: createTracks(2, (idx) => ({
            artist: idx === 1 ? 'Bad Bunny feat. Jhay Cortez' : 'Artist',
          })),
        }),
      ),
    ).toMatchObject({ score: 0, passed: false });

    // Featured guest credit fails
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: createTracks(2, (idx) => ({
            artist: idx === 1 ? 'Future feat. Bad Bunny' : 'Artist',
          })),
        }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-4: checks seedArtists presence with artist normalization and collaborations', () => {
    const evalCase = createEvalCase({ seedArtists: ['Tame Impala'] });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: createTracks(3, (idx) => ({
            artist: idx === 2 ? 'The Tame Impala & Mark Ronson' : `Artist ${idx}`,
          })),
        }),
      ),
    ).toMatchObject({ score: 1, passed: true });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({ tracks: createTracks(3, (idx) => ({ artist: `Other Artist ${idx}` })) }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-1, CA-2: detects excludedArtists in track.title credits while keeping false positives', () => {
    const evalCase = createEvalCase({ excludedArtists: ['Bruno', 'Rosalia'] });

    const failingTitles = [
      'Luz (feat. Bruno)',
      'Luz [ft. Bruno]',
      'Luz (feat. Carla & Bruno)',
      'Luz feat. Sofía, Bruno y Diego',
      'Luz (feat. Rosalía)',
    ];
    for (const title of failingTitles) {
      expect(
        evaluateConstraintCompliance(
          evalCase,
          createPlaylist({
            tracks: [
              createTrack(1, { artist: 'Alba', title }),
              createTrack(2, { artist: 'Other Artist', title: 'Clean Song' }),
            ],
          }),
        ),
        title,
      ).toMatchObject({ score: 0, passed: false });
    }

    const falsePositiveTitles = [
      'Canción para Bruno',
      'Walking with Bruno',
      'Stay (With Me)',
      'Luz (feat. Bruno Mars)',
    ];
    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: falsePositiveTitles.map((title, idx) =>
            createTrack(idx + 1, { artist: 'Alba', title }),
          ),
        }),
      ),
    ).toMatchObject({ score: 1, passed: true });
  });

  it('CA-1, CA-2: detects seedArtists credited in track.title and ignores non-credit mentions', () => {
    const evalCase = createEvalCase({ seedArtists: ['Tame Impala'] });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: [
            createTrack(1, { artist: 'Alba', title: 'Luz (feat. Tame Impala)' }),
            createTrack(2, { artist: 'Other Artist', title: 'Calm Track' }),
          ],
        }),
      ),
    ).toMatchObject({ score: 1, passed: true });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: [
            createTrack(1, { artist: 'Alba', title: 'Luz [ft. Tame Impala]' }),
            createTrack(2, { artist: 'Other Artist', title: 'Calm Track' }),
          ],
        }),
      ),
    ).toMatchObject({ score: 1, passed: true });

    expect(
      evaluateConstraintCompliance(
        evalCase,
        createPlaylist({
          tracks: [createTrack(1, { artist: 'Alba', title: 'Canción para Tame Impala' })],
        }),
      ),
    ).toMatchObject({ score: 0, passed: false });
  });

  it('CA-4: scores 1 when expected has no applicable checks', () => {
    const result = evaluateConstraintCompliance(createEvalCase({}), createPlaylist());

    expect(result.score).toBe(1);
    expect(result.passed).toBe(true);
  });
});

describe('evaluateResolutionRate', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: returns 0 with 0/0 when state is null or proposedTracks is empty', () => {
    expect(evaluateResolutionRate(null)).toEqual({
      score: 0,
      passed: false,
      details: '0/0',
    });

    expect(evaluateResolutionRate({ proposedTracks: [], resolvedTracks: createTracks(2) })).toEqual(
      {
        score: 0,
        passed: false,
        details: '0/0',
      },
    );
  });

  it('CA-4: computes resolution ratio, enforces 0.7 pass threshold, and caps at 1', () => {
    expect(
      evaluateResolutionRate({
        proposedTracks: createProposedTracks(10),
        resolvedTracks: createTracks(10),
      }),
    ).toMatchObject({ score: 1, passed: true });

    expect(
      evaluateResolutionRate({
        proposedTracks: createProposedTracks(10),
        resolvedTracks: createTracks(7),
      }),
    ).toMatchObject({ score: 0.7, passed: true });

    expect(
      evaluateResolutionRate({
        proposedTracks: createProposedTracks(3),
        resolvedTracks: createTracks(2),
      }),
    ).toMatchObject({ score: 0.6667, passed: false });

    expect(
      evaluateResolutionRate({
        proposedTracks: createProposedTracks(4),
        resolvedTracks: createTracks(6),
      }),
    ).toMatchObject({ score: 1, passed: true });
  });
});

describe('evaluateNoDuplicates', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: returns 0 for null or empty playlists', () => {
    expect(evaluateNoDuplicates(null)).toEqual({
      score: 0,
      passed: false,
      details: '0 tracks',
    });
    expect(evaluateNoDuplicates({ tracks: [] })).toEqual({
      score: 0,
      passed: false,
      details: '0 tracks',
    });
  });

  it('CA-4: returns 1 when all tracks are unique by ISRC or fallback key', () => {
    const tracks = [
      createTrack(1, { isrc: 'ISRC0001' }),
      createTrack(2, { isrc: null, artist: 'Artist A', title: 'Song A' }),
      createTrack(3, { isrc: null, artist: 'Artist B', title: 'Song B' }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toMatchObject({ score: 1, passed: true });
  });

  it('CA-4: checks artist and title even when only one track has an ISRC', () => {
    const tracks = [
      createTrack(1, { artist: 'Artist A', title: 'Track A' }),
      createTrack(2, { artist: 'artist a', title: 'Track A (Remastered 2023)', isrc: null }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({
      score: 0.5,
      passed: false,
      details: '1/2 unique. Duplicate groups (Deezer IDs) [100001, 100002]',
    });
  });

  it('CA-4: reports each group after a later track connects two earlier identities', () => {
    const tracks = [
      createTrack(1, { isrc: 'zz-tst 25-00001' }),
      createTrack(2, { artist: 'Artist B', title: 'Track B', isrc: null }),
      createTrack(3, { isrc: 'ZZTST2500003' }),
      createTrack(4, { artist: 'Artist B', title: 'Track B', isrc: 'ZZTST2500001' }),
      createTrack(5, { isrc: 'ZZ TST-25-00003' }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({
      score: 0.4,
      passed: false,
      details:
        '2/5 unique. Duplicate groups (Deezer IDs) [100001, 100002, 100004], [100003, 100005]',
    });
  });

  it('CA-4: keeps distinct variants and preserves the success details', () => {
    const tracks = [
      createTrack(1, { artist: 'Artist A', title: 'Track A', isrc: null }),
      createTrack(2, { artist: 'Artist A', title: 'Track A (Live)', isrc: null }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({ score: 1, passed: true, details: '2/2' });
  });

  it('CA-4: detects duplicates by case-insensitive trimmed ISRC', () => {
    const tracks = [
      createTrack(1, { isrc: 'gbduw1300024' }),
      createTrack(2, {
        isrc: '  GBDUW1300024  ',
        artist: 'Different Artist',
        title: 'Different Title',
      }),
      createTrack(3, { isrc: 'USUM71703085' }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toMatchObject({ score: 0.6667, passed: false });
  });

  it('CA-4: detects duplicates by normalized fallback key when ISRC is missing', () => {
    const tracks = [
      createTrack(1, { isrc: null, artist: 'Daft Punk', title: 'Instant Crush' }),
      createTrack(2, {
        isrc: '   ',
        artist: 'daft punk',
        title: 'Instant Crush (Remastered 2023)',
      }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toMatchObject({ score: 0.5, passed: false });
  });

  it('CA-2: approves distinct tracks sharing repeated invalid or placeholder ISRCs', () => {
    const tracks = [
      createTrack(1, { isrc: 'N/A', artist: 'Artist One', title: 'Song One' }),
      createTrack(2, { isrc: 'N/A', artist: 'Artist Two', title: 'Song Two' }),
      createTrack(3, { isrc: 'UNKNOWN', artist: 'Artist Three', title: 'Song Three' }),
      createTrack(4, { isrc: 'unknown', artist: 'Artist Four', title: 'Song Four' }),
      createTrack(5, { isrc: '000000000000', artist: 'Artist Five', title: 'Song Five' }),
      createTrack(6, { isrc: '000000000000', artist: 'Artist Six', title: 'Song Six' }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({ score: 1, passed: true, details: '6/6' });
  });

  it('CA-2: detects real duplicates by valid ISO 3901 ISRC with separators even alongside placeholder ISRCs', () => {
    const tracks = [
      createTrack(1, { isrc: 'us-rc1-76-07839', artist: 'Artist One', title: 'Song One' }),
      createTrack(2, {
        isrc: 'USRC17607839',
        artist: 'Different Credit',
        title: 'Song One (Edit)',
      }),
      createTrack(3, { isrc: 'N/A', artist: 'Artist Three', title: 'Song Three' }),
      createTrack(4, { isrc: 'N/A', artist: 'Artist Four', title: 'Song Four' }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({
      score: 0.75,
      passed: false,
      details: '3/4 unique. Duplicate groups (Deezer IDs) [100001, 100002]',
    });
  });

  it('CA-2: detects duplicate fallback keys when tracks carry different invalid placeholder ISRCs', () => {
    const tracks = [
      createTrack(1, { isrc: 'UNKNOWN', artist: 'Daft Punk', title: 'Instant Crush' }),
      createTrack(2, {
        isrc: '000000000000',
        artist: 'daft punk',
        title: 'Instant Crush (Remastered 2023)',
      }),
    ];

    expect(evaluateNoDuplicates({ tracks })).toEqual({
      score: 0.5,
      passed: false,
      details: '1/2 unique. Duplicate groups (Deezer IDs) [100001, 100002]',
    });
  });
});

describe('evaluatePreviewCoverage', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: returns 0 with 0/0 for null or empty playlists', () => {
    expect(evaluatePreviewCoverage(null)).toEqual({
      score: 0,
      passed: false,
      details: '0/0',
    });
    expect(evaluatePreviewCoverage({ tracks: [] })).toEqual({
      score: 0,
      passed: false,
      details: '0/0',
    });
  });

  it('CA-4: counts valid Deezer and iTunes previews and ignores missing or none sources', () => {
    const fullMix = [
      createTrack(1, { previewSource: 'deezer', previewUrl: 'https://dz.example/1.mp3' }),
      createTrack(2, { previewSource: 'itunes', previewUrl: 'https://it.example/2.m4a' }),
    ];
    expect(evaluatePreviewCoverage({ tracks: fullMix })).toMatchObject({ score: 1, passed: true });

    const boundaryPass = [
      ...createTracks(4, () => ({ previewSource: 'deezer' })),
      createTrack(5, { previewSource: 'none', previewUrl: null }),
    ];
    expect(evaluatePreviewCoverage({ tracks: boundaryPass })).toMatchObject({
      score: 0.8,
      passed: true,
    });

    const partialFail = [
      createTrack(1, { previewSource: 'deezer', previewUrl: 'https://dz.example/1.mp3' }),
      createTrack(2, { previewSource: 'itunes', previewUrl: 'https://it.example/2.m4a' }),
      createTrack(3, { previewSource: 'deezer', previewUrl: '   ' }),
      createTrack(4, { previewSource: 'none', previewUrl: 'https://stale.example/4.mp3' }),
      createTrack(5, { previewSource: 'none', previewUrl: null }),
    ];
    expect(evaluatePreviewCoverage({ tracks: partialFail })).toMatchObject({
      score: 0.4,
      passed: false,
    });
  });
});

describe('evaluateLlmBudget', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: scores optimal, single retry, and out-of-budget LLM call counts', () => {
    expect(evaluateLlmBudget(1)).toEqual({
      score: 1,
      passed: true,
      details: '1 call (optimal)',
    });
    expect(evaluateLlmBudget(2)).toEqual({
      score: 0.5,
      passed: true,
      details: '2 calls (1 retry)',
    });
    expect(evaluateLlmBudget(0)).toEqual({
      score: 0,
      passed: false,
      details: '0 calls (out of budget)',
    });
    expect(evaluateLlmBudget(3)).toEqual({
      score: 0,
      passed: false,
      details: '3 calls (out of budget)',
    });
    expect(evaluateLlmBudget(-1)).toMatchObject({ score: 0, passed: false });
    expect(evaluateLlmBudget(Number.NaN)).toMatchObject({ score: 0, passed: false });
  });

  it('CA-2: distinguishes unknown (null) LLM calls from zero calls', () => {
    const unknown = evaluateLlmBudget(null);
    const zero = evaluateLlmBudget(0);

    expect(unknown).toEqual({
      score: 0,
      passed: false,
      details: 'unknown calls (provider telemetry unavailable)',
    });
    expect(zero).toEqual({
      score: 0,
      passed: false,
      details: '0 calls (out of budget)',
    });
    expect(unknown).not.toEqual(zero);
  });
});

describe('evaluatePlaylistCase and aggregateEvalScores', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in evaluators.spec.ts'));
  });

  afterEach(() => {
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: assigns 0 across all 5 evaluators when graph state is null', () => {
    const evalCase = createEvalCase({ targetTrackCount: 10 });
    const result = evaluatePlaylistCase(evalCase, null);

    expect(result.overallScore).toBe(0);
    for (const name of EVALUATOR_NAMES) {
      expect(result.scores[name].score).toBe(0);
      expect(result.scores[name].passed).toBe(false);
    }
  });

  it('CA-1 & CA-2: forces llmBudget failed with score 0 when state is null while preserving call count details', () => {
    const evalCase = createEvalCase({ targetTrackCount: 10 });

    expect(evaluatePlaylistCase(evalCase, null).scores.llmBudget).toEqual({
      score: 0,
      passed: false,
      details: 'unknown calls (provider telemetry unavailable)',
    });
    expect(evaluatePlaylistCase(evalCase, null, { llmCalls: null }).scores.llmBudget).toEqual({
      score: 0,
      passed: false,
      details: 'unknown calls (provider telemetry unavailable)',
    });
    expect(evaluatePlaylistCase(evalCase, null, { llmCalls: 0 }).scores.llmBudget).toEqual({
      score: 0,
      passed: false,
      details: '0 calls (out of budget)',
    });

    const failedWithOne = evaluatePlaylistCase(evalCase, null, { llmCalls: 1 });
    expect(failedWithOne.overallScore).toBe(0);
    expect(failedWithOne.scores.llmBudget).toMatchObject({
      score: 0,
      passed: false,
    });
    expect(failedWithOne.scores.llmBudget.details).toMatch(/1 call.*fail/i);

    const failedWithTwo = evaluatePlaylistCase(evalCase, null, { llmCalls: 2 });
    expect(failedWithTwo.overallScore).toBe(0);
    expect(failedWithTwo.scores.llmBudget).toMatchObject({
      score: 0,
      passed: false,
    });
    expect(failedWithTwo.scores.llmBudget.details).toMatch(/2 calls.*fail/i);
  });

  it('CA-4: computes all 5 scores and arithmetic mean overallScore for a valid state', () => {
    const tracks = createTracks(10, () => ({ durationSec: 180 }));
    const state = createGraphState({
      proposedTracks: createProposedTracks(10),
      resolvedTracks: tracks,
      metrics: { llmCalls: 2, fallbackUsedCount: 0, startedAtMs: 1 },
      finalPlaylist: createPlaylist({
        tracks,
        totalDurationSec: 1800,
        trackCount: 10,
      }),
    });
    const evalCase = createEvalCase({ targetTrackCount: 10, targetDurationSec: 1800 });

    const result = evaluatePlaylistCase(evalCase, state);

    expect(result.scores.constraintCompliance.score).toBe(1);
    expect(result.scores.resolutionRate.score).toBe(1);
    expect(result.scores.noDuplicates.score).toBe(1);
    expect(result.scores.previewCoverage.score).toBe(1);
    expect(result.scores.llmBudget.score).toBe(0.5);
    expect(result.overallScore).toBe(0.9);
  });

  it('CA-4: aggregates scores across empty, single, and multiple case results', () => {
    expect(aggregateEvalScores([])).toEqual({
      averageScores: {
        constraintCompliance: 0,
        resolutionRate: 0,
        noDuplicates: 0,
        previewCoverage: 0,
        llmBudget: 0,
      },
      overallScore: 0,
    });

    const first: Pick<EvalCaseResult, 'scores' | 'overallScore'> = {
      scores: {
        constraintCompliance: { score: 1, passed: true, details: 'ok' },
        resolutionRate: { score: 0.8, passed: true, details: '8/10' },
        noDuplicates: { score: 1, passed: true, details: 'ok' },
        previewCoverage: { score: 1, passed: true, details: '10/10' },
        llmBudget: { score: 1, passed: true, details: '1 call (optimal)' },
      },
      overallScore: 0.96,
    };
    const second: Pick<EvalCaseResult, 'scores' | 'overallScore'> = {
      scores: {
        constraintCompliance: { score: 0, passed: false, details: 'no_playlist' },
        resolutionRate: { score: 0, passed: false, details: '0/0' },
        noDuplicates: { score: 0, passed: false, details: '0 tracks' },
        previewCoverage: { score: 0, passed: false, details: '0/0' },
        llmBudget: { score: 0.5, passed: true, details: '2 calls (1 retry)' },
      },
      overallScore: 0.1,
    };
    const third: Pick<EvalCaseResult, 'scores' | 'overallScore'> = {
      scores: {
        constraintCompliance: { score: 1, passed: true, details: 'ok' },
        resolutionRate: { score: 1, passed: true, details: '10/10' },
        noDuplicates: { score: 1, passed: true, details: 'ok' },
        previewCoverage: { score: 0.5, passed: false, details: '5/10' },
        llmBudget: { score: 0, passed: false, details: '3 calls (out of budget)' },
      },
      overallScore: 0.7,
    };

    expect(aggregateEvalScores([first])).toEqual({
      averageScores: {
        constraintCompliance: 1,
        resolutionRate: 0.8,
        noDuplicates: 1,
        previewCoverage: 1,
        llmBudget: 1,
      },
      overallScore: 0.96,
    });

    expect(aggregateEvalScores([first, second, third])).toEqual({
      averageScores: {
        constraintCompliance: 0.6667,
        resolutionRate: 0.6,
        noDuplicates: 0.6667,
        previewCoverage: 0.5,
        llmBudget: 0.5,
      },
      overallScore: 0.5867,
    });
  });

  it('CA-4: exposes expected public types for evaluators, dataset, and reports', () => {
    expectTypeOf(EVALUATOR_NAMES).toEqualTypeOf<
      readonly [
        'constraintCompliance',
        'resolutionRate',
        'noDuplicates',
        'previewCoverage',
        'llmBudget',
      ]
    >();
    expectTypeOf<EvaluatorName>().toEqualTypeOf<
      'constraintCompliance' | 'resolutionRate' | 'noDuplicates' | 'previewCoverage' | 'llmBudget'
    >();
    expectTypeOf(PLAYLIST_EVAL_DATASET).toEqualTypeOf<readonly PlaylistEvalCase[]>();
    expectTypeOf(evaluateConstraintCompliance).returns.toEqualTypeOf<EvaluatorScore>();
    expectTypeOf(evaluateResolutionRate).returns.toEqualTypeOf<EvaluatorScore>();
    expectTypeOf(evaluateNoDuplicates).returns.toEqualTypeOf<EvaluatorScore>();
    expectTypeOf(evaluatePreviewCoverage).returns.toEqualTypeOf<EvaluatorScore>();
    expectTypeOf(evaluateLlmBudget).returns.toEqualTypeOf<EvaluatorScore>();
    expectTypeOf(evaluatePlaylistCase).returns.toEqualTypeOf<{
      scores: CaseEvaluatorScores;
      overallScore: number;
    }>();
    expectTypeOf(aggregateEvalScores).returns.toEqualTypeOf<{
      averageScores: EvaluatorSummaryScores;
      overallScore: number;
    }>();
    expectTypeOf<EvalRunReport['schemaVersion']>().toEqualTypeOf<1>();
    expectTypeOf<EvalRunReport['averageScores']>().toEqualTypeOf<EvaluatorSummaryScores>();
  });
});
