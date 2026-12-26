import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  DEEZER_ATTRIBUTION,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import type { GeminiBudgetConsumer } from '../gemini-budget.service';
import type { LlmProvider, LlmStructuredRequest } from '../llm.types';
import {
  FILL_GAPS_DEFAULT_TEMPERATURE,
  FILL_GAPS_SCHEMA_NAME,
  buildFillGapsPrompt,
} from '../prompts/fill-gaps.prompt';
import {
  AgentSchemaError,
  MAX_LLM_RETRIES,
  MAX_TRACK_REASON_LENGTH,
  fillGapsOutputSchema,
  parseFillGapsOutput,
  type ParsedConstraints,
  type ProposedTrack,
} from '../schemas';
import type { PlaylistGapReport, PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';
import {
  FILL_GAPS_NODE_NAME,
  createFillGapsNode,
  filterNewFillGapsProposals,
} from './fill-gaps.node';
import type { FillGapsNodeFn, FillGapsNodeOptions } from './fill-gaps.node';
import { runWithRetryBudget } from './retry-budget';

const DEFAULT_CONSTRAINTS: ParsedConstraints = {
  targetTrackCount: 3,
  allowExplicit: false,
  popularityBalance: 'balanced',
  moodTags: ['indie', 'dreamy'],
  excludedArtists: ['Drake'],
};

const DEFAULT_GAP_REPORT: PlaylistGapReport = {
  satisfied: false,
  missingTracks: 1,
  missingDurationSec: 0,
  reason: 'insufficient_tracks',
};

function makeProposal(overrides: Partial<ProposedTrack> = {}): ProposedTrack {
  return {
    artist: 'Phoenix',
    title: '1901',
    reason: 'Bright indie synth energy matching the playlist mood.',
    ...overrides,
  };
}

function makeResolvedTrack(overrides: Partial<ResolvedCatalogTrack> = {}): ResolvedCatalogTrack {
  return {
    isrc: 'FRZ010900010',
    deezerTrackId: '1001',
    title: 'Midnight City',
    artist: 'M83',
    album: 'Hurry Up, We Are Dreaming',
    durationSec: 243,
    explicit: false,
    popularityRank: 850000,
    coverUrl: 'https://cdn-images.dzcdn.net/images/cover/abc/500x500.jpg',
    previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/1/abc.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/1001',
    reason: 'Atmospheric synth anthem for night drives.',
    ...overrides,
  };
}

function makeUnresolvedProposal(
  overrides: Partial<UnresolvedCatalogProposal> = {},
): UnresolvedCatalogProposal {
  return {
    proposal: {
      artist: 'Ghost Artist',
      title: 'Phantom Song',
      reason: 'Fits the dreamy vibe.',
    },
    reason: 'not_found',
    ...overrides,
  };
}

function makeState(overrides: Partial<PlaylistGraphStateType> = {}): PlaylistGraphStateType {
  const validatedTrack = makeResolvedTrack({
    deezerTrackId: '1',
    artist: 'M83',
    title: 'Midnight City',
    durationSec: 243,
  });

  return {
    prompt: 'Three dreamy indie songs without explicit lyrics and no Drake',
    title: 'Dreamy Indie Night',
    moodSummary: 'Soft nocturnal synths and clean indie melodies.',
    constraints: { ...DEFAULT_CONSTRAINTS },
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: [validatedTrack],
    unresolvedProposals: [],
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: [validatedTrack],
    rejectedTracks: [],
    gapReport: { ...DEFAULT_GAP_REPORT },
    retryCount: 0,
    retryOutcome: 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1_700_000_000_000,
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
  implementation?: (request: LlmStructuredRequest<unknown>) => Promise<unknown>;
}): FakeLlmProviderHarness {
  const requests: LlmStructuredRequest<unknown>[] = [];
  const generateStructured = vi.fn<(request: LlmStructuredRequest<unknown>) => void>((request) => {
    requests.push(request);
  });

  const provider: LlmProvider = {
    generateStructured<T>(request: LlmStructuredRequest<T>): Promise<T> {
      generateStructured(request);
      if (options.implementation !== undefined) {
        return options.implementation(request) as Promise<T>;
      }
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

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('fill-gaps.node', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected real network call in fill-gaps.node.spec.ts');
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('exports and types', () => {
    it('CA-2: exports FILL_GAPS_NODE_NAME and matches the LangGraph node contract types', () => {
      expect(FILL_GAPS_NODE_NAME).toBe('fill_gaps');

      expectTypeOf<FillGapsNodeOptions>().toEqualTypeOf<{
        temperature?: number;
        timeoutMs?: number;
        now?: () => number;
        minRemainingBudgetMs?: number;
        retryReserveMs?: number;
        metrics?: PipelineMetricsRecorder;
        geminiBudget?: GeminiBudgetConsumer;
      }>();

      expectTypeOf<FillGapsNodeFn>().toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          config?: LangGraphRunnableConfig,
        ) => Promise<PlaylistGraphUpdateType>
      >();

      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
      const node = createFillGapsNode(fake.provider);
      expectTypeOf(node).toEqualTypeOf<FillGapsNodeFn>();
    });
  });

  describe('CA-2: filterNewFillGapsProposals', () => {
    it('CA-2: removes internal duplicates and matches already present across proposed, resolved, rejected, and unresolved lists', () => {
      const state = {
        proposedTracks: [makeProposal({ artist: 'Soda Stereo', title: 'De Música Ligera' })],
        resolvedTracks: [
          makeResolvedTrack({
            deezerTrackId: '10',
            artist: 'Tame Impala',
            title: 'Let It Happen',
          }),
        ],
        rejectedTracks: [
          makeResolvedTrack({
            deezerTrackId: '11',
            artist: 'Childish Gambino',
            title: 'Redbone',
            explicit: true,
          }),
        ],
        unresolvedProposals: [
          makeUnresolvedProposal({
            proposal: { artist: 'Café Tacvba', title: 'Eres', reason: 'Missing in catalog' },
            reason: 'not_found',
          }),
        ],
      };

      const freshFirst = makeProposal({
        artist: 'Beach House',
        title: 'Space Song',
        reason: 'Dreamy replacement track.',
      });
      const freshLiveVariant = makeProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        reason: 'Distinct live version kept by variant-aware fallback key.',
      });
      const freshSecond = makeProposal({
        artist: 'Parcels',
        title: 'Tieduprightnow',
        reason: 'Groovy clean closer.',
      });

      const candidates: ProposedTrack[] = [
        // Duplicados contra proposedTracks (acentos, mayúsculas, edición entre paréntesis)
        makeProposal({ artist: '  SODA STEREO  ', title: 'De Musica Ligera (Remastered)' }),
        // Duplicado contra resolvedTracks (paréntesis de edición)
        makeProposal({ artist: 'tame impala', title: 'Let It Happen (Radio Edit)' }),
        // Duplicado contra rejectedTracks
        makeProposal({ artist: 'Childish Gambino', title: 'Redbone' }),
        // Duplicado contra unresolvedProposals (acentos)
        makeProposal({ artist: 'Cafe Tacvba', title: 'Eres (2015 Remaster)' }),
        // Nuevas válidas + duplicado interno de freshFirst
        freshFirst,
        makeProposal({
          artist: 'BEACH HOUSE',
          title: 'Space Song (Deluxe Edition)',
          reason: 'Internal duplicate that must be dropped.',
        }),
        freshLiveVariant,
        freshSecond,
      ];

      const result = filterNewFillGapsProposals(candidates, state);

      expect(result).toEqual([freshFirst, freshLiveVariant, freshSecond]);
    });

    it('CA-2: falls back to lowercase artist::title comparison when buildTrackFallbackKey returns null', () => {
      const state = {
        proposedTracks: [makeProposal({ artist: '!!!', title: '???' })],
        resolvedTracks: [],
        rejectedTracks: [],
        unresolvedProposals: [],
      };
      const novel = makeProposal({ artist: 'Air', title: 'Sexy Boy' });

      const result = filterNewFillGapsProposals(
        [makeProposal({ artist: '  !!!  ', title: '  ???  ' }), novel],
        state,
      );

      expect(result).toEqual([novel]);
    });

    it('CA-2: returns an empty array when candidates are empty or all already attempted', () => {
      const state = {
        proposedTracks: [makeProposal({ artist: 'M83', title: 'Midnight City' })],
        resolvedTracks: [],
        rejectedTracks: [],
        unresolvedProposals: [],
      };

      expect(filterNewFillGapsProposals([], state)).toEqual([]);
      expect(
        filterNewFillGapsProposals(
          [makeProposal({ artist: 'M83', title: 'Midnight City' })],
          state,
        ),
      ).toEqual([]);
    });
  });

  describe('CA-2: successful structured call and state update', () => {
    it('CA-2: calls generateStructured once with exact prompt, schema, parser, and default temperature and filters duplicates', async () => {
      const existing = makeResolvedTrack({
        deezerTrackId: '1',
        artist: 'M83',
        title: 'Midnight City',
      });
      const rejected = makeResolvedTrack({
        deezerTrackId: '2',
        artist: 'Drake',
        title: 'Gods Plan',
        explicit: true,
      });
      const unresolved = makeUnresolvedProposal({
        proposal: { artist: 'Ghost Band', title: 'Lost Track', reason: 'Not found' },
        reason: 'not_found',
      });
      const state = makeState({
        proposedTracks: [
          makeProposal({ artist: 'M83', title: 'Midnight City' }),
          makeProposal({ artist: 'Drake', title: 'Gods Plan' }),
          makeProposal({ artist: 'Ghost Band', title: 'Lost Track' }),
        ],
        resolvedTracks: [existing, rejected],
        validatedTracks: [existing],
        rejectedTracks: [rejected],
        unresolvedProposals: [unresolved],
        gapReport: {
          satisfied: false,
          missingTracks: 2,
          missingDurationSec: 0,
          reason: 'insufficient_tracks',
        },
        retryCount: 0,
      });

      const freshTrackA = makeProposal({ artist: 'Phoenix', title: '1901' });
      const freshTrackB = makeProposal({ artist: 'Alvvays', title: 'Archie, Marry Me' });
      const fake = createFakeLlmProvider({
        rawResponse: {
          proposedTracks: [
            makeProposal({ artist: 'M83', title: 'Midnight City' }),
            freshTrackA,
            makeProposal({ artist: 'phoenix', title: '1901 (Remastered)' }),
            freshTrackB,
          ],
        },
      });
      const node = createFillGapsNode(fake.provider);

      const update = await node(state);

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      const request = fake.requests[0];
      expect(request).toBeDefined();
      if (!request) {
        throw new Error('Expected generateStructured request');
      }

      const expectedPrompt = buildFillGapsPrompt({
        ...state,
        gapReport: state.gapReport ?? DEFAULT_GAP_REPORT,
      });
      expect(request.systemPrompt).toBe(expectedPrompt.systemPrompt);
      expect(request.userPrompt).toBe(expectedPrompt.userPrompt);
      expect(request.schema).toBe(fillGapsOutputSchema);
      expect(request.schemaName).toBe(FILL_GAPS_SCHEMA_NAME);
      expect(request.parse).toBe(parseFillGapsOutput);
      expect(request.temperature).toBe(FILL_GAPS_DEFAULT_TEMPERATURE);
      expect('timeoutMs' in request).toBe(false);
      expect('signal' in request).toBe(false);

      expect(update).toEqual({
        pendingProposals: [freshTrackA, freshTrackB],
        proposedTracks: [freshTrackA, freshTrackB],
        retryCount: 1,
        retryOutcome: 'succeeded',
        metrics: { llmCallsDelta: 1 },
      });
      expect(update.pendingProposals).not.toBe(update.proposedTracks);
    });

    it('CA-2: repairs minor LLM payload defects via parseFillGapsOutput before filtering', async () => {
      const overlongReason = 'r'.repeat(MAX_TRACK_REASON_LENGTH + 30);
      const fake = createFakeLlmProvider({
        rawResponse: {
          extraField: 'ignored',
          proposedTracks: [
            {
              artist: 'Beach House',
              title: 'Silver Soul',
              reason: overlongReason,
              extraTrackField: true,
            },
            {
              artist: '',
              title: 'Broken Entry',
              reason: 'Should be dropped by parser.',
            },
          ],
        },
      });
      const node = createFillGapsNode(fake.provider);

      const update = await node(makeState());

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      const pendingProposals = update.pendingProposals;
      expect(Array.isArray(pendingProposals)).toBe(true);
      if (!Array.isArray(pendingProposals)) {
        throw new Error('Expected pendingProposals to be an array');
      }
      expect(pendingProposals).toHaveLength(1);
      expect(pendingProposals[0]?.artist).toBe('Beach House');
      expect(pendingProposals[0]?.reason).toHaveLength(MAX_TRACK_REASON_LENGTH);
      expect(update.retryCount).toBe(1);
      expect(update.retryOutcome).toBe('succeeded');
      expect(update.metrics).toEqual({ llmCallsDelta: 1 });
    });

    it('CA-2: emits empty pendingProposals and proposedTracks while incrementing retryCount when LLM only returns duplicates', async () => {
      const fake = createFakeLlmProvider({
        rawResponse: {
          proposedTracks: [
            makeProposal({ artist: 'M83', title: 'Midnight City' }),
            makeProposal({ artist: 'm83', title: 'Midnight City (Radio Edit)' }),
          ],
        },
      });
      const node = createFillGapsNode(fake.provider);

      const update = await node(makeState());

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update).toEqual({
        pendingProposals: [],
        proposedTracks: [],
        retryCount: 1,
        retryOutcome: 'succeeded',
        metrics: { llmCallsDelta: 1 },
      });
    });

    it('CA-2: forwards explicit temperature, timeoutMs, and config.signal and clamps temperature to [0, 2]', async () => {
      const controller = new AbortController();
      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
      const node = createFillGapsNode(fake.provider, {
        temperature: 0,
        timeoutMs: 9_000,
      });

      await node(makeState(), { signal: controller.signal });

      expect(fake.requests).toHaveLength(1);
      const request = fake.requests[0];
      expect(request?.temperature).toBe(0);
      expect(request?.timeoutMs).toBe(9_000);
      expect(request?.signal).toBe(controller.signal);

      for (const { input, expected } of [
        { input: -0.5, expected: 0 },
        { input: 2, expected: 2 },
        { input: 3.5, expected: 2 },
        { input: Number.NaN, expected: FILL_GAPS_DEFAULT_TEMPERATURE },
        { input: Number.POSITIVE_INFINITY, expected: FILL_GAPS_DEFAULT_TEMPERATURE },
        { input: Number.NEGATIVE_INFINITY, expected: FILL_GAPS_DEFAULT_TEMPERATURE },
        { input: undefined, expected: FILL_GAPS_DEFAULT_TEMPERATURE },
      ]) {
        const harness = createFakeLlmProvider({
          rawResponse: { proposedTracks: [makeProposal()] },
        });
        const fillNode = createFillGapsNode(harness.provider, { temperature: input });
        await fillNode(makeState());
        expect(harness.requests[0]?.temperature).toBe(expected);
      }
    });
  });

  describe('CA-4: defense-in-depth guards', () => {
    it('CA-4: returns empty pendingProposals with zero LLM calls when retryCount >= MAX_LLM_RETRIES', async () => {
      for (const retryCount of [MAX_LLM_RETRIES, MAX_LLM_RETRIES + 1]) {
        const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
        const node = createFillGapsNode(fake.provider);

        const update = await node(makeState({ retryCount }));

        expect(fake.generateStructured).not.toHaveBeenCalled();
        expect(update).toEqual({ pendingProposals: [] });
      }
    });

    it('CA-4: returns empty pendingProposals with zero LLM calls when retryOutcome is not not_needed', async () => {
      for (const retryOutcome of ['skipped_budget', 'succeeded', 'failed'] as const) {
        const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
        const node = createFillGapsNode(fake.provider);

        const update = await node(makeState({ retryCount: 0, retryOutcome }));

        expect(fake.generateStructured).not.toHaveBeenCalled();
        expect(update).toEqual({ pendingProposals: [] });
      }
    });

    it('CA-4: returns empty pendingProposals with zero LLM calls when gapReport is null or already satisfied', async () => {
      for (const gapReport of [
        null,
        { satisfied: true, missingTracks: 0, missingDurationSec: 0 },
      ] as const) {
        const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
        const node = createFillGapsNode(fake.provider);

        const update = await node(makeState({ gapReport }));

        expect(fake.generateStructured).not.toHaveBeenCalled();
        expect(update).toEqual({ pendingProposals: [] });
      }
    });
  });

  describe('CA-5: graceful degradation and strict error propagation', () => {
    it.each([
      {
        label: 'LLM_QUOTA_EXCEEDED (429)',
        error: new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'LLM quota exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
          { retryAfterSec: 30 },
        ),
      },
      {
        label: 'LLM_UNAVAILABLE (503)',
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'LLM unavailable',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      },
      {
        label: 'LLM_UNAVAILABLE (504)',
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'LLM request timed out',
          HttpStatus.GATEWAY_TIMEOUT,
        ),
      },
      {
        label: 'LLM_UNAVAILABLE (503 invalid structured output)',
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'LLM returned invalid structured output',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      },
      {
        label: 'AgentSchemaError',
        error: new AgentSchemaError('FillGapsOutput', [
          { path: 'proposedTracks', message: 'Required', code: 'invalid_type' },
        ]),
      },
    ])(
      'CA-5: degrades gracefully on $label when validatedTracks has tracks from pass 1 and signal is not aborted',
      async ({ error }) => {
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const controller = new AbortController();
        const fake = createFakeLlmProvider({ error });
        const node = createFillGapsNode(fake.provider);

        const update = await node(makeState(), { signal: controller.signal });

        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(update).toEqual({
          pendingProposals: [],
          retryCount: 1,
          retryOutcome: 'failed',
          metrics: { llmCallsDelta: 1 },
        });
      },
    );

    it('CA-5: propagates LLM_QUOTA_EXCEEDED, LLM_UNAVAILABLE, and AgentSchemaError unchanged when validatedTracks is empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errors = [
        new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'LLM quota exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
        ),
        new DomainException('LLM_UNAVAILABLE', 'LLM request timed out', HttpStatus.GATEWAY_TIMEOUT),
        new DomainException(
          'LLM_UNAVAILABLE',
          'LLM returned invalid structured output',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
        new AgentSchemaError('FillGapsOutput', [
          { path: 'proposedTracks', message: 'Required', code: 'invalid_type' },
        ]),
      ];

      for (const providerError of errors) {
        const fake = createFakeLlmProvider({ error: providerError });
        const node = createFillGapsNode(fake.provider);

        const caught = await captureRejection(
          node(makeState({ validatedTracks: [], resolvedTracks: [] })),
        );

        expect(caught).toBe(providerError);
        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      }
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('CA-5: propagates errors unchanged when config.signal is already aborted even if validatedTracks is non-empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      controller.abort();

      const abortError = new DOMException('Request aborted', 'AbortError');
      const quotaError = new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'LLM quota exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
      );
      const unavailableError = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
      const invalidOutputError = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM returned invalid structured output',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
      const schemaError = new AgentSchemaError('FillGapsOutput', [
        { path: 'proposedTracks', message: 'Required', code: 'invalid_type' },
      ]);

      for (const providerError of [
        quotaError,
        unavailableError,
        invalidOutputError,
        schemaError,
        abortError,
      ]) {
        const fake = createFakeLlmProvider({ error: providerError });
        const node = createFillGapsNode(fake.provider);

        const caught = await captureRejection(node(makeState(), { signal: controller.signal }));

        expect(caught).toBe(providerError);
        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      }
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('CA-5: propagates non-recoverable DomainException and unexpected errors unchanged even when validatedTracks is non-empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const errors = [
        new DomainException(
          'CATALOG_UNAVAILABLE',
          'Catalog unavailable',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
        new Error('Unexpected failure'),
      ];

      for (const providerError of errors) {
        const fake = createFakeLlmProvider({ error: providerError });
        const node = createFillGapsNode(fake.provider);

        const caught = await captureRejection(node(makeState()));

        expect(caught).toBe(providerError);
        expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      }
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-2: deadline budget guard', () => {
    it('CA-2: skips LLM retry when validatedTracks is non-empty and remaining budget is below 2000 ms', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
      const fixedNow = 1_700_000_010_000;
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
      });

      const update = await node(makeState({ retryCount: 0 }), {
        configurable: { deadlineAtMs: fixedNow + 1_999 },
      });

      expect(fake.generateStructured).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(update).toEqual({
        retryOutcome: 'skipped_budget',
        pendingProposals: [],
      });
      expect('retryCount' in update).toBe(false);
      expect('metrics' in update).toBe(false);
    });

    it('CA-2: honors custom minRemainingBudgetMs and executes LLM retry when remaining budget is sufficient', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const freshProposal = makeProposal({ artist: 'Beach House', title: 'Space Song' });
      const fixedNow = 1_700_000_010_000;

      const skippedFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const skippedNode = createFillGapsNode(skippedFake.provider, {
        now: () => fixedNow,
        minRemainingBudgetMs: 3_000,
      });

      const skippedUpdate = await skippedNode(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 2_500 },
      });

      expect(skippedFake.generateStructured).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(skippedUpdate).toEqual({ retryOutcome: 'skipped_budget', pendingProposals: [] });
      expect('retryCount' in skippedUpdate).toBe(false);
      expect('metrics' in skippedUpdate).toBe(false);

      const allowedFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const allowedNode = createFillGapsNode(allowedFake.provider, {
        now: () => fixedNow,
        minRemainingBudgetMs: 3_000,
      });

      const allowedUpdate = await allowedNode(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 3_000 },
      });

      expect(allowedFake.generateStructured).toHaveBeenCalledTimes(1);
      expect(allowedUpdate.pendingProposals).toEqual([freshProposal]);
      expect(allowedUpdate.retryCount).toBe(1);
      expect(allowedUpdate.retryOutcome).toBe('succeeded');
      expect(allowedUpdate.metrics).toEqual({ llmCallsDelta: 1 });
    });

    it('CA-2: still calls LLM when validatedTracks is empty even if remaining budget is below 2000 ms', async () => {
      const freshProposal = makeProposal({ artist: 'Phoenix', title: '1901' });
      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [freshProposal] } });
      const fixedNow = 1_700_000_010_000;
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
      });

      const update = await node(makeState({ validatedTracks: [], resolvedTracks: [] }), {
        configurable: { deadlineAtMs: fixedNow + 500 },
      });

      expect(fake.generateStructured).toHaveBeenCalledTimes(1);
      expect(update.pendingProposals).toEqual([freshProposal]);
      expect(update.retryCount).toBe(1);
      expect(update.retryOutcome).toBe('succeeded');
      expect(update.metrics).toEqual({ llmCallsDelta: 1 });
    });
  });

  describe('CA-3 & CA-4: bounded retry budget', () => {
    it('CA-3: caps timeoutMs to 1100 ms when 2100 ms remain and passes a local AbortSignal with validatedTracks', async () => {
      const fixedNow = 1_700_000_010_000;
      const freshProposal = makeProposal({ artist: 'Beach House', title: 'Space Song' });
      const controller = new AbortController();

      // Sin options.timeoutMs explícito: debe acotarse al presupuesto de reintento (2100 - 1000 = 1100 ms).
      const defaultTimeoutFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const defaultTimeoutNode = createFillGapsNode(defaultTimeoutFake.provider, {
        now: () => fixedNow,
      });

      await defaultTimeoutNode(makeState(), {
        signal: controller.signal,
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      const defaultReq = defaultTimeoutFake.requests[0];
      expect(defaultReq?.timeoutMs).toBe(1_100);
      expect(defaultReq?.signal).toBeInstanceOf(AbortSignal);
      expect(defaultReq?.signal).not.toBe(controller.signal);
      expect(defaultReq?.signal?.aborted).toBe(false);

      // Con options.timeoutMs mayor (8000 ms): debe acotarse a 1100 ms.
      const largeTimeoutFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const largeTimeoutNode = createFillGapsNode(largeTimeoutFake.provider, {
        now: () => fixedNow,
        timeoutMs: 8_000,
      });

      await largeTimeoutNode(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      expect(largeTimeoutFake.requests[0]?.timeoutMs).toBe(1_100);

      // Con options.timeoutMs menor (500 ms): debe respetar el menor valor.
      const smallTimeoutFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const smallTimeoutNode = createFillGapsNode(smallTimeoutFake.provider, {
        now: () => fixedNow,
        timeoutMs: 500,
      });

      await smallTimeoutNode(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      expect(smallTimeoutFake.requests[0]?.timeoutMs).toBe(500);

      // Con retryReserveMs personalizado (500 ms): 2100 - 500 = 1600 ms.
      const customReserveFake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const customReserveNode = createFillGapsNode(customReserveFake.provider, {
        now: () => fixedNow,
        timeoutMs: 8_000,
        retryReserveMs: 500,
      });

      await customReserveNode(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      expect(customReserveFake.requests[0]?.timeoutMs).toBe(1_600);
    });

    it('CA-3: skips retry with zero LLM calls when retryRemainingMs <= 0 even if remainingMs meets minRemainingBudgetMs', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fixedNow = 1_700_000_010_000;
      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
        minRemainingBudgetMs: 1_000,
        retryReserveMs: 1_000,
      });

      const update = await node(makeState(), {
        configurable: { deadlineAtMs: fixedNow + 1_000 },
      });

      expect(fake.generateStructured).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(update).toEqual({
        retryOutcome: 'skipped_budget',
        pendingProposals: [],
      });
      expect('retryCount' in update).toBe(false);
      expect('metrics' in update).toBe(false);
    });

    it('CA-4: aborts local signal, degrades gracefully, and clears timers when Gemini hangs past retryRemainingMs', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      const fake = createFakeLlmProvider({
        implementation: (request) => {
          capturedSignal = request.signal;
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (request.signal?.aborted) {
              onAbort();
              return;
            }
            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
        timeoutMs: 8_000,
      });

      const pending = node(makeState(), {
        signal: controller.signal,
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      await vi.advanceTimersByTimeAsync(1_099);
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(capturedSignal?.aborted).toBe(true);

      const update = await pending;
      expect(controller.signal.aborted).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(update).toEqual({
        retryCount: 1,
        retryOutcome: 'failed',
        pendingProposals: [],
        metrics: { llmCallsDelta: 1 },
      });
    });

    it('CA-4: propagates abort error without degrading when config.signal aborts before the local retry budget expires', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      const fake = createFakeLlmProvider({
        implementation: (request) => {
          capturedSignal = request.signal;
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (request.signal?.aborted) {
              onAbort();
              return;
            }
            request.signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
        timeoutMs: 8_000,
      });

      const pending = captureRejection(
        node(makeState(), {
          signal: controller.signal,
          configurable: { deadlineAtMs: fixedNow + 2_100 },
        }),
      );

      await vi.advanceTimersByTimeAsync(100);
      controller.abort();

      const caught = await pending;
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe('AbortError');
      expect(capturedSignal?.aborted).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('CA-3: keeps full deadline budget without reserve clipping when validatedTracks is empty', async () => {
      const fixedNow = 1_700_000_010_000;
      const freshProposal = makeProposal({ artist: 'Phoenix', title: '1901' });
      const controller = new AbortController();

      const fake = createFakeLlmProvider({
        rawResponse: { proposedTracks: [freshProposal] },
      });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
        timeoutMs: 8_000,
      });

      await node(makeState({ validatedTracks: [], resolvedTracks: [] }), {
        signal: controller.signal,
        configurable: { deadlineAtMs: fixedNow + 2_100 },
      });

      const request = fake.requests[0];
      expect(request?.timeoutMs).toBe(8_000);
      expect(request?.signal).toBe(controller.signal);
    });

    it('CA-4: neutralizes late rejection without unhandledRejection when a provider ignores signal after local retry timeout', async () => {
      vi.useFakeTimers();
      const externalController = new AbortController();
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      let capturedSignal: AbortSignal | undefined;
      let rejectLate!: (reason: unknown) => void;
      const lateWork = new Promise<string>((_resolve, reject) => {
        rejectLate = reject;
      });

      try {
        const pending = runWithRetryBudget(
          (signal) => {
            capturedSignal = signal;
            // Simula un proveedor que ignora la señal de aborto y rechaza tarde.
            return lateWork;
          },
          1_100,
          externalController.signal,
        );

        await vi.advanceTimersByTimeAsync(1_100);
        const result = await pending;

        expect(result).toEqual({ timedOut: true });
        expect(capturedSignal?.aborted).toBe(true);
        expect(externalController.signal.aborted).toBe(false);
        expect(vi.getTimerCount()).toBe(0);

        vi.useRealTimers();
        rejectLate(new Error('late provider failure after timeout'));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });

        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });
  });

  describe('CA-1 & CA-2: structured logging and requestId correlation', () => {
    const ALLOWED_LOG_KEYS = new Set([
      'event',
      'requestId',
      'stage',
      'provider',
      'code',
      'status',
      'durationMs',
    ]);

    function parseWarnEntry(call: unknown[] | undefined): {
      raw: string;
      parsed: Record<string, unknown>;
    } {
      const firstArg = call?.[0];
      expect(typeof firstArg).toBe('string');
      const raw = typeof firstArg === 'string' ? firstArg : '';
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const key of Object.keys(parsed)) {
        expect(ALLOWED_LOG_KEYS.has(key)).toBe(true);
      }
      if ('durationMs' in parsed) {
        expect(typeof parsed.durationMs).toBe('number');
        expect(Number.isInteger(parsed.durationMs)).toBe(true);
        expect(parsed.durationMs as number).toBeGreaterThanOrEqual(0);
      }
      return { raw, parsed };
    }

    it('CA-1: emits structured SKIPPED_BUDGET warning with requestId and no prompt or track markers', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fixedNow = 1_700_000_010_000;
      const fake = createFakeLlmProvider({ rawResponse: { proposedTracks: [makeProposal()] } });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
      });

      const sensitiveTrack = makeResolvedTrack({
        artist: 'ARTIST_MARKER_SKIP_115',
        title: 'TITLE_MARKER_SKIP_115',
      });
      await runWithRequestContext({ requestId: 'req-fill-skip-115' }, () =>
        node(
          makeState({
            prompt: 'PROMPT_MARKER_SKIP_115',
            resolvedTracks: [sensitiveTrack],
            validatedTracks: [sensitiveTrack],
          }),
          { configurable: { deadlineAtMs: fixedNow + 1_500 } },
        ),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toEqual({
        event: 'stage_degradation',
        requestId: 'req-fill-skip-115',
        stage: 'fill_gaps',
        provider: 'gemini',
        code: 'SKIPPED_BUDGET',
      });
      expect(raw).not.toContain('PROMPT_MARKER_SKIP_115');
      expect(raw).not.toContain('ARTIST_MARKER_SKIP_115');
      expect(raw).not.toContain('TITLE_MARKER_SKIP_115');
    });

    it('CA-1: emits structured TIMEOUT warning with requestId and no prompt or track markers', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fake = createFakeLlmProvider({
        implementation: (request) =>
          new Promise((_resolve, reject) => {
            request.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('GEMINI_TIMEOUT_MARKER_115', 'AbortError')),
              { once: true },
            );
          }),
      });
      const node = createFillGapsNode(fake.provider, {
        now: () => fixedNow,
      });

      const sensitiveTrack = makeResolvedTrack({
        artist: 'ARTIST_MARKER_TIMEOUT_115',
        title: 'TITLE_MARKER_TIMEOUT_115',
      });
      const pending = runWithRequestContext({ requestId: 'req-fill-timeout-115' }, () =>
        node(
          makeState({
            prompt: 'PROMPT_MARKER_TIMEOUT_115',
            resolvedTracks: [sensitiveTrack],
            validatedTracks: [sensitiveTrack],
          }),
          { configurable: { deadlineAtMs: fixedNow + 2_100 } },
        ),
      );

      await vi.advanceTimersByTimeAsync(1_100);
      await pending;

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toMatchObject({
        event: 'stage_degradation',
        requestId: 'req-fill-timeout-115',
        stage: 'fill_gaps',
        provider: 'gemini',
        code: 'TIMEOUT',
      });
      expect(parsed.durationMs).toEqual(expect.any(Number));
      expect(raw).not.toContain('PROMPT_MARKER_TIMEOUT_115');
      expect(raw).not.toContain('ARTIST_MARKER_TIMEOUT_115');
      expect(raw).not.toContain('TITLE_MARKER_TIMEOUT_115');
      expect(raw).not.toContain('GEMINI_TIMEOUT_MARKER_115');
    });

    it.each([
      {
        label: 'LLM_QUOTA_EXCEEDED',
        error: new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'GEMINI_UPSTREAM_QUOTA_MARKER_115',
          HttpStatus.TOO_MANY_REQUESTS,
        ),
        expectedCode: 'LLM_QUOTA_EXCEEDED',
        marker: 'GEMINI_UPSTREAM_QUOTA_MARKER_115',
      },
      {
        label: 'LLM_UNAVAILABLE',
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'GEMINI_UPSTREAM_UNAVAIL_MARKER_115',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
        expectedCode: 'LLM_UNAVAILABLE',
        marker: 'GEMINI_UPSTREAM_UNAVAIL_MARKER_115',
      },
      {
        label: 'AgentSchemaError mapped to INVALID_OUTPUT',
        error: new AgentSchemaError('FillGapsOutput', [
          {
            path: 'proposedTracks',
            message: 'GEMINI_SCHEMA_MARKER_115',
            code: 'invalid_type',
          },
        ]),
        expectedCode: 'INVALID_OUTPUT',
        marker: 'GEMINI_SCHEMA_MARKER_115',
      },
    ])(
      'CA-1: emits structured warning for recoverable error $label with requestId and no markers',
      async ({ error, expectedCode, marker }) => {
        const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const fake = createFakeLlmProvider({ error });
        const node = createFillGapsNode(fake.provider);
        const sensitiveTrack = makeResolvedTrack({
          artist: 'ARTIST_MARKER_ERR_115',
          title: 'TITLE_MARKER_ERR_115',
        });

        await runWithRequestContext({ requestId: `req-fill-${expectedCode}` }, () =>
          node(
            makeState({
              prompt: 'PROMPT_MARKER_ERR_115',
              resolvedTracks: [sensitiveTrack],
              validatedTracks: [sensitiveTrack],
            }),
          ),
        );

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
        expect(parsed).toMatchObject({
          event: 'stage_degradation',
          requestId: `req-fill-${expectedCode}`,
          stage: 'fill_gaps',
          provider: 'gemini',
          code: expectedCode,
        });
        expect(parsed.durationMs).toEqual(expect.any(Number));
        expect(raw).not.toContain(marker);
        expect(raw).not.toContain('PROMPT_MARKER_ERR_115');
        expect(raw).not.toContain('ARTIST_MARKER_ERR_115');
        expect(raw).not.toContain('TITLE_MARKER_ERR_115');
      },
    );

    it('CA-2: omits requestId cleanly when fill_gaps logs outside a request context', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fake = createFakeLlmProvider({
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'OUTSIDE_FILL_GAPS_MARKER',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      });
      const node = createFillGapsNode(fake.provider);

      await node(makeState());

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect('requestId' in parsed).toBe(false);
      expect(parsed).toMatchObject({
        event: 'stage_degradation',
        stage: 'fill_gaps',
        provider: 'gemini',
        code: 'LLM_UNAVAILABLE',
      });
      expect(raw).not.toContain('OUTSIDE_FILL_GAPS_MARKER');
    });
  });
});
