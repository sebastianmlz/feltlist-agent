import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import type { CatalogTrackProposal } from '@/catalog';
import {
  AgentSchemaError,
  DEFAULT_MAX_TRACKS,
  DEFAULT_MIN_TRACKS,
  DURATION_TOLERANCE_RATIO,
  MAX_ARTIST_NAME_LENGTH,
  MAX_EXCLUDED_ARTISTS,
  MAX_LLM_RETRIES,
  MAX_MOOD_SUMMARY_LENGTH,
  MAX_MOOD_TAGS,
  MAX_MOOD_TAG_LENGTH,
  MAX_PLAYLIST_TITLE_LENGTH,
  MAX_PROPOSED_TRACKS,
  MAX_SEED_ARTISTS,
  MAX_TARGET_DURATION_SEC,
  MAX_TARGET_TRACK_COUNT,
  MAX_TRACK_REASON_LENGTH,
  MAX_TRACK_TITLE_LENGTH,
  MIN_MOOD_TAGS,
  MIN_PROPOSED_TRACKS,
  MIN_TARGET_DURATION_SEC,
  MIN_TARGET_TRACK_COUNT,
  POPULARITY_BALANCES,
  fillGapsOutputSchema,
  formatAgentSchemaIssues,
  parseFillGapsOutput,
  parseParsedConstraints,
  parsePlanAndProposeOutput,
  parsedConstraintsSchema,
  planAndProposeOutputSchema,
  popularityBalanceSchema,
  proposedTrackSchema,
} from './schemas';
import type {
  AgentSchemaIssue,
  AgentSchemaName,
  FillGapsOutput,
  ParsedConstraints,
  PlanAndProposeOutput,
  PopularityBalance,
  ProposedTrack,
} from './schemas';

function createValidTrack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Warm nostalgic synth-pop groove matching the reflective late-night mood.',
    ...overrides,
  };
}

function createValidConstraints(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    targetDurationSec: 2700,
    allowExplicit: false,
    popularityBalance: 'balanced',
    moodTags: ['melancholic', 'nocturnal', 'synthwave'],
    seedArtists: ['Daft Punk', 'Tame Impala'],
    excludedArtists: ['Drake'],
    ...overrides,
  };
}

function createValidPlanPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Midnight Neon Drive',
    moodSummary: 'Atmospheric synth-pop and indie electronic tracks for a calm late-night drive.',
    constraints: createValidConstraints(),
    proposedTracks: [
      createValidTrack(),
      createValidTrack({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic build that keeps momentum gentle and immersive.',
      }),
      createValidTrack({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'Iconic guitar hook that lifts the energy cleanly without harsh vocals.',
      }),
    ],
    ...overrides,
  };
}

function createValidFillGapsPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    proposedTracks: [
      createValidTrack({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Tight rhythmic shift to round out the energy curve.',
      }),
      createValidTrack({
        artist: 'Phoenix',
        title: '1901',
        reason: 'Bright French indie-pop closer matching the synth aesthetic.',
      }),
    ],
    ...overrides,
  };
}

function captureSchemaError(fn: () => unknown): AgentSchemaError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentSchemaError);
    return error as AgentSchemaError;
  }
  throw new Error('Expected function to throw AgentSchemaError');
}

function makeTracks(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) =>
    createValidTrack({
      artist: `Artist ${index + 1}`,
      title: `Track ${index + 1}`,
      reason: `Selection reason ${index + 1}`,
    }),
  );
}

describe('agent schemas constants and types', () => {
  it('CA-2: exposes shared business and validation boundary constants', () => {
    expect(POPULARITY_BALANCES).toEqual(['hits', 'balanced', 'discovery']);
    expect(DEFAULT_MIN_TRACKS).toBe(10);
    expect(DEFAULT_MAX_TRACKS).toBe(15);
    expect(DURATION_TOLERANCE_RATIO).toBe(0.05);
    expect(MAX_LLM_RETRIES).toBe(1);

    expect(MIN_TARGET_DURATION_SEC).toBe(180);
    expect(MAX_TARGET_DURATION_SEC).toBe(14_400);
    expect(MIN_TARGET_TRACK_COUNT).toBe(1);
    expect(MAX_TARGET_TRACK_COUNT).toBe(50);
    expect(MIN_PROPOSED_TRACKS).toBe(1);
    expect(MAX_PROPOSED_TRACKS).toBe(75);
    expect(MIN_MOOD_TAGS).toBe(1);
    expect(MAX_MOOD_TAGS).toBe(8);
    expect(MAX_SEED_ARTISTS).toBe(10);
    expect(MAX_EXCLUDED_ARTISTS).toBe(10);

    expect(MAX_PLAYLIST_TITLE_LENGTH).toBe(120);
    expect(MAX_MOOD_SUMMARY_LENGTH).toBe(400);
    expect(MAX_TRACK_REASON_LENGTH).toBe(200);
    expect(MAX_ARTIST_NAME_LENGTH).toBe(120);
    expect(MAX_TRACK_TITLE_LENGTH).toBe(160);
    expect(MAX_MOOD_TAG_LENGTH).toBe(40);
  });

  it('CA-3: ProposedTrack is assignable to CatalogTrackProposal', () => {
    expectTypeOf<ProposedTrack>().toExtend<CatalogTrackProposal>();
    expectTypeOf<PopularityBalance>().toEqualTypeOf<'hits' | 'balanced' | 'discovery'>();
    expectTypeOf<AgentSchemaName>().toEqualTypeOf<
      'ParsedConstraints' | 'PlanAndProposeOutput' | 'FillGapsOutput'
    >();
  });

  it('CA-2: popularityBalanceSchema accepts only allowed balances', () => {
    expect(popularityBalanceSchema.parse('hits')).toBe('hits');
    expect(popularityBalanceSchema.parse('balanced')).toBe('balanced');
    expect(popularityBalanceSchema.parse('discovery')).toBe('discovery');
    expect(popularityBalanceSchema.safeParse('underground').success).toBe(false);
  });
});

describe('AgentSchemaError and formatAgentSchemaIssues', () => {
  it('CA-2: AgentSchemaError stores schemaName, defensive copy of issues, formatted message, and cause', () => {
    const inputIssues: AgentSchemaIssue[] = [
      { path: 'constraints.moodTags', message: 'Too small', code: 'too_small' },
      { path: 'proposedTracks.0.reason', message: 'Required', code: 'invalid_type' },
    ];
    const rootCause = new Error('raw zod failure');

    const error = new AgentSchemaError('PlanAndProposeOutput', inputIssues, { cause: rootCause });
    inputIssues.push({ path: 'extra', message: 'Mutated', code: 'custom' });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AgentSchemaError);
    expect(error.name).toBe('AgentSchemaError');
    expect(error.schemaName).toBe('PlanAndProposeOutput');
    expect(error.cause).toBe(rootCause);
    expect(error.issues).toEqual([
      { path: 'constraints.moodTags', message: 'Too small', code: 'too_small' },
      { path: 'proposedTracks.0.reason', message: 'Required', code: 'invalid_type' },
    ]);
    expect(error.message).toBe(
      [
        'Invalid PlanAndProposeOutput payload:',
        '- constraints.moodTags: Too small',
        '- proposedTracks.0.reason: Required',
      ].join('\n'),
    );
  });

  it('CA-2: formatAgentSchemaIssues maps nested paths with dots and root failures to $root', () => {
    const rootResult = parsedConstraintsSchema.safeParse('not-an-object');
    expect(rootResult.success).toBe(false);
    if (!rootResult.success) {
      const issues = formatAgentSchemaIssues(rootResult.error);
      expect(issues.length).toBeGreaterThanOrEqual(1);
      expect(issues[0]?.path).toBe('$root');
      expect(issues[0]?.code).toBeTruthy();
      expect(issues[0]?.message).toBeTruthy();
    }

    const nestedResult = planAndProposeOutputSchema.safeParse(
      createValidPlanPayload({
        constraints: createValidConstraints({ seedArtists: ['Daft Punk', '   '] }),
      }),
    );
    expect(nestedResult.success).toBe(false);
    if (!nestedResult.success) {
      const issues = formatAgentSchemaIssues(nestedResult.error);
      expect(issues.map((issue) => issue.path)).toContain('constraints.seedArtists.1');
    }
  });
});

describe('JSON Schema compatibility', () => {
  it('CA-2: converts all exported strict Zod v4 schemas via z.toJSONSchema() with additionalProperties: false', () => {
    const constraintsJson = z.toJSONSchema(parsedConstraintsSchema) as Record<string, unknown>;
    const trackJson = z.toJSONSchema(proposedTrackSchema) as Record<string, unknown>;
    const planJson = z.toJSONSchema(planAndProposeOutputSchema) as Record<string, unknown>;
    const fillGapsJson = z.toJSONSchema(fillGapsOutputSchema) as Record<string, unknown>;

    for (const schema of [constraintsJson, trackJson, planJson, fillGapsJson]) {
      expect(schema['type']).toBe('object');
      expect(schema['additionalProperties']).toBe(false);
    }

    const planProps = planJson['properties'] as Record<string, Record<string, unknown>>;
    expect(planProps['constraints']?.['type']).toBe('object');
    expect(planProps['constraints']?.['additionalProperties']).toBe(false);

    const proposedTracksSchemaDef = planProps['proposedTracks'] as Record<string, unknown>;
    const proposedTrackItems = proposedTracksSchemaDef['items'] as Record<string, unknown>;
    expect(proposedTrackItems['type']).toBe('object');
    expect(proposedTrackItems['additionalProperties']).toBe(false);
  });
});

describe('parseParsedConstraints', () => {
  it('CA-3: trims strings and preserves all valid constraint fields', () => {
    const parsed = parseParsedConstraints({
      targetDurationSec: 2700,
      targetTrackCount: 12,
      allowExplicit: false,
      popularityBalance: 'discovery',
      moodTags: ['  ambient  ', 'dream pop'],
      seedArtists: ['  Tame Impala '],
      excludedArtists: ['  Drake  '],
    });

    const expected: ParsedConstraints = {
      targetDurationSec: 2700,
      targetTrackCount: 12,
      allowExplicit: false,
      popularityBalance: 'discovery',
      moodTags: ['ambient', 'dream pop'],
      seedArtists: ['Tame Impala'],
      excludedArtists: ['Drake'],
    };

    expect(parsed).toEqual(expected);
  });

  it('CA-3: normalizes null and empty optional arrays to undefined without leaving null properties', () => {
    const parsed = parseParsedConstraints({
      targetDurationSec: null,
      targetTrackCount: null,
      allowExplicit: true,
      popularityBalance: 'hits',
      moodTags: ['upbeat'],
      seedArtists: null,
      excludedArtists: [],
    });

    expect(parsed).toEqual({
      allowExplicit: true,
      popularityBalance: 'hits',
      moodTags: ['upbeat'],
    });
    expect('targetDurationSec' in parsed).toBe(false);
    expect('targetTrackCount' in parsed).toBe(false);
    expect('seedArtists' in parsed).toBe(false);
    expect('excludedArtists' in parsed).toBe(false);
  });

  it('CA-2: allows targetDurationSec and targetTrackCount to be omitted or both defined', () => {
    const omitted = parseParsedConstraints({
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['chill'],
    });
    expect(omitted.targetDurationSec).toBeUndefined();
    expect(omitted.targetTrackCount).toBeUndefined();

    const both = parseParsedConstraints(
      createValidConstraints({ targetDurationSec: 1800, targetTrackCount: 10 }),
    );
    expect(both.targetDurationSec).toBe(1800);
    expect(both.targetTrackCount).toBe(10);
  });

  it('CA-2: accepts exact lower and upper numeric and array boundaries', () => {
    const lower = parseParsedConstraints({
      targetDurationSec: MIN_TARGET_DURATION_SEC,
      targetTrackCount: MIN_TARGET_TRACK_COUNT,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['a'.repeat(MAX_MOOD_TAG_LENGTH)],
      seedArtists: Array.from({ length: MAX_SEED_ARTISTS }, (_, i) => `Seed ${i + 1}`),
      excludedArtists: Array.from({ length: MAX_EXCLUDED_ARTISTS }, (_, i) => `Excl ${i + 1}`),
    });
    expect(lower.targetDurationSec).toBe(180);
    expect(lower.targetTrackCount).toBe(1);
    expect(lower.moodTags).toHaveLength(1);
    expect(lower.seedArtists).toHaveLength(10);
    expect(lower.excludedArtists).toHaveLength(10);

    const upper = parseParsedConstraints({
      targetDurationSec: MAX_TARGET_DURATION_SEC,
      targetTrackCount: MAX_TARGET_TRACK_COUNT,
      allowExplicit: true,
      popularityBalance: 'hits',
      moodTags: Array.from({ length: MAX_MOOD_TAGS }, (_, i) => `tag-${i + 1}`),
    });
    expect(upper.targetDurationSec).toBe(14_400);
    expect(upper.targetTrackCount).toBe(50);
    expect(upper.moodTags).toHaveLength(8);
  });

  it('CA-2: exported schema stays strict about out-of-range and non-integer targets', () => {
    for (const targetDurationSec of [179, 14_401, 1800.5]) {
      const payload = createValidConstraints({ targetDurationSec });
      expect(parsedConstraintsSchema.safeParse(payload).success).toBe(false);
    }
    for (const targetTrackCount of [0, 51, 12.5]) {
      const payload = createValidConstraints({ targetTrackCount });
      expect(parsedConstraintsSchema.safeParse(payload).success).toBe(false);
    }
  });

  it.each([
    ['targetDurationSec', 18_000, 14_400],
    ['targetDurationSec', 60, 180],
    ['targetDurationSec', 1800.5, 1801],
    ['targetDurationSec', 0, undefined],
    ['targetDurationSec', -5, undefined],
    ['targetTrackCount', 60, 50],
    ['targetTrackCount', 12.4, 12],
    ['targetTrackCount', 0.2, 1],
    ['targetTrackCount', 0, undefined],
  ] as const)('CA-3: adjusts %s from %s to %s', (field, value, expected) => {
    const parsed = parseParsedConstraints(createValidConstraints({ [field]: value }));
    expect(parsed[field]).toBe(expected);
    expect(field in parsed).toBe(expected !== undefined);
  });

  it('CA-2: rejects non-finite and non-numeric targets', () => {
    for (const field of ['targetDurationSec', 'targetTrackCount']) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '30']) {
        const error = captureSchemaError(() =>
          parseParsedConstraints(createValidConstraints({ [field]: value })),
        );
        expect(error.issues.map((issue) => issue.path)).toEqual([field]);
      }
    }
  });

  it('CA-3: drops invalid mood tags and seed artists, then caps both lists', () => {
    const parsed = parseParsedConstraints(
      createValidConstraints({
        moodTags: [' ', 7, 't'.repeat(MAX_MOOD_TAG_LENGTH + 1), ...Array<string>(9).fill(' calm ')],
        seedArtists: [
          '',
          'a'.repeat(MAX_ARTIST_NAME_LENGTH + 1),
          ...Array<string>(11).fill(' Phoenix '),
        ],
      }),
    );
    expect(parsed.moodTags).toEqual(Array(MAX_MOOD_TAGS).fill('calm'));
    expect(parsed.seedArtists).toEqual(Array(MAX_SEED_ARTISTS).fill('Phoenix'));

    const noSeeds = parseParsedConstraints(
      createValidConstraints({ seedArtists: ['   ', 'a'.repeat(MAX_ARTIST_NAME_LENGTH + 1)] }),
    );
    expect('seedArtists' in noSeeds).toBe(false);
  });

  it('CA-2: drops blank exclusions but never ignores a real one silently', () => {
    const parsed = parseParsedConstraints(
      createValidConstraints({ excludedArtists: ['  ', ' Drake '] }),
    );
    expect(parsed.excludedArtists).toEqual(['Drake']);

    const tooMany = Array.from({ length: MAX_EXCLUDED_ARTISTS + 1 }, (_, i) => `Excl ${i + 1}`);
    const tooLong = ['e'.repeat(MAX_ARTIST_NAME_LENGTH + 1)];
    for (const [excludedArtists, path] of [
      [tooMany, 'excludedArtists'],
      [tooLong, 'excludedArtists.0'],
      [[42], 'excludedArtists.0'],
    ] as const) {
      const error = captureSchemaError(() =>
        parseParsedConstraints(createValidConstraints({ excludedArtists })),
      );
      expect(error.issues.map((issue) => issue.path)).toEqual([path]);
    }
  });

  it('CA-2: rejects invalid root payloads with $root path and ZodError cause', () => {
    for (const payload of [null, undefined, 'invalid', 42, []]) {
      const error = captureSchemaError(() => parseParsedConstraints(payload));
      expect(error.schemaName).toBe('ParsedConstraints');
      expect(error.issues[0]?.path).toBe('$root');
      expect(error.cause).toBeInstanceOf(z.ZodError);
    }
  });
});

describe('parsePlanAndProposeOutput', () => {
  it('CA-3: trims all strings and normalizes Gemini-style null and empty optional fields', () => {
    const parsed = parsePlanAndProposeOutput({
      title: '  Midnight Neon Drive  ',
      moodSummary: '  Warm synth-pop for late hours.  ',
      constraints: {
        targetDurationSec: null,
        targetTrackCount: null,
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['  synthwave ', 'nocturnal  '],
        seedArtists: null,
        excludedArtists: [],
      },
      proposedTracks: [
        {
          artist: '  Daft Punk  ',
          title: '  Instant Crush  ',
          reason: '  Matches the nostalgic synth mood.  ',
        },
      ],
    });

    const expected: PlanAndProposeOutput = {
      title: 'Midnight Neon Drive',
      moodSummary: 'Warm synth-pop for late hours.',
      constraints: {
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['synthwave', 'nocturnal'],
      },
      proposedTracks: [
        {
          artist: 'Daft Punk',
          title: 'Instant Crush',
          reason: 'Matches the nostalgic synth mood.',
        },
      ],
    };

    expect(parsed).toEqual(expected);
    expect('targetDurationSec' in parsed.constraints).toBe(false);
    expect('targetTrackCount' in parsed.constraints).toBe(false);
    expect('seedArtists' in parsed.constraints).toBe(false);
    expect('excludedArtists' in parsed.constraints).toBe(false);
  });

  it('CA-2: accepts exact boundaries for proposedTracks (1 and 75) and trimmed max string lengths', () => {
    const single = parsePlanAndProposeOutput(
      createValidPlanPayload({
        title: `  ${'T'.repeat(MAX_PLAYLIST_TITLE_LENGTH)}  `,
        moodSummary: 'S'.repeat(MAX_MOOD_SUMMARY_LENGTH),
        proposedTracks: [
          {
            artist: 'A'.repeat(MAX_ARTIST_NAME_LENGTH),
            title: 'M'.repeat(MAX_TRACK_TITLE_LENGTH),
            reason: 'R'.repeat(MAX_TRACK_REASON_LENGTH),
          },
        ],
      }),
    );
    expect(single.title).toHaveLength(MAX_PLAYLIST_TITLE_LENGTH);
    expect(single.proposedTracks).toHaveLength(1);

    const maxBatch = parsePlanAndProposeOutput(
      createValidPlanPayload({
        proposedTracks: makeTracks(MAX_PROPOSED_TRACKS),
      }),
    );
    expect(maxBatch.proposedTracks).toHaveLength(75);
  });

  it('CA-3: ignores unknown keys in root, constraints, and tracks while the schema rejects them', () => {
    const payload = createValidPlanPayload({
      extra: true,
      constraints: createValidConstraints({ bpm: 120 }),
      proposedTracks: [createValidTrack({ isrc: 'USUM71703085' })],
    });

    expect(planAndProposeOutputSchema.safeParse(payload).success).toBe(false);
    expect(parsePlanAndProposeOutput(payload)).toEqual({
      ...createValidPlanPayload(),
      constraints: createValidConstraints(),
      proposedTracks: [createValidTrack()],
    });
  });

  it('CA-4: discards inherited Object.prototype keys in root, constraints, and tracks', () => {
    const payload = createValidPlanPayload({
      toString: 'extra',
      constructor: 'extra',
      valueOf: 'extra',
      constraints: createValidConstraints({
        toString: 'extra',
        constructor: 'extra',
        valueOf: 'extra',
      }),
      proposedTracks: [
        createValidTrack({
          toString: 'extra',
          constructor: 'extra',
          valueOf: 'extra',
        }),
      ],
    });

    const parsed = parsePlanAndProposeOutput(payload);
    expect(parsed).toEqual({
      ...createValidPlanPayload(),
      constraints: createValidConstraints(),
      proposedTracks: [createValidTrack()],
    });
    for (const key of ['toString', 'constructor', 'valueOf']) {
      expect(Object.hasOwn(parsed, key)).toBe(false);
      expect(Object.hasOwn(parsed.constraints, key)).toBe(false);
      expect(Object.hasOwn(parsed.proposedTracks[0] ?? {}, key)).toBe(false);
    }
  });

  it('CA-3: truncates long display texts without leaving trailing spaces', () => {
    const parsed = parsePlanAndProposeOutput(
      createValidPlanPayload({
        title: `  ${'T'.repeat(MAX_PLAYLIST_TITLE_LENGTH - 1)} tail`,
        moodSummary: 'S'.repeat(MAX_MOOD_SUMMARY_LENGTH + 1),
        proposedTracks: [createValidTrack({ reason: 'R'.repeat(MAX_TRACK_REASON_LENGTH + 1) })],
      }),
    );
    expect(parsed.title).toBe('T'.repeat(MAX_PLAYLIST_TITLE_LENGTH - 1));
    expect(parsed.moodSummary).toBe('S'.repeat(MAX_MOOD_SUMMARY_LENGTH));
    expect(parsed.proposedTracks[0]?.reason).toBe('R'.repeat(MAX_TRACK_REASON_LENGTH));
  });

  it('CA-3: never splits an emoji when truncating', () => {
    const parsed = parsePlanAndProposeOutput(
      createValidPlanPayload({ title: `${'T'.repeat(MAX_PLAYLIST_TITLE_LENGTH - 1)}🎧 mix` }),
    );
    expect(parsed.title).toBe('T'.repeat(MAX_PLAYLIST_TITLE_LENGTH - 1));
  });

  it('CA-3: drops only the invalid tracks and caps the batch after filtering', () => {
    const invalid = [
      null,
      'Daft Punk - Instant Crush',
      createValidTrack({ artist: '  ' }),
      createValidTrack({ title: 'M'.repeat(MAX_TRACK_TITLE_LENGTH + 1) }),
      createValidTrack({ artist: 'A'.repeat(MAX_ARTIST_NAME_LENGTH + 1) }),
      createValidTrack({ reason: undefined }),
    ];
    const tracks = makeTracks(MAX_PROPOSED_TRACKS + 1);

    const parsed = parsePlanAndProposeOutput(
      createValidPlanPayload({ proposedTracks: [...invalid, ...tracks] }),
    );
    expect(parsed.proposedTracks).toEqual(tracks.slice(0, MAX_PROPOSED_TRACKS));
  });

  it('CA-2: rejects proposedTracks and moodTags that are not arrays', () => {
    const error = captureSchemaError(() =>
      parsePlanAndProposeOutput(
        createValidPlanPayload({
          constraints: createValidConstraints({ moodTags: 'calm' }),
          proposedTracks: { 0: createValidTrack() },
        }),
      ),
    );
    expect(error.issues.map((issue) => issue.path).sort()).toEqual([
      'constraints.moodTags',
      'proposedTracks',
    ]);
  });

  it('CA-3: does not mutate the raw payload', () => {
    const payload = createValidPlanPayload({
      extra: true,
      proposedTracks: [createValidTrack({ artist: '' }), createValidTrack({ album: 'RAM' })],
    });
    const snapshot = structuredClone(payload);
    parsePlanAndProposeOutput(payload);
    expect(payload).toEqual(snapshot);
  });

  it('CA-2: rejects empty or whitespace-only strings with exact paths', () => {
    const cases: Array<{ payload: Record<string, unknown>; expectedPath: string }> = [
      { payload: createValidPlanPayload({ title: '   ' }), expectedPath: 'title' },
      { payload: createValidPlanPayload({ moodSummary: '' }), expectedPath: 'moodSummary' },
      {
        payload: createValidPlanPayload({
          proposedTracks: [createValidTrack({ artist: '   ' })],
        }),
        expectedPath: 'proposedTracks.0.artist',
      },
      {
        payload: createValidPlanPayload({
          proposedTracks: [createValidTrack({ title: '' })],
        }),
        expectedPath: 'proposedTracks.0.title',
      },
      {
        payload: createValidPlanPayload({
          proposedTracks: [createValidTrack({ reason: '   ' })],
        }),
        expectedPath: 'proposedTracks.0.reason',
      },
      {
        payload: createValidPlanPayload({
          constraints: createValidConstraints({ moodTags: ['   '] }),
        }),
        expectedPath: 'constraints.moodTags.0',
      },
    ];

    for (const testCase of cases) {
      const error = captureSchemaError(() => parsePlanAndProposeOutput(testCase.payload));
      expect(error.schemaName).toBe('PlanAndProposeOutput');
      expect(error.issues.map((issue) => issue.path)).toContain(testCase.expectedPath);
    }
  });

  it('CA-2: rejects invalid enum, wrong types, empty required arrays, and exceeded limits', () => {
    const invalidPayload = {
      title: 42,
      moodSummary: null,
      constraints: {
        allowExplicit: 'false',
        popularityBalance: 'underground',
        moodTags: [],
        seedArtists: 'Daft Punk',
        excludedArtists: Array.from(
          { length: MAX_EXCLUDED_ARTISTS + 1 },
          (_, i) => `Excl ${i + 1}`,
        ),
      },
      proposedTracks: [],
    };

    const error = captureSchemaError(() => parsePlanAndProposeOutput(invalidPayload));
    expect(error.schemaName).toBe('PlanAndProposeOutput');

    const paths = error.issues.map((issue) => issue.path);
    expect(paths).toContain('title');
    expect(paths).toContain('moodSummary');
    expect(paths).toContain('constraints.allowExplicit');
    expect(paths).toContain('constraints.popularityBalance');
    expect(paths).toContain('constraints.moodTags');
    expect(paths).toContain('constraints.seedArtists');
    expect(paths).toContain('constraints.excludedArtists');
    expect(paths).toContain('proposedTracks');

    for (const issue of error.issues) {
      expect(error.message).toContain(`- ${issue.path}: ${issue.message}`);
    }

    const overlongTrackFields = captureSchemaError(() =>
      parsePlanAndProposeOutput(
        createValidPlanPayload({
          proposedTracks: [
            {
              artist: 'A'.repeat(MAX_ARTIST_NAME_LENGTH + 1),
              title: 'M'.repeat(MAX_TRACK_TITLE_LENGTH + 1),
              reason: 'Fits.',
            },
          ],
        }),
      ),
    );
    expect(overlongTrackFields.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['proposedTracks.0.artist', 'proposedTracks.0.title']),
    );

    const overlongConstraintElements = captureSchemaError(() =>
      parsePlanAndProposeOutput(
        createValidPlanPayload({
          constraints: createValidConstraints({
            moodTags: ['t'.repeat(MAX_MOOD_TAG_LENGTH + 1)],
            excludedArtists: ['e'.repeat(MAX_ARTIST_NAME_LENGTH + 1)],
          }),
        }),
      ),
    );
    expect(overlongConstraintElements.schemaName).toBe('PlanAndProposeOutput');
    expect(overlongConstraintElements.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['constraints.moodTags.0', 'constraints.excludedArtists.0']),
    );
  });

  it('CA-2: rejects invalid root payloads with $root path and ZodError cause', () => {
    for (const payload of [null, undefined, 'bad', 123, []]) {
      const error = captureSchemaError(() => parsePlanAndProposeOutput(payload));
      expect(error.schemaName).toBe('PlanAndProposeOutput');
      expect(error.issues[0]?.path).toBe('$root');
      expect(error.cause).toBeInstanceOf(z.ZodError);
    }
  });
});

describe('parseFillGapsOutput', () => {
  it('CA-3: parses and trims valid FillGapsOutput payloads', () => {
    const parsed = parseFillGapsOutput(
      createValidFillGapsPayload({
        proposedTracks: [
          {
            artist: '  Kendrick Lamar  ',
            title: '  HUMBLE. ',
            reason: '  Energy pivot for gap fill.  ',
          },
        ],
      }),
    );

    const expected: FillGapsOutput = {
      proposedTracks: [
        {
          artist: 'Kendrick Lamar',
          title: 'HUMBLE.',
          reason: 'Energy pivot for gap fill.',
        },
      ],
    };

    expect(parsed).toEqual(expected);

    const maxBatch = parseFillGapsOutput({ proposedTracks: makeTracks(MAX_PROPOSED_TRACKS) });
    expect(maxBatch.proposedTracks).toHaveLength(75);
  });

  it('CA-3: ignores extra keys, drops invalid tracks, and caps oversized batches', () => {
    const tracks = makeTracks(MAX_PROPOSED_TRACKS + 1);
    const parsed = parseFillGapsOutput({
      retry: 1,
      proposedTracks: [createValidTrack({ title: '' }), ...tracks],
    });
    expect(parsed).toEqual({ proposedTracks: tracks.slice(0, MAX_PROPOSED_TRACKS) });
  });

  it('CA-4: discards inherited Object.prototype keys in root and tracks', () => {
    const parsed = parseFillGapsOutput({
      toString: 'extra',
      constructor: 'extra',
      valueOf: 'extra',
      proposedTracks: [
        createValidTrack({
          toString: 'extra',
          constructor: 'extra',
          valueOf: 'extra',
        }),
      ],
    });

    expect(parsed).toEqual({ proposedTracks: [createValidTrack()] });
    for (const key of ['toString', 'constructor', 'valueOf']) {
      expect(Object.hasOwn(parsed, key)).toBe(false);
      expect(Object.hasOwn(parsed.proposedTracks[0] ?? {}, key)).toBe(false);
    }
  });

  it('CA-2: rejects empty arrays and malformed root payloads', () => {
    const emptyError = captureSchemaError(() => parseFillGapsOutput({ proposedTracks: [] }));
    expect(emptyError.schemaName).toBe('FillGapsOutput');
    expect(emptyError.issues.map((issue) => issue.path)).toContain('proposedTracks');

    for (const payload of [null, undefined, 'bad', 123, []]) {
      const rootError = captureSchemaError(() => parseFillGapsOutput(payload));
      expect(rootError.schemaName).toBe('FillGapsOutput');
      expect(rootError.issues[0]?.path).toBe('$root');
      expect(rootError.cause).toBeInstanceOf(z.ZodError);
    }
  });
});
