import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import { HttpStatus, Logger } from '@nestjs/common';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogResolutionResult,
  type CatalogResolveOptions,
  type CatalogService,
  type CatalogTrackProposal,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { PipelineMetricsRecorder } from '@/common/pipeline-metrics';
import { runWithRequestContext } from '@/common/request-context';
import type { ParsedConstraints, ProposedTrack } from '../schemas';
import {
  mergeResolvedTracks,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from '../state';
import {
  PERMANENT_UNRESOLVED_REASONS,
  RESOLVE_CATALOG_NODE_NAME,
  createResolveCatalogNode,
  selectProposalsToResolve,
  type CatalogResolver,
  type ResolveCatalogNodeFn,
  type ResolveCatalogNodeOptions,
} from './resolve-catalog.node';

const DEFAULT_CONSTRAINTS: ParsedConstraints = {
  allowExplicit: true,
  popularityBalance: 'balanced',
  moodTags: ['indie', 'focus'],
};

function createProposal(overrides: Partial<ProposedTrack> = {}): ProposedTrack {
  return {
    artist: 'Daft Punk',
    title: 'Instant Crush',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
    ...overrides,
  };
}

function createTrack(overrides: Partial<ResolvedCatalogTrack> = {}): ResolvedCatalogTrack {
  return {
    isrc: 'GBDUW1300024',
    deezerTrackId: '67238735',
    title: 'Instant Crush',
    artist: 'Daft Punk',
    album: 'Random Access Memories',
    durationSec: 337,
    explicit: false,
    popularityRank: 850000,
    coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/instant-crush/500x500.jpg',
    previewUrl: 'https://cdns-preview-d.dzcdn.net/stream/c-instant-crush.mp3',
    previewSource: 'deezer',
    externalUrl: 'https://www.deezer.com/track/67238735',
    reason: 'Nostalgic synth-pop pulse matching the reflective mood.',
    ...overrides,
  };
}

function createInitialState(
  overrides: Partial<PlaylistGraphStateType> = {},
): PlaylistGraphStateType {
  return {
    prompt: 'indie electronic focus session',
    title: 'Late Focus',
    moodSummary: 'Warm synths and calm rhythms for deep work.',
    constraints: { ...DEFAULT_CONSTRAINTS },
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
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1_700_000_000_000,
    },
    finalPlaylist: null,
    ...overrides,
  };
}

function createResolutionResult(
  overrides: Partial<CatalogResolutionResult> = {},
): CatalogResolutionResult {
  const tracks = overrides.tracks ?? [];
  const unresolved = overrides.unresolved ?? [];
  const fallbackUsedCount =
    overrides.stats?.fallbackUsedCount ??
    tracks.filter((track) => track.previewSource === 'itunes').length;
  const missingPreviewCount =
    overrides.stats?.missingPreviewCount ?? tracks.filter((track) => !track.previewUrl).length;

  return {
    tracks,
    unresolved,
    stats: overrides.stats ?? {
      proposedCount: tracks.length + unresolved.length,
      resolvedCount: tracks.length,
      fallbackUsedCount,
      missingPreviewCount,
    },
    attribution: overrides.attribution ?? {
      deezer: DEEZER_ATTRIBUTION,
      providers: fallbackUsedCount > 0 ? ['deezer', 'itunes'] : tracks.length > 0 ? ['deezer'] : [],
      ...(fallbackUsedCount > 0 ? { itunes: ITUNES_ATTRIBUTION } : {}),
    },
  };
}

interface FakeCatalogResolverHarness {
  resolver: CatalogResolver;
  resolveBatch: ReturnType<
    typeof vi.fn<
      (
        proposals: readonly CatalogTrackProposal[],
        options?: CatalogResolveOptions,
      ) => Promise<CatalogResolutionResult>
    >
  >;
}

function createFakeCatalogResolver(
  implementation: (
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ) => Promise<CatalogResolutionResult>,
): FakeCatalogResolverHarness {
  const resolveBatch = vi.fn(implementation);
  return {
    resolver: { resolveBatch },
    resolveBatch,
  };
}

function getFirstCall(
  mockFn: FakeCatalogResolverHarness['resolveBatch'],
): [readonly CatalogTrackProposal[], CatalogResolveOptions | undefined] {
  const firstCall = mockFn.mock.calls[0];
  if (!firstCall) {
    throw new Error('Expected resolveBatch to have been called at least once');
  }
  return [firstCall[0], firstCall[1]];
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

describe('resolve-catalog.node', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('CA-4: exports and type contracts', () => {
    it('CA-4: exports RESOLVE_CATALOG_NODE_NAME, PERMANENT_UNRESOLVED_REASONS, and matches LangGraph contracts', () => {
      expect(RESOLVE_CATALOG_NODE_NAME).toBe('resolve_catalog');
      expect(PERMANENT_UNRESOLVED_REASONS).toEqual([
        'invalid_proposal',
        'not_found',
        'no_match',
        'unknown_duration',
      ]);

      expectTypeOf<CatalogService>().toExtend<CatalogResolver>();

      expectTypeOf<ResolveCatalogNodeOptions>().toEqualTypeOf<{
        resolveOptions?: Omit<CatalogResolveOptions, 'allowExplicit'>;
        now?: () => number;
        retryReserveMs?: number;
        metrics?: PipelineMetricsRecorder;
      }>();

      expectTypeOf<ResolveCatalogNodeFn>().toEqualTypeOf<
        (
          state: PlaylistGraphStateType,
          config?: LangGraphRunnableConfig,
        ) => Promise<PlaylistGraphUpdateType>
      >();

      const fake = createFakeCatalogResolver(() => Promise.resolve(createResolutionResult()));
      const node = createResolveCatalogNode(fake.resolver);
      expectTypeOf(node).toEqualTypeOf<ResolveCatalogNodeFn>();
      expectTypeOf(selectProposalsToResolve).returns.toEqualTypeOf<ProposedTrack[]>();
    });
  });

  describe('CA-2: selectProposalsToResolve helper', () => {
    it('CA-2: deduplicates repeated proposals across casing/accents/spacing while preserving conditional live variants', () => {
      const studioFirst = createProposal({
        artist: 'Soda Stereo',
        title: 'De Musica Ligera',
        reason: 'First studio occurrence.',
      });
      const studioDup = createProposal({
        artist: '  SODA STEREO  ',
        title: 'De Música Ligera',
        reason: 'Duplicate entry that should be dropped.',
      });
      const liveVariant = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera (En Vivo)',
        reason: 'Distinct live version that must remain.',
      });
      const tameImpala = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Hypnotic psychedelic progression.',
      });

      const pendingProposals = [studioFirst, studioDup, liveVariant, tameImpala];
      const snapshot = structuredClone(pendingProposals);

      const selected = selectProposalsToResolve(
        createInitialState({
          pendingProposals,
        }),
      );

      expect(selected).toEqual([studioFirst, liveVariant, tameImpala]);
      expect(pendingProposals).toEqual(snapshot);
    });

    it('CA-2: omits proposals already present in resolvedTracks including feat. credits and remastered labels', () => {
      const alreadyResolvedRemastered = createProposal({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Already resolved with remastered label.',
      });
      const alreadyResolvedFeat = createProposal({
        artist: 'Dr. Dre',
        title: 'Still D.R.E.',
        reason: 'Already resolved with featuring credit.',
      });
      const newProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Still needs catalog resolution.',
      });

      const resolvedTracks = [
        createTrack({
          artist: 'Daft Punk',
          title: 'Instant Crush (Remastered)',
          explicit: false,
        }),
        createTrack({
          isrc: 'USIR19902111',
          deezerTrackId: '1109731',
          artist: 'Dr. Dre (feat. Snoop Dogg)',
          title: 'Still D.R.E.',
          explicit: false,
        }),
      ];
      const resolvedSnapshot = structuredClone(resolvedTracks);

      const selected = selectProposalsToResolve(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: true },
          pendingProposals: [alreadyResolvedRemastered, alreadyResolvedFeat, newProposal],
          resolvedTracks,
        }),
      );

      expect(selected).toEqual([newProposal]);
      expect(resolvedTracks).toEqual(resolvedSnapshot);
    });

    it('CA-2: keeps retrying an explicit resolvedTrack when allowExplicit is false, and skips it when true or constraints is null', () => {
      const humbleProposal = createProposal({
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        reason: 'Retry to find a clean radio version.',
      });
      const cleanProposal = createProposal({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'Already clean and resolved.',
      });

      const resolvedTracks = [
        createTrack({
          isrc: 'USUM71703085',
          deezerTrackId: '350171281',
          artist: 'Kendrick Lamar',
          title: 'HUMBLE.',
          explicit: true,
        }),
        createTrack({
          artist: 'Daft Punk',
          title: 'Instant Crush',
          explicit: false,
        }),
      ];

      const whenDisallowExplicit = selectProposalsToResolve(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: false },
          pendingProposals: [humbleProposal, cleanProposal],
          resolvedTracks,
        }),
      );
      expect(whenDisallowExplicit).toEqual([humbleProposal]);

      const whenAllowExplicit = selectProposalsToResolve(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: true },
          pendingProposals: [humbleProposal, cleanProposal],
          resolvedTracks,
        }),
      );
      expect(whenAllowExplicit).toEqual([]);

      const whenConstraintsNull = selectProposalsToResolve(
        createInitialState({
          constraints: null,
          pendingProposals: [humbleProposal, cleanProposal],
          resolvedTracks,
        }),
      );
      expect(whenConstraintsNull).toEqual([]);
    });

    it('CA-2: skips permanently unresolved proposals (not_found, no_match, invalid_proposal) while keeping deezer_error retryable', () => {
      const notFound = createProposal({
        artist: 'Unknown Band',
        title: 'Phantom Song',
        reason: 'Previously not found.',
      });
      const noMatch = createProposal({
        artist: 'Soda Stereo',
        title: 'Música Ligera Fake Cover',
        reason: 'Previously failed matching.',
      });
      const invalid = createProposal({
        artist: '   ',
        title: 'Untitled',
        reason: 'Previously invalid.',
      });
      const deezerError = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Previously failed with transient Deezer error.',
      });

      const unresolvedProposals: UnresolvedCatalogProposal[] = [
        { proposal: notFound, reason: 'not_found' },
        { proposal: noMatch, reason: 'no_match' },
        { proposal: invalid, reason: 'invalid_proposal' },
        { proposal: deezerError, reason: 'deezer_error' },
      ];
      const unresolvedSnapshot = structuredClone(unresolvedProposals);

      const selected = selectProposalsToResolve(
        createInitialState({
          pendingProposals: [notFound, noMatch, invalid, deezerError],
          unresolvedProposals,
        }),
      );

      expect(selected).toEqual([deezerError]);
      expect(unresolvedProposals).toEqual(unresolvedSnapshot);
    });

    it('CA-2: handles symbol-only titles without false collisions and deduplicates exact symbol-only repeats', () => {
      const divide = createProposal({
        artist: 'Ed Sheeran',
        title: '÷',
        reason: 'Symbol-only album title track.',
      });
      const divideDup = createProposal({
        artist: '  ed sheeran ',
        title: '÷',
        reason: 'Exact repeat that should deduplicate.',
      });
      const bangs = createProposal({
        artist: 'Ed Sheeran',
        title: '!!!',
        reason: 'Different symbol-only title must not collide.',
      });

      const selected = selectProposalsToResolve(
        createInitialState({
          pendingProposals: [divide, divideDup, bangs],
        }),
      );

      expect(selected).toEqual([divide, bangs]);
    });
  });

  describe('CA-1: catalog resolution, allowExplicit forwarding, and reason preservation', () => {
    it('CA-1: forwards allowExplicit false, true, or omits it when constraints is null, and returns the state delta', async () => {
      const proposal = createProposal();
      const resolvedTrack = createTrack({ reason: proposal.reason });

      const cases: Array<{
        constraints: ParsedConstraints | null;
        expectHasKey: boolean;
        expectedValue?: boolean;
      }> = [
        {
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: false },
          expectHasKey: true,
          expectedValue: false,
        },
        {
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: true },
          expectHasKey: true,
          expectedValue: true,
        },
        {
          constraints: null,
          expectHasKey: false,
        },
      ];

      for (const testCase of cases) {
        const fake = createFakeCatalogResolver(() =>
          Promise.resolve(
            createResolutionResult({
              tracks: [resolvedTrack],
              stats: {
                proposedCount: 1,
                resolvedCount: 1,
                fallbackUsedCount: 0,
                missingPreviewCount: 0,
              },
            }),
          ),
        );
        const node = createResolveCatalogNode(fake.resolver);

        const update = await node(
          createInitialState({
            constraints: testCase.constraints,
            pendingProposals: [proposal],
          }),
        );

        expect(fake.resolveBatch).toHaveBeenCalledTimes(1);
        const [receivedProposals, receivedOptions] = getFirstCall(fake.resolveBatch);
        expect(receivedProposals).toEqual([proposal]);
        expect(receivedOptions).toBeDefined();
        if (testCase.expectHasKey) {
          expect(receivedOptions?.allowExplicit).toBe(testCase.expectedValue);
        } else {
          expect('allowExplicit' in (receivedOptions ?? {})).toBe(false);
        }

        expect(update).toEqual({
          pendingProposals: [],
          resolvedTracks: [resolvedTrack],
          unresolvedProposals: [],
          attribution: {
            deezer: DEEZER_ATTRIBUTION,
            providers: ['deezer'],
          },
          metrics: {
            fallbackUsedDelta: 0,
          },
        });
      }
    });

    it('CA-1: merges options.resolveOptions with allowExplicit without mutating resolveOptions', async () => {
      const proposal = createProposal();
      const resolveOptions: NonNullable<ResolveCatalogNodeOptions['resolveOptions']> = {
        concurrency: 3,
        deezerOptions: { limit: 5 },
      };
      const optionsSnapshot = structuredClone(resolveOptions);

      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [createTrack()],
          }),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver, { resolveOptions });

      await node(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: false },
          pendingProposals: [proposal],
        }),
      );

      const [, receivedOptions] = getFirstCall(fake.resolveBatch);
      expect(receivedOptions).toEqual({
        concurrency: 3,
        deezerOptions: { limit: 5 },
        allowExplicit: false,
      });
      expect(resolveOptions).toEqual(optionsSnapshot);
      expect('allowExplicit' in resolveOptions).toBe(false);

      const fakeNullConstraints = createFakeCatalogResolver(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [createTrack()],
          }),
        ),
      );
      const nodeNullConstraints = createResolveCatalogNode(fakeNullConstraints.resolver, {
        resolveOptions,
      });

      await nodeNullConstraints(
        createInitialState({
          constraints: null,
          pendingProposals: [proposal],
        }),
      );

      const [, nullConstraintOptions] = getFirstCall(fakeNullConstraints.resolveBatch);
      expect(nullConstraintOptions).toEqual({
        concurrency: 3,
        deezerOptions: { limit: 5 },
      });
      expect('allowExplicit' in (nullConstraintOptions ?? {})).toBe(false);
    });

    it('CA-1: keeps non-empty catalog reason intact and backfills missing or blank reason without mutating fake tracks', async () => {
      const daftProposal = createProposal({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        reason: 'LLM reason for Instant Crush.',
      });
      const tameProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'LLM reason for Let It Happen.',
      });
      const sodaProposal = createProposal({
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        reason: 'LLM reason for De Música Ligera.',
      });

      const canonicalDaftTrack = createTrack({
        artist: 'Daft Punk & Julian Casablancas',
        title: 'Instant Crush (feat. Julian Casablancas)',
        reason: 'Preserved even when canonical Deezer title differs.',
      });
      const missingReasonTameTrack = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: undefined,
      });
      const blankReasonSodaTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Musica Ligera (Remasterizado)',
        reason: '   ',
      });

      const resultTracks = [canonicalDaftTrack, missingReasonTameTrack, blankReasonSodaTrack];
      const tracksSnapshot = structuredClone(resultTracks);

      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(createResolutionResult({ tracks: resultTracks })),
      );
      const node = createResolveCatalogNode(fake.resolver);

      const update = await node(
        createInitialState({
          pendingProposals: [daftProposal, tameProposal, sodaProposal],
        }),
      );

      expect(update.resolvedTracks).toEqual([
        canonicalDaftTrack,
        {
          ...missingReasonTameTrack,
          reason: tameProposal.reason,
        },
        {
          ...blankReasonSodaTrack,
          reason: sodaProposal.reason,
        },
      ]);
      expect(resultTracks).toEqual(tracksSnapshot);
      expect(missingReasonTameTrack.reason).toBeUndefined();
      expect(blankReasonSodaTrack.reason).toBe('   ');
    });
  });

  describe('CA-2 & CA-3: partial failures and empty short-circuit', () => {
    it('CA-2: continues cleanly on mixed partial failures, preserves iTunes attribution, and reports fallbackUsedDelta', async () => {
      const deezerTrack = createTrack({
        artist: 'Daft Punk',
        title: 'Instant Crush',
        previewSource: 'deezer',
      });
      const itunesTrack = createTrack({
        isrc: 'USUM71703086',
        deezerTrackId: '350171282',
        artist: 'Kendrick Lamar',
        title: 'HUMBLE.',
        previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/humble-clean.m4a',
        previewSource: 'itunes',
        reason: 'Clean version completed via iTunes fallback.',
      });
      const noPreviewTrack = createTrack({
        isrc: 'ARBB09000012',
        deezerTrackId: '7194652',
        artist: 'Soda Stereo',
        title: 'De Música Ligera',
        previewUrl: null,
        previewSource: 'none',
        reason: 'Classic track retained despite no preview.',
      });
      const notFoundProposal = createProposal({ artist: 'Unknown Band', title: 'Phantom Song' });
      const noMatchProposal = createProposal({ artist: 'Wrong Cover', title: 'Bad Match' });
      const deezerErrorProposal = createProposal({ artist: 'Tame Impala', title: 'Let It Happen' });
      const unresolved: UnresolvedCatalogProposal[] = [
        { proposal: notFoundProposal, reason: 'not_found' },
        { proposal: noMatchProposal, reason: 'no_match' },
        { proposal: deezerErrorProposal, reason: 'deezer_error' },
      ];

      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [deezerTrack, itunesTrack, noPreviewTrack],
            unresolved,
            stats: {
              proposedCount: 6,
              resolvedCount: 3,
              fallbackUsedCount: 1,
              missingPreviewCount: 1,
            },
            attribution: {
              deezer: DEEZER_ATTRIBUTION,
              providers: ['deezer', 'itunes'],
              itunes: ITUNES_ATTRIBUTION,
            },
          }),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver);

      const update = await node(
        createInitialState({
          pendingProposals: [
            createProposal({ artist: 'Daft Punk', title: 'Instant Crush' }),
            createProposal({ artist: 'Kendrick Lamar', title: 'HUMBLE.' }),
            createProposal({ artist: 'Soda Stereo', title: 'De Música Ligera' }),
            notFoundProposal,
            noMatchProposal,
            deezerErrorProposal,
          ],
        }),
      );

      expect(update).toEqual({
        pendingProposals: [],
        resolvedTracks: [deezerTrack, itunesTrack, noPreviewTrack],
        unresolvedProposals: unresolved,
        attribution: {
          deezer: DEEZER_ATTRIBUTION,
          providers: ['deezer', 'itunes'],
          itunes: ITUNES_ATTRIBUTION,
        },
        metrics: {
          fallbackUsedDelta: 1,
        },
      });
    });

    it('CA-2: returns empty resolvedTracks and fallbackUsedDelta 0 when all proposals end not_found', async () => {
      const firstMissing = createProposal({ artist: 'Unknown One', title: 'Ghost Track' });
      const secondMissing = createProposal({ artist: 'Unknown Two', title: 'Lost Echo' });
      const unresolved: UnresolvedCatalogProposal[] = [
        { proposal: firstMissing, reason: 'not_found' },
        { proposal: secondMissing, reason: 'not_found' },
      ];

      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [],
            unresolved,
            stats: {
              proposedCount: 2,
              resolvedCount: 0,
              fallbackUsedCount: 0,
              missingPreviewCount: 0,
            },
            attribution: {
              deezer: DEEZER_ATTRIBUTION,
              providers: [],
            },
          }),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver);

      const update = await node(
        createInitialState({
          pendingProposals: [firstMissing, secondMissing],
        }),
      );

      expect(update).toEqual({
        pendingProposals: [],
        resolvedTracks: [],
        unresolvedProposals: unresolved,
        attribution: {
          deezer: DEEZER_ATTRIBUTION,
          providers: [],
        },
        metrics: {
          fallbackUsedDelta: 0,
        },
      });
    });

    it('CA-2: short-circuits with 0 catalog calls when pendingProposals is empty', async () => {
      const fake = createFakeCatalogResolver(() => Promise.resolve(createResolutionResult()));
      const node = createResolveCatalogNode(fake.resolver);

      const update = await node(
        createInitialState({
          pendingProposals: [],
          resolvedTracks: [createTrack()],
        }),
      );

      expect(fake.resolveBatch).not.toHaveBeenCalled();
      expect(update).toEqual({ pendingProposals: [] });
      expect(Object.keys(update)).toEqual(['pendingProposals']);
    });

    it('CA-2: short-circuits with 0 catalog calls when all pendingProposals are already resolved or permanently unresolved', async () => {
      const fake = createFakeCatalogResolver(() => Promise.resolve(createResolutionResult()));
      const node = createResolveCatalogNode(fake.resolver);

      const alreadyResolved = createProposal({ artist: 'Daft Punk', title: 'Instant Crush' });
      const alreadyNotFound = createProposal({ artist: 'Unknown Band', title: 'Phantom Song' });

      const update = await node(
        createInitialState({
          pendingProposals: [alreadyResolved, alreadyNotFound],
          resolvedTracks: [createTrack({ artist: 'Daft Punk', title: 'Instant Crush' })],
          unresolvedProposals: [{ proposal: alreadyNotFound, reason: 'not_found' }],
        }),
      );

      expect(fake.resolveBatch).not.toHaveBeenCalled();
      expect(update).toEqual({ pendingProposals: [] });
      expect(Object.keys(update)).toEqual(['pendingProposals']);
    });
  });

  describe('CA-3: retry merging and error handling', () => {
    it('CA-3: sends only new/retryable proposals on retry and deduplicates overlapping ISRC via mergeResolvedTracks', async () => {
      const explicitTrackPass1 = createTrack({
        isrc: 'USIR19902111',
        deezerTrackId: '1109731',
        artist: 'Dr. Dre',
        title: 'Still D.R.E.',
        explicit: true,
        reason: 'Explicit pass 1 version.',
      });
      const existingInstantCrush = createTrack({
        isrc: 'GBDUW1300024',
        deezerTrackId: '67238735',
        artist: 'Daft Punk',
        title: 'Instant Crush',
        explicit: false,
      });

      const repeatInstantCrush = createProposal({
        artist: 'Daft Punk',
        title: 'Instant Crush',
      });
      const sameIsrcDifferentArtist = createProposal({
        artist: 'Julian Casablancas',
        title: 'Instant Crush',
        reason: 'Resolves to same ISRC as pass 1 track.',
      });
      const retryDrDreClean = createProposal({
        artist: 'Dr. Dre',
        title: 'Still D.R.E.',
        reason: 'Retry looking for clean edition.',
      });
      const retryTransient = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Retried after transient deezer_error.',
      });

      const cleanDrDre = createTrack({
        isrc: 'USIR19902111',
        deezerTrackId: '1109732',
        artist: 'Dr. Dre',
        title: 'Still D.R.E. (Clean)',
        explicit: false,
        reason: retryDrDreClean.reason,
      });
      const duplicateInstantCrush = createTrack({
        isrc: 'GBDUW1300024',
        deezerTrackId: '67238735',
        artist: 'Daft Punk & Julian Casablancas',
        title: 'Instant Crush',
        explicit: false,
        reason: sameIsrcDifferentArtist.reason,
      });
      const resolvedTame = createTrack({
        isrc: 'AUUM71500342',
        deezerTrackId: '104215938',
        artist: 'Tame Impala',
        title: 'Let It Happen',
        explicit: false,
        reason: retryTransient.reason,
      });

      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(
          createResolutionResult({
            tracks: [duplicateInstantCrush, cleanDrDre, resolvedTame],
          }),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver);

      const previousResolved = [existingInstantCrush, explicitTrackPass1];
      const update = await node(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: false },
          pendingProposals: [
            repeatInstantCrush,
            sameIsrcDifferentArtist,
            retryDrDreClean,
            retryTransient,
          ],
          resolvedTracks: previousResolved,
          unresolvedProposals: [{ proposal: retryTransient, reason: 'deezer_error' }],
        }),
      );

      const [sentProposals] = getFirstCall(fake.resolveBatch);
      expect(sentProposals).toEqual([sameIsrcDifferentArtist, retryDrDreClean, retryTransient]);

      expect(Array.isArray(update.resolvedTracks)).toBe(true);
      const nextResolved = Array.isArray(update.resolvedTracks) ? update.resolvedTracks : [];
      const merged = mergeResolvedTracks(previousResolved, nextResolved);
      expect(merged.map((track) => track.isrc)).toEqual([
        'GBDUW1300024',
        'USIR19902111',
        'AUUM71500342',
      ]);
      const mergedDrDre = merged.find((track) => track.isrc === 'USIR19902111');
      expect(mergedDrDre?.explicit).toBe(false);
    });

    it('CA-3: degrades CATALOG_UNAVAILABLE (503) on retry with Logger.warn when resolvedTracks is non-empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unavailableError = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Music catalog provider (Deezer) is currently unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
        { attemptedCount: 1, failedCount: 1 },
      );

      const validRetryProposal = createProposal({
        artist: 'Tame Impala',
        title: 'Let It Happen',
        reason: 'Fill gaps retry candidate.',
      });
      const blankRetryProposal = createProposal({
        artist: '   ',
        title: 'Empty Artist',
        reason: 'Invalid entry should map to invalid_proposal.',
      });

      const fake = createFakeCatalogResolver(() => Promise.reject(unavailableError));
      const node = createResolveCatalogNode(fake.resolver);

      const update = await node(
        createInitialState({
          pendingProposals: [validRetryProposal, blankRetryProposal],
          resolvedTracks: [createTrack()],
        }),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(update).toEqual({
        pendingProposals: [],
        unresolvedProposals: [
          { proposal: validRetryProposal, reason: 'deezer_error' },
          { proposal: blankRetryProposal, reason: 'invalid_proposal' },
        ],
      });
      expect('resolvedTracks' in update).toBe(false);
      expect('attribution' in update).toBe(false);
      expect('metrics' in update).toBe(false);
    });

    it('CA-3: propagates the exact CATALOG_UNAVAILABLE (503) instance on pass 1 when resolvedTracks is empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const unavailableError = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Music catalog provider (Deezer) is currently unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
        { attemptedCount: 1, failedCount: 1 },
      );

      const fake = createFakeCatalogResolver(() => Promise.reject(unavailableError));
      const node = createResolveCatalogNode(fake.resolver);

      const caught = await captureRejection(
        node(
          createInitialState({
            pendingProposals: [createProposal()],
            resolvedTracks: [],
          }),
        ),
      );

      expect(caught).toBe(unavailableError);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('CA-3: propagates non-CATALOG_UNAVAILABLE errors unchanged on retry even when resolvedTracks is non-empty', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const otherErrors: readonly Error[] = [
        new DomainException(
          'INTERNAL_ERROR',
          'Unexpected internal error',
          HttpStatus.INTERNAL_SERVER_ERROR,
        ),
        new Error('unexpected failure'),
      ];

      for (const otherError of otherErrors) {
        const fake = createFakeCatalogResolver(() => Promise.reject(otherError));
        const node = createResolveCatalogNode(fake.resolver);

        const caught = await captureRejection(
          node(
            createInitialState({
              pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
              resolvedTracks: [createTrack()],
            }),
          ),
        );

        expect(caught).toBe(otherError);
      }

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-1 & CA-2: AbortSignal and deadlineAtMs forwarding', () => {
    it('CA-1, CA-2: forwards config.signal and config.configurable.deadlineAtMs into batchOptions without mutating resolveOptions', async () => {
      const controller = new AbortController();
      const deadlineAtMs = 1_700_000_025_000;
      const resolveOptions: NonNullable<ResolveCatalogNodeOptions['resolveOptions']> = {
        concurrency: 2,
      };
      const optionsSnapshot = structuredClone(resolveOptions);
      const fake = createFakeCatalogResolver(() =>
        Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
      );
      const node = createResolveCatalogNode(fake.resolver, { resolveOptions });

      await node(
        createInitialState({
          constraints: { ...DEFAULT_CONSTRAINTS, allowExplicit: false },
          pendingProposals: [createProposal()],
        }),
        {
          signal: controller.signal,
          configurable: { deadlineAtMs },
        },
      );

      const [, receivedOptions] = getFirstCall(fake.resolveBatch);
      expect(receivedOptions).toEqual({
        concurrency: 2,
        allowExplicit: false,
        signal: controller.signal,
        deadlineAtMs,
      });
      expect(resolveOptions).toEqual(optionsSnapshot);
      expect('signal' in resolveOptions).toBe(false);
      expect('deadlineAtMs' in resolveOptions).toBe(false);
    });

    it('CA-2: omits deadlineAtMs when config.configurable.deadlineAtMs is missing or non-finite', async () => {
      for (const badDeadline of [undefined, Number.NaN, Number.POSITIVE_INFINITY, '12345']) {
        const fake = createFakeCatalogResolver(() =>
          Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
        );
        const node = createResolveCatalogNode(fake.resolver);

        await node(
          createInitialState({ pendingProposals: [createProposal()] }),
          badDeadline === undefined ? {} : { configurable: { deadlineAtMs: badDeadline } },
        );

        const [, receivedOptions] = getFirstCall(fake.resolveBatch);
        expect('deadlineAtMs' in (receivedOptions ?? {})).toBe(false);
      }
    });

    it('CA-1: propagates abort and CATALOG_UNAVAILABLE errors instead of degrading when config.signal is aborted', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      controller.abort();

      const abortError = new DOMException('Aborted', 'AbortError');
      const catalogError = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Catalog unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );

      for (const error of [abortError, catalogError]) {
        const fake = createFakeCatalogResolver(() => Promise.reject(error));
        const node = createResolveCatalogNode(fake.resolver);

        const caught = await captureRejection(
          node(
            createInitialState({
              pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
              resolvedTracks: [createTrack()],
            }),
            { signal: controller.signal },
          ),
        );

        expect(caught).toBe(error);
      }

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('CA-3 & CA-4: bounded retry budget on pass 2', () => {
    it('CA-3: forwards deadlineAtMs - retryReserveMs and a local AbortSignal on pass 2 with validatedTracks', async () => {
      const fixedNow = 1_700_000_010_000;
      const deadlineAtMs = fixedNow + 2_100;
      const controller = new AbortController();
      const resolveOptions: NonNullable<ResolveCatalogNodeOptions['resolveOptions']> = {
        concurrency: 2,
      };
      const optionsSnapshot = structuredClone(resolveOptions);

      const defaultFake = createFakeCatalogResolver(() =>
        Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
      );
      const defaultNode = createResolveCatalogNode(defaultFake.resolver, {
        resolveOptions,
        now: () => fixedNow,
      });

      await defaultNode(
        createInitialState({
          retryCount: 1,
          validatedTracks: [createTrack()],
          pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
        }),
        {
          signal: controller.signal,
          configurable: { deadlineAtMs },
        },
      );

      const [, defaultReceived] = getFirstCall(defaultFake.resolveBatch);
      expect(defaultReceived?.deadlineAtMs).toBe(fixedNow + 1_100);
      expect(defaultReceived?.signal).toBeInstanceOf(AbortSignal);
      expect(defaultReceived?.signal).not.toBe(controller.signal);
      expect(defaultReceived?.signal?.aborted).toBe(false);
      expect(resolveOptions).toEqual(optionsSnapshot);

      const customFake = createFakeCatalogResolver(() =>
        Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
      );
      const customNode = createResolveCatalogNode(customFake.resolver, {
        now: () => fixedNow,
        retryReserveMs: 600,
      });

      await customNode(
        createInitialState({
          retryCount: 1,
          validatedTracks: [createTrack()],
          pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
        }),
        {
          configurable: { deadlineAtMs },
        },
      );

      const [, customReceived] = getFirstCall(customFake.resolveBatch);
      expect(customReceived?.deadlineAtMs).toBe(fixedNow + 1_500);
    });

    it('CA-3: skips resolveBatch and preserves pass 1 tracks when pass 2 retry budget is <= 0', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fixedNow = 1_700_000_010_000;

      for (const deadlineOffset of [1_000, 500]) {
        const fake = createFakeCatalogResolver(() =>
          Promise.reject(new Error('resolveBatch must not be called')),
        );
        const node = createResolveCatalogNode(fake.resolver, {
          now: () => fixedNow,
        });

        const update = await node(
          createInitialState({
            retryCount: 1,
            validatedTracks: [createTrack()],
            pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
          }),
          {
            configurable: { deadlineAtMs: fixedNow + deadlineOffset },
          },
        );

        expect(fake.resolveBatch).not.toHaveBeenCalled();
        expect(update).toEqual({ pendingProposals: [] });
      }

      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('CA-4: aborts local signal, logs warning, clears timers, and returns empty pendingProposals when catalog hangs in pass 2', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      const fake = createFakeCatalogResolver((_proposals, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (options?.signal?.aborted) {
            onAbort();
            return;
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      });
      const node = createResolveCatalogNode(fake.resolver, {
        now: () => fixedNow,
      });

      const pending = node(
        createInitialState({
          retryCount: 1,
          validatedTracks: [createTrack()],
          pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
        }),
        {
          signal: controller.signal,
          configurable: { deadlineAtMs: fixedNow + 2_100 },
        },
      );

      await vi.advanceTimersByTimeAsync(1_099);
      expect(capturedSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(capturedSignal?.aborted).toBe(true);

      const update = await pending;
      expect(controller.signal.aborted).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(update).toEqual({ pendingProposals: [] });
    });

    it('CA-3: keeps global deadlineAtMs and config.signal unclipped on pass 1 or when validatedTracks is empty', async () => {
      const fixedNow = 1_700_000_010_000;
      const deadlineAtMs = fixedNow + 2_100;
      const controller = new AbortController();

      for (const stateOverrides of [
        { retryCount: 0, validatedTracks: [createTrack()] },
        { retryCount: 1, validatedTracks: [] },
      ]) {
        const fake = createFakeCatalogResolver(() =>
          Promise.resolve(createResolutionResult({ tracks: [createTrack()] })),
        );
        const node = createResolveCatalogNode(fake.resolver, {
          now: () => fixedNow,
        });

        await node(
          createInitialState({
            ...stateOverrides,
            pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
          }),
          {
            signal: controller.signal,
            configurable: { deadlineAtMs },
          },
        );

        const [, receivedOptions] = getFirstCall(fake.resolveBatch);
        expect(receivedOptions?.deadlineAtMs).toBe(deadlineAtMs);
        expect(receivedOptions?.signal).toBe(controller.signal);
      }
    });

    it('CA-4: propagates abort error without degrading when config.signal aborts in pass 2 before local retry budget expires', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      const fake = createFakeCatalogResolver((_proposals, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (options?.signal?.aborted) {
            onAbort();
            return;
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      });
      const node = createResolveCatalogNode(fake.resolver, {
        now: () => fixedNow,
      });

      const pending = captureRejection(
        node(
          createInitialState({
            retryCount: 1,
            validatedTracks: [createTrack()],
            pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
          }),
          {
            signal: controller.signal,
            configurable: { deadlineAtMs: fixedNow + 2_100 },
          },
        ),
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

    it('CA-1: emits structured RETRY_BUDGET_EXHAUSTED warning with requestId and no proposal markers', async () => {
      vi.useFakeTimers();
      const fixedNow = 1_700_000_010_000;
      vi.setSystemTime(fixedNow);
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const fake = createFakeCatalogResolver(
        (_proposals, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          }),
      );
      const node = createResolveCatalogNode(fake.resolver, {
        now: () => fixedNow,
      });

      const pending = runWithRequestContext({ requestId: 'req-resolve-retry-115' }, () =>
        node(
          createInitialState({
            retryCount: 1,
            validatedTracks: [createTrack()],
            pendingProposals: [
              createProposal({
                artist: 'ARTIST_MARKER_RETRY_115',
                title: 'TITLE_MARKER_RETRY_115',
                reason: 'REASON_MARKER_RETRY_115',
              }),
            ],
          }),
          {
            configurable: { deadlineAtMs: fixedNow + 2_100 },
          },
        ),
      );

      await vi.advanceTimersByTimeAsync(1_100);
      await pending;

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toMatchObject({
        event: 'stage_degradation',
        requestId: 'req-resolve-retry-115',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'RETRY_BUDGET_EXHAUSTED',
      });
      expect(parsed.durationMs).toEqual(expect.any(Number));
      expect(raw).not.toContain('ARTIST_MARKER_RETRY_115');
      expect(raw).not.toContain('TITLE_MARKER_RETRY_115');
      expect(raw).not.toContain('REASON_MARKER_RETRY_115');
    });

    it('CA-1: emits structured CATALOG_UNAVAILABLE warning with requestId and no proposal or error markers', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fake = createFakeCatalogResolver(() =>
        Promise.reject(
          new DomainException(
            'CATALOG_UNAVAILABLE',
            'DEEZER_UPSTREAM_MARKER_NODE_115',
            HttpStatus.SERVICE_UNAVAILABLE,
          ),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver);

      await runWithRequestContext({ requestId: 'req-resolve-unavail-115' }, () =>
        node(
          createInitialState({
            resolvedTracks: [createTrack()],
            pendingProposals: [
              createProposal({
                artist: 'ARTIST_MARKER_UNAVAIL_115',
                title: 'TITLE_MARKER_UNAVAIL_115',
                reason: 'REASON_MARKER_UNAVAIL_115',
              }),
            ],
          }),
        ),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect(parsed).toMatchObject({
        event: 'stage_degradation',
        requestId: 'req-resolve-unavail-115',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'CATALOG_UNAVAILABLE',
      });
      expect(parsed.durationMs).toEqual(expect.any(Number));
      expect(raw).not.toContain('ARTIST_MARKER_UNAVAIL_115');
      expect(raw).not.toContain('TITLE_MARKER_UNAVAIL_115');
      expect(raw).not.toContain('REASON_MARKER_UNAVAIL_115');
      expect(raw).not.toContain('DEEZER_UPSTREAM_MARKER_NODE_115');
    });

    it('CA-2: omits requestId cleanly when resolve_catalog logs outside a request context', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const fake = createFakeCatalogResolver(() =>
        Promise.reject(
          new DomainException(
            'CATALOG_UNAVAILABLE',
            'OUTSIDE_NODE_ERROR_MARKER',
            HttpStatus.SERVICE_UNAVAILABLE,
          ),
        ),
      );
      const node = createResolveCatalogNode(fake.resolver);

      await node(
        createInitialState({
          resolvedTracks: [createTrack()],
          pendingProposals: [createProposal({ artist: 'Tame Impala', title: 'Let It Happen' })],
        }),
      );

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const { raw, parsed } = parseWarnEntry(warnSpy.mock.calls[0]);
      expect('requestId' in parsed).toBe(false);
      expect(parsed).toMatchObject({
        event: 'stage_degradation',
        stage: 'resolve_catalog',
        provider: 'deezer',
        code: 'CATALOG_UNAVAILABLE',
      });
      expect(raw).not.toContain('OUTSIDE_NODE_ERROR_MARKER');
    });
  });
});
