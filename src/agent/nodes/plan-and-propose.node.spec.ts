import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { DomainException } from '@/common/errors';
import type { PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import type { GeminiBudgetConsumer } from '../gemini-budget.service';
import type { LlmProvider, LlmStructuredRequest } from '../llm.types';
import {
  MAX_USER_PROMPT_LENGTH,
  PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE,
  PLAN_AND_PROPOSE_SCHEMA_NAME,
  buildPlanAndProposeSystemPrompt,
  buildPlanAndProposeUserPrompt,
  calculateBufferedCandidateCount,
  countUnicodeCodePoints,
} from '../prompts/plan-and-propose.prompt';
import {
  MAX_TRACK_REASON_LENGTH,
  parsePlanAndProposeOutput,
  planAndProposeOutputSchema,
  type ProposedTrack,
} from '../schemas';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';
import {
  PLAN_AND_PROPOSE_NODE_NAME,
  createPlanAndProposeNode,
  type PlanAndProposeNodeFn,
  type PlanAndProposeNodeOptions,
} from './plan-and-propose.node';

const BASE_TRACK_FIXTURES: readonly ProposedTrack[] = [
  {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
  },
  {
    artist: 'Tame Impala',
    title: 'Let It Happen',
    reason: 'Hypnotic psychedelic progression with smooth energy.',
  },
  {
    artist: 'Soda Stereo',
    title: 'De Música Ligera',
    reason: 'Iconic Spanish rock anthem with immediate momentum.',
  },
  {
    artist: 'Khruangbin',
    title: 'Time (You and I)',
    reason: 'Warm groove-driven guitar line suited for relaxed focus.',
  },
  {
    artist: 'Julieta Venegas',
    title: 'Limón y Sal',
    reason: 'Bright acoustic phrasing balancing the emotional arc.',
  },
  {
    artist: 'Beach House',
    title: 'Space Song',
    reason: 'Dreamy slow-burning atmosphere for late-night listening.',
  },
  {
    artist: 'Parcels',
    title: 'Tieduprightnow',
    reason: 'Crisp funk-pop rhythm that keeps steady pacing.',
  },
  {
    artist: 'Men I Trust',
    title: 'Show Me How',
    reason: 'Soft bassline and understated vocals for calm concentration.',
  },
  {
    artist: 'Cerati',
    title: 'Crimen',
    reason: 'Melancholic rock ballad with refined studio dynamics.',
  },
  {
    artist: 'The Midnight',
    title: 'Sunset',
    reason: 'Classic synthwave melody tailored for night drives.',
  },
  {
    artist: 'Kavinsky',
    title: 'Nightcall',
    reason: 'Dark retro-electronic staple with cinematic tension.',
  },
  {
    artist: 'Röyksopp',
    title: 'Eple',
    reason: 'Crisp downtempo electronic textures without clutter.',
  },
  {
    artist: 'Café Tacvba',
    title: 'Eres',
    reason: 'Warm alternative classic carrying gentle nostalgia.',
  },
  {
    artist: 'Air',
    title: 'La Femme d’Argent',
    reason: 'Instrumental chillout opener that settles the tempo.',
  },
  {
    artist: 'Zoé',
    title: 'Labios Rotos',
    reason: 'Atmospheric Spanish alt-rock track with smooth flow.',
  },
  {
    artist: 'Mac DeMarco',
    title: 'Chamber of Reflection',
    reason: 'Lo-fi melancholic synths ideal for quiet sessions.',
  },
  {
    artist: 'Fito Páez',
    title: 'Mariposa Tecknicolor',
    reason: 'Timeless upbeat classic grounding the sequence.',
  },
  {
    artist: 'M83',
    title: 'Midnight City',
    reason: 'Soaring synth hook elevating the closing stretch.',
  },
];

function createTracks(count: number): ProposedTrack[] {
  return Array.from({ length: count }, (_, index) => {
    const fixture = BASE_TRACK_FIXTURES[index % BASE_TRACK_FIXTURES.length]!;
    if (index < BASE_TRACK_FIXTURES.length) {
      return { ...fixture };
    }
    return {
      artist: `${fixture.artist} ${Math.floor(index / BASE_TRACK_FIXTURES.length) + 1}`,
      title: `${fixture.title} Part ${index + 1}`,
      reason: fixture.reason,
    };
  });
}

function createInitialState(
  prompt: string,
  overrides: Partial<PlaylistGraphStateType> = {},
): PlaylistGraphStateType {
  return {
    prompt,
    title: '',
    moodSummary: '',
    constraints: null,
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: [],
    unresolvedProposals: [],
    attribution: {
      providers: [],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: [],
    rejectedTracks: [],
    gapReport: null,
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: {
      llmCalls: 0,
      fallbackUsedCount: 0,
      startedAtMs: 0,
    },
    finalPlaylist: null,
    ...overrides,
  };
}

interface FakeLlmProviderHarness {
  provider: LlmProvider;
  requests: LlmStructuredRequest<unknown>[];
  generateStructured: ReturnType<typeof vi.fn<(request: LlmStructuredRequest<unknown>) => void>>;
}

function createFakeLlmProvider(options: {
  rawResponse?: unknown;
  error?: Error;
}): FakeLlmProviderHarness {
  const requests: LlmStructuredRequest<unknown>[] = [];
  const generateStructured = vi.fn<(request: LlmStructuredRequest<unknown>) => void>((request) => {
    requests.push(request);
  });

  const provider: LlmProvider = {
    generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
      generateStructured(request);
      if (options.error !== undefined) {
        return Promise.reject(options.error);
      }
      const parsed = request.parse
        ? request.parse(options.rawResponse)
        : request.schema.parse(options.rawResponse);
      return Promise.resolve(parsed);
    },
  };

  return {
    provider,
    requests,
    generateStructured,
  };
}

function createValidRawPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Indie tranquilo para trabajar',
    moodSummary: 'Selección serena con guitarras suaves y sin letras explícitas.',
    constraints: {
      targetDurationSec: 2700,
      targetTrackCount: null,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['indie', 'calm', 'focus'],
      seedArtists: null,
      excludedArtists: null,
    },
    proposedTracks: createTracks(18),
    ...overrides,
  };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('plan-and-propose.node', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('exports and types', () => {
    it('CA-4: exports PLAN_AND_PROPOSE_NODE_NAME and matches the LangGraph node contract types', () => {
      expect(PLAN_AND_PROPOSE_NODE_NAME).toBe('plan_and_propose');

      expectTypeOf<PlanAndProposeNodeOptions>().toEqualTypeOf<{
        temperature?: number;
        timeoutMs?: number;
        now?: () => number;
        metrics?: PipelineMetricsRecorder;
        geminiBudget?: GeminiBudgetConsumer;
      }>();

      expectTypeOf<PlanAndProposeNodeFn>().toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          config?: LangGraphRunnableConfig,
        ) => Promise<PlaylistGraphUpdateType>
      >();

      const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
      const node = createPlanAndProposeNode(fake.provider);
      expectTypeOf(node).toEqualTypeOf<PlanAndProposeNodeFn>();
    });
  });

  describe('CA-1: single structured LLM call and state update', () => {
    it('CA-1: invokes generateStructured once with exact prompt, schema, parser, and default temperature and returns full state update', async () => {
      const prompt = '  45 minutos de indie tranquilo para trabajar sin letras explícitas  ';
      const rawPlan = createValidRawPlan();
      const fake = createFakeLlmProvider({ rawResponse: rawPlan });
      const node = createPlanAndProposeNode(fake.provider, {
        now: () => 1_700_000_001_000,
      });

      const update = await node(createInitialState(prompt));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      const request = fake.requests[0]!;
      expect(request.systemPrompt).toBe(buildPlanAndProposeSystemPrompt());
      expect(request.userPrompt).toBe(buildPlanAndProposeUserPrompt(prompt.trim()));
      expect(request.schema).toBe(planAndProposeOutputSchema);
      expect(request.schemaName).toBe(PLAN_AND_PROPOSE_SCHEMA_NAME);
      expect(request.parse).toBe(parsePlanAndProposeOutput);
      expect(request.temperature).toBe(PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE);
      expect('timeoutMs' in request).toBe(false);
      expect('signal' in request).toBe(false);

      const expectedTracks = createTracks(18);
      expect(update).toEqual({
        title: 'Indie tranquilo para trabajar',
        moodSummary: 'Selección serena con guitarras suaves y sin letras explícitas.',
        constraints: {
          targetDurationSec: 2700,
          allowExplicit: false,
          popularityBalance: 'balanced',
          moodTags: ['indie', 'calm', 'focus'],
        },
        pendingProposals: expectedTracks,
        proposedTracks: expectedTracks,
        metrics: {
          llmCallsDelta: 1,
          startedAtMs: 1_700_000_001_000,
        },
      });
      expect(update.pendingProposals).not.toBe(update.proposedTracks);
    });
  });

  describe('CA-2: constraint regimes normalization', () => {
    it('CA-2: handles duration-only requests omitting targetTrackCount and keeping allowExplicit false', async () => {
      const prompt = '45 minutos de indie tranquilo para trabajar sin letras explícitas';
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          constraints: {
            targetDurationSec: 2700,
            targetTrackCount: null,
            allowExplicit: false,
            popularityBalance: 'balanced',
            moodTags: ['indie', 'calm', 'focus'],
            seedArtists: ['Khruangbin'],
            excludedArtists: null,
          },
          proposedTracks: createTracks(18),
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState(prompt));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.constraints).toEqual({
        targetDurationSec: 2700,
        allowExplicit: false,
        popularityBalance: 'balanced',
        moodTags: ['indie', 'calm', 'focus'],
        seedArtists: ['Khruangbin'],
      });
      expect('targetTrackCount' in update.constraints!).toBe(false);
      expect('excludedArtists' in update.constraints!).toBe(false);
      expect(update.pendingProposals).toHaveLength(18);
      expect(update.proposedTracks).toHaveLength(18);
    });

    it('CA-2: handles count-only requests omitting targetDurationSec and preserving popularityBalance hits', async () => {
      const prompt = '8 canciones de rock en español clásico, solo hits';
      const bufferedCount = calculateBufferedCandidateCount(8);
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          title: 'Clásicos del rock en español',
          moodSummary: 'Ocho himnos esenciales del rock en español.',
          constraints: {
            targetDurationSec: null,
            targetTrackCount: 8,
            allowExplicit: true,
            popularityBalance: 'hits',
            moodTags: ['rock', 'classic', 'spanish'],
            seedArtists: null,
            excludedArtists: null,
          },
          proposedTracks: createTracks(bufferedCount),
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState(prompt));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(bufferedCount).toBe(12);
      expect(update.constraints).toEqual({
        targetTrackCount: 8,
        allowExplicit: true,
        popularityBalance: 'hits',
        moodTags: ['rock', 'classic', 'spanish'],
      });
      expect('targetDurationSec' in update.constraints!).toBe(false);
      expect(update.pendingProposals).toHaveLength(12);
    });

    it('CA-2: handles default 10-15 requests normalizing both null targets and keeping excludedArtists', async () => {
      const prompt = 'late-night melancholic synthwave drive, no Drake';
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          title: 'Late-Night Synthwave Drive',
          moodSummary: 'Moody neon-lit electronics for quiet highway hours.',
          constraints: {
            targetDurationSec: null,
            targetTrackCount: null,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['synthwave', 'melancholic', 'nocturnal'],
            seedArtists: null,
            excludedArtists: ['Drake'],
          },
          proposedTracks: createTracks(18),
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState(prompt));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.constraints).toEqual({
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: ['synthwave', 'melancholic', 'nocturnal'],
        excludedArtists: ['Drake'],
      });
      expect('targetDurationSec' in update.constraints!).toBe(false);
      expect('targetTrackCount' in update.constraints!).toBe(false);
      expect(update.pendingProposals).toHaveLength(18);
    });

    it('CA-2: preserves both targetTrackCount and targetDurationSec when both are requested', async () => {
      const prompt = '10 songs for a 35 minute run, discovery';
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          title: '35-Minute Discovery Run',
          moodSummary: 'Ten fresh upbeat picks paced for a steady run.',
          constraints: {
            targetDurationSec: 2100,
            targetTrackCount: 10,
            allowExplicit: true,
            popularityBalance: 'discovery',
            moodTags: ['running', 'discovery', 'upbeat'],
            seedArtists: null,
            excludedArtists: null,
          },
          proposedTracks: createTracks(14),
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState(prompt));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.constraints).toEqual({
        targetDurationSec: 2100,
        targetTrackCount: 10,
        allowExplicit: true,
        popularityBalance: 'discovery',
        moodTags: ['running', 'discovery', 'upbeat'],
      });
      expect(update.pendingProposals).toHaveLength(14);
    });
  });

  describe('repair, deduplication, and buffer tolerance', () => {
    it('CA-1: repairs minor LLM payload defects via parsePlanAndProposeOutput without failing or retrying', async () => {
      const overlongReason = 'x'.repeat(MAX_TRACK_REASON_LENGTH + 45);
      const fake = createFakeLlmProvider({
        rawResponse: {
          title: 'Synthwave Repair Test',
          moodSummary: 'Repaired cleanly by parsePlanAndProposeOutput.',
          extraRootField: 'should-be-dropped',
          constraints: {
            targetDurationSec: null,
            targetTrackCount: 10,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['synthwave', 'night'],
            seedArtists: [],
            excludedArtists: null,
            extraConstraintField: true,
          },
          proposedTracks: [
            {
              artist: 'Daft Punk',
              title: 'Instant Crush',
              reason: overlongReason,
              extraTrackField: 123,
            },
            {
              artist: '',
              title: 'Broken Track',
              reason: 'Should be filtered out as malformed.',
            },
            {
              artist: 'Tame Impala',
              title: 'Let It Happen',
              reason: 'Valid track retained after repair.',
            },
          ],
        },
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState('10 synthwave tracks'));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.constraints).toEqual({
        targetTrackCount: 10,
        allowExplicit: true,
        popularityBalance: 'balanced',
        moodTags: ['synthwave', 'night'],
      });
      expect('targetDurationSec' in update.constraints!).toBe(false);
      expect('seedArtists' in update.constraints!).toBe(false);
      const pendingProposals = update.pendingProposals;
      if (!Array.isArray(pendingProposals)) {
        throw new Error('Expected pendingProposals to be an array');
      }
      expect(pendingProposals).toHaveLength(2);
      expect(pendingProposals[0]!.reason).toHaveLength(MAX_TRACK_REASON_LENGTH);
      expect(pendingProposals[1]!.title).toBe('Let It Happen');
    });

    it('CA-1: deduplicates duplicate proposals across casing and accents while preserving live variants', async () => {
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          proposedTracks: [
            {
              artist: 'Soda Stereo',
              title: 'De Musica Ligera',
              reason: 'First studio occurrence.',
            },
            {
              artist: '  SODA STEREO  ',
              title: 'De Música Ligera',
              reason: 'Duplicate that must be removed.',
            },
            {
              artist: 'Soda Stereo',
              title: 'De Música Ligera (En Vivo)',
              reason: 'Distinct live variant that must be preserved.',
            },
            {
              artist: 'Julieta Venegas',
              title: 'Limón y Sal',
              reason: 'Second unique song.',
            },
          ],
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState('rock en español con versión en vivo'));

      const expected: ProposedTrack[] = [
        {
          artist: 'Soda Stereo',
          title: 'De Musica Ligera',
          reason: 'First studio occurrence.',
        },
        {
          artist: 'Soda Stereo',
          title: 'De Música Ligera (En Vivo)',
          reason: 'Distinct live variant that must be preserved.',
        },
        {
          artist: 'Julieta Venegas',
          title: 'Limón y Sal',
          reason: 'Second unique song.',
        },
      ];
      expect(update.pendingProposals).toEqual(expected);
      expect(update.proposedTracks).toEqual(expected);
      expect(update.pendingProposals).not.toBe(update.proposedTracks);
    });

    it('CA-1: accepts valid responses with fewer candidates than the +40% buffer without throwing or retrying', async () => {
      const fake = createFakeLlmProvider({
        rawResponse: createValidRawPlan({
          constraints: {
            targetDurationSec: null,
            targetTrackCount: 10,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['indie'],
            seedArtists: null,
            excludedArtists: null,
          },
          proposedTracks: createTracks(6),
        }),
      });
      const node = createPlanAndProposeNode(fake.provider);

      const update = await node(createInitialState('10 indie tracks'));

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.pendingProposals).toHaveLength(6);
      expect(update.proposedTracks).toHaveLength(6);
      if (!update.metrics || !('llmCallsDelta' in update.metrics)) {
        throw new Error('Expected metrics update with llmCallsDelta');
      }
      expect(update.metrics.llmCallsDelta).toBe(1);
    });
  });

  describe('options, metrics clock, and AbortSignal', () => {
    it('CA-4: respects explicit finite temperature including 0 and forwards timeoutMs and config.signal', async () => {
      const controller = new AbortController();
      const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
      const node = createPlanAndProposeNode(fake.provider, {
        temperature: 0,
        timeoutMs: 8_500,
      });

      await node(createInitialState('calm acoustic morning'), { signal: controller.signal });

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.temperature).toBe(0);
      expect(fake.requests[0]!.timeoutMs).toBe(8_500);
      expect(fake.requests[0]!.signal).toBe(controller.signal);
    });

    it('CA-4: falls back to PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE when temperature is NaN, Infinity, or undefined', async () => {
      for (const invalidTemperature of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        undefined,
      ]) {
        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider, { temperature: invalidTemperature });

        await node(createInitialState('chill focus beats'));

        expect(fake.requests[0]!.temperature).toBe(PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE);
      }
    });

    it.each([
      { input: -0.5, expected: 0 },
      { input: -2, expected: 0 },
      { input: 0, expected: 0 },
      { input: 2, expected: 2 },
      { input: 3, expected: 2 },
    ])(
      'CA-4: clamps finite temperature $input to $expected within [0, 2]',
      async ({ input, expected }) => {
        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider, { temperature: input });

        await node(createInitialState('chill focus beats'));

        expect(fake.requests[0]!.temperature).toBe(expected);
      },
    );

    it('CA-4: sets metrics.startedAtMs from options.now when state.metrics.startedAtMs <= 0', async () => {
      for (const initialStartedAt of [0, -10]) {
        const now = vi.fn(() => 1_700_000_009_999);
        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider, { now });

        const update = await node(
          createInitialState('evening jazz', {
            metrics: {
              llmCalls: 0,
              fallbackUsedCount: 0,
              startedAtMs: initialStartedAt,
            },
          }),
        );

        expect(now).toHaveBeenCalledTimes(1);
        expect(update.metrics).toEqual({
          llmCallsDelta: 1,
          startedAtMs: 1_700_000_009_999,
        });
      }
    });

    it('CA-4: omits metrics.startedAtMs when state.metrics.startedAtMs is already positive', async () => {
      const now = vi.fn(() => 1_700_000_009_999);
      const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
      const node = createPlanAndProposeNode(fake.provider, { now });

      const update = await node(
        createInitialState('evening jazz', {
          metrics: {
            llmCalls: 0,
            fallbackUsedCount: 0,
            startedAtMs: 1_700_000_000_500,
          },
        }),
      );

      expect(now).not.toHaveBeenCalled();
      expect(update.metrics).toEqual({ llmCallsDelta: 1 });
      expect('startedAtMs' in update.metrics!).toBe(false);
    });
  });

  describe('early local prompt validation', () => {
    it('CA-4: rejects empty or whitespace-only prompts with VALIDATION_ERROR (400) and zero LLM calls', async () => {
      for (const invalidPrompt of ['', '   \n\t  ']) {
        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider);

        const error = await captureRejection(node(createInitialState(invalidPrompt)));

        expect(error).toBeInstanceOf(DomainException);
        const domainError = error as DomainException;
        expect(domainError.code).toBe('VALIDATION_ERROR');
        expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
        expect(domainError.message).toBe('Prompt must not be empty');
        expect(fake.generateStructured).not.toHaveBeenCalled();
      }
    });

    it('CA-4: rejects prompts longer than MAX_USER_PROMPT_LENGTH after trimming with VALIDATION_ERROR (400) and zero LLM calls', async () => {
      const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
      const node = createPlanAndProposeNode(fake.provider);
      const tooLong = 'a'.repeat(MAX_USER_PROMPT_LENGTH + 1);

      const error = await captureRejection(node(createInitialState(tooLong)));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('VALIDATION_ERROR');
      expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(domainError.message).toBe(
        `Prompt must not exceed ${MAX_USER_PROMPT_LENGTH} characters`,
      );
      expect(fake.generateStructured).not.toHaveBeenCalled();
    });

    it('CA-4: accepts boundary prompts of 1 and exactly MAX_USER_PROMPT_LENGTH trimmed characters', async () => {
      const boundaryMax = `   ${'a'.repeat(MAX_USER_PROMPT_LENGTH)}   `;
      for (const validPrompt of ['a', boundaryMax]) {
        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider);

        await node(createInitialState(validPrompt));

        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
        expect(fake.requests[0]!.userPrompt).toBe(
          buildPlanAndProposeUserPrompt(validPrompt.trim()),
        );
      }
    });
  });

  describe('CA-3: Unicode code point prompt validation', () => {
    it('CA-3: counts Unicode code points accurately for empty, ASCII, accented, and astral emoji strings', () => {
      expect(countUnicodeCodePoints('')).toBe(0);
      expect(countUnicodeCodePoints('indie rock')).toBe(10);
      expect(countUnicodeCodePoints('música café ñ')).toBe(13);
      expect(countUnicodeCodePoints('😀')).toBe(1);
      expect(countUnicodeCodePoints('  😀café  ')).toBe(9);
      const mixed1000 = `${'😀'.repeat(501)}café${'a'.repeat(495)}`;
      expect(mixed1000.length).toBe(1501);
      expect(countUnicodeCodePoints(mixed1000)).toBe(1000);
    });

    it.each([
      {
        codePoints: MAX_USER_PROMPT_LENGTH - 1,
        trimmed: `${'😀'.repeat(501)}café${'a'.repeat(494)}`,
        expectedUtf16Length: 1500,
      },
      {
        codePoints: MAX_USER_PROMPT_LENGTH,
        trimmed: `${'😀'.repeat(501)}café${'a'.repeat(495)}`,
        expectedUtf16Length: 1501,
      },
    ])(
      'CA-3: accepts mixed Unicode prompt of $codePoints code points after trim even when UTF-16 length > 1000',
      async ({ codePoints, trimmed, expectedUtf16Length }) => {
        const rawPrompt = `  ${trimmed}  `;
        expect(Array.from(trimmed).length).toBe(codePoints);
        expect(trimmed.length).toBe(expectedUtf16Length);
        expect(trimmed.length).toBeGreaterThan(MAX_USER_PROMPT_LENGTH);

        const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
        const node = createPlanAndProposeNode(fake.provider);

        await node(createInitialState(rawPrompt));

        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
        expect(fake.requests[0]!.userPrompt).toBe(buildPlanAndProposeUserPrompt(trimmed));
      },
    );

    it('CA-3: rejects mixed Unicode prompt of 1001 code points after trim with VALIDATION_ERROR (400) and zero LLM calls', async () => {
      const trimmed = `${'😀'.repeat(501)}café${'a'.repeat(496)}`;
      const rawPrompt = `  ${trimmed}  `;
      expect(Array.from(trimmed).length).toBe(MAX_USER_PROMPT_LENGTH + 1);
      expect(trimmed.length).toBe(1502);

      const fake = createFakeLlmProvider({ rawResponse: createValidRawPlan() });
      const node = createPlanAndProposeNode(fake.provider);

      const error = await captureRejection(node(createInitialState(rawPrompt)));

      expect(error).toBeInstanceOf(DomainException);
      const domainError = error as DomainException;
      expect(domainError.code).toBe('VALIDATION_ERROR');
      expect(domainError.getStatus()).toBe(HttpStatus.BAD_REQUEST);
      expect(domainError.message).toBe(
        `Prompt must not exceed ${MAX_USER_PROMPT_LENGTH} characters`,
      );
      expect(fake.generateStructured).not.toHaveBeenCalled();
    });
  });

  describe('CA-3: transparent provider error propagation', () => {
    it('CA-3: propagates LLM_QUOTA_EXCEEDED (429), LLM_UNAVAILABLE (504/503), and unexpected errors unchanged without retrying', async () => {
      const providerErrors: readonly Error[] = [
        new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'LLM quota exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
          { retryAfterSec: 30 },
        ),
        new DomainException('LLM_UNAVAILABLE', 'LLM request timed out', HttpStatus.GATEWAY_TIMEOUT),
        new DomainException(
          'LLM_UNAVAILABLE',
          'LLM returned invalid structured output',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
        new Error('unexpected'),
      ];

      for (const providerError of providerErrors) {
        const fake = createFakeLlmProvider({ error: providerError });
        const node = createPlanAndProposeNode(fake.provider);

        const caught = await captureRejection(node(createInitialState('indie rock for coding')));

        expect(caught).toBe(providerError);
        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      }
    });
  });
});
