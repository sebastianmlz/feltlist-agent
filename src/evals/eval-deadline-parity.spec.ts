import { HttpStatus } from '@nestjs/common';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import * as agentBarrel from '@/agent';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  runPlaylistGraphWithDeadline,
  type GraphDeadlineExecutor,
} from '@/agent/graph-deadline';
import type { LlmProvider } from '@/agent/llm.types';
import type { CatalogResolver } from '@/agent/nodes/resolve-catalog.node';
import { PlaylistGraphRunner, type PlaylistGraphRunOptions } from '@/agent/playlist.graph';
import type { PlanAndProposeOutput } from '@/agent/schemas';
import type { AssembledPlaylist, PlaylistGraphStateType } from '@/agent/state';
import { DEEZER_ATTRIBUTION, type ResolvedCatalogTrack } from '@/catalog';
import { DomainException } from '@/common/errors';
import { AppConfigService, parseEnv } from '@/config';
import { GenerationLimiterService } from '@/playlists/generation-limiter.service';
import { PlaylistsService } from '@/playlists/playlists.service';
import type { PlaylistEvalCase } from './eval.types';
import { evalReportSchema, parseEvalReport } from './eval-compare';
import {
  createTrackingLlmProvider,
  runPlaylistEvalSuite,
  type EvalGraphExecutor,
  type EvalTracerFactory,
} from './eval-runner';

function createTrack(index: number): ResolvedCatalogTrack {
  const padded = String(index).padStart(4, '0');
  return {
    isrc: `ZZTST250${padded}`,
    deezerTrackId: `${100000 + index}`,
    title: `Synthetic Track ${index}`,
    artist: `Synthetic Artist ${index}`,
    album: `Synthetic Album ${index}`,
    durationSec: 180,
    explicit: false,
    popularityRank: 500_000 - index * 1000,
    coverUrl: `https://e-cdns-images.dzcdn.net/images/cover/synth-${padded}/500x500.jpg`,
    previewUrl: `https://cdns-preview-d.dzcdn.net/stream/c-synth-${padded}.mp3`,
    previewSource: 'deezer',
    externalUrl: `https://www.deezer.com/track/${100000 + index}`,
    reason: 'Matches synthetic mood criteria.',
  };
}

function createGraphState(overrides: Partial<PlaylistGraphStateType> = {}): PlaylistGraphStateType {
  const tracks = overrides.resolvedTracks ?? [createTrack(1)];
  const finalPlaylist: AssembledPlaylist | null =
    overrides.finalPlaylist === undefined
      ? {
          title: 'Synthetic Playlist',
          moodSummary: 'Calm synthetic mood.',
          coverCollageUrls: [],
          totalDurationSec: tracks.reduce((sum, track) => sum + track.durationSec, 0),
          trackCount: tracks.length,
          fulfillment: {
            status: 'complete',
            reason: null,
            missingTracks: 0,
            missingDurationSec: 0,
            durationDeltaSec: null,
            durationWithinTolerance: null,
          },
          constraintsApplied: {
            targetTrackCount: tracks.length,
            allowExplicit: true,
            popularityBalance: 'balanced',
            moodTags: ['focus'],
          },
          attribution: {
            providers: ['deezer'],
            deezer: DEEZER_ATTRIBUTION,
          },
          metrics: {
            llmCalls: overrides.metrics?.llmCalls ?? 1,
            retryCount: overrides.retryCount ?? 0,
            retryOutcome: overrides.retryOutcome ?? 'not_needed',
            resolvedCount: tracks.length,
            fallbackUsedCount: overrides.metrics?.fallbackUsedCount ?? 0,
            latencyMs: 50,
          },
          tracks,
        }
      : overrides.finalPlaylist;

  return {
    prompt: 'Synthetic prompt',
    title: 'Synthetic Playlist',
    moodSummary: 'Calm synthetic mood.',
    constraints: {
      targetTrackCount: tracks.length,
      allowExplicit: true,
      popularityBalance: 'balanced',
      moodTags: ['focus'],
    },
    pendingProposals: [],
    proposedTracks: tracks.map((track) => ({
      artist: track.artist,
      title: track.title,
      reason: 'Fits prompt.',
    })),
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

function createEvalCase(id: string, overrides: Partial<PlaylistEvalCase> = {}): PlaylistEvalCase {
  return {
    id,
    description: `Description for ${id}`,
    prompt: `Synthetic prompt for ${id}`,
    language: 'en',
    moodTags: ['focus'],
    expected: { targetTrackCount: 1 },
    ...overrides,
  };
}

function createCatalogDouble(): CatalogResolver {
  return {
    resolveBatch: (proposals) => {
      const tracks = proposals.map((_, idx) => createTrack(idx + 1));
      return Promise.resolve({
        tracks,
        unresolved: [],
        stats: {
          proposedCount: proposals.length,
          resolvedCount: tracks.length,
          fallbackUsedCount: 0,
          missingPreviewCount: 0,
        },
        attribution: { providers: ['deezer'], deezer: DEEZER_ATTRIBUTION },
      });
    },
  };
}

function createPlaylistsServiceForRunner(
  graphRunner: PlaylistGraphRunner,
  requestTimeoutMs: number,
): PlaylistsService {
  const config = new AppConfigService(
    parseEnv({
      REQUEST_TIMEOUT_MS: String(requestTimeoutMs),
      MAX_CONCURRENT_GENERATIONS: '2',
    }),
  );
  return new PlaylistsService(graphRunner, config, new GenerationLimiterService(config));
}

function spyAbortListeners(signal: AbortSignal) {
  const addSpy = vi.spyOn(signal, 'addEventListener');
  const removeSpy = vi.spyOn(signal, 'removeEventListener');
  const expectAllAbortListenersRemoved = () => {
    const abortHandlers = addSpy.mock.calls
      .filter(([event]) => event === 'abort')
      .map(([, handler]) => handler);
    expect(abortHandlers.length).toBeGreaterThan(0);
    for (const handler of abortHandlers) {
      expect(removeSpy).toHaveBeenCalledWith('abort', handler);
    }
  };
  return { addSpy, removeSpy, expectAllAbortListenersRemoved };
}

describe('runPlaylistGraphWithDeadline', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-deadline-parity.spec.ts'));
  });

  afterEach(() => {
    vi.useRealTimers();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-3: exports DEFAULT_REQUEST_TIMEOUT_MS and runPlaylistGraphWithDeadline from agent barrel', () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(25_000);
    expect(agentBarrel.DEFAULT_REQUEST_TIMEOUT_MS).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(agentBarrel.runPlaylistGraphWithDeadline).toBe(runPlaylistGraphWithDeadline);
  });

  it('CA-3: in enforced mode passes signal, deadlineAtMs, and preserves callbacks, tags, metadata, and runName', async () => {
    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const callback = BaseCallbackHandler.fromMethods({});
    const runOptions: Omit<PlaylistGraphRunOptions, 'signal' | 'deadlineAtMs'> = {
      callbacks: [callback],
      tags: ['feltlist-eval', 'focus-en'],
      metadata: { caseId: 'focus-en', synthetic: true },
      runName: 'eval:focus-en',
    };
    const expectedState = createGraphState();
    const run = vi.fn<GraphDeadlineExecutor['run']>((_prompt, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.signal?.aborted).toBe(false);
      expect(options?.deadlineAtMs).toBe(fixedNow + 5_000);
      return Promise.resolve(expectedState);
    });

    const result = await runPlaylistGraphWithDeadline({ run }, 'calm focus music', {
      timeoutMs: 5_000,
      now: () => fixedNow,
      runOptions,
    });

    expect(result).toBe(expectedState);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('calm focus music', {
      ...runOptions,
      signal: expect.any(AbortSignal) as AbortSignal,
      deadlineAtMs: fixedNow + 5_000,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: in unlimited mode (timeoutMs: null) creates no timer, omits deadlineAtMs, and preserves runOptions', async () => {
    vi.useFakeTimers();
    const callback = BaseCallbackHandler.fromMethods({});
    const external = new AbortController();
    const runOptions: Omit<PlaylistGraphRunOptions, 'signal' | 'deadlineAtMs'> = {
      callbacks: [callback],
      tags: ['feltlist-eval'],
      metadata: { mode: 'unlimited' },
      runName: 'eval:unlimited',
    };
    const expectedState = createGraphState();
    const run = vi.fn<GraphDeadlineExecutor['run']>(() => Promise.resolve(expectedState));

    const resultWithOpts = await runPlaylistGraphWithDeadline({ run }, 'unlimited with opts', {
      timeoutMs: null,
      signal: external.signal,
      runOptions,
    });

    expect(resultWithOpts).toBe(expectedState);
    expect(run).toHaveBeenCalledWith('unlimited with opts', {
      ...runOptions,
      signal: external.signal,
    });
    expect(run.mock.calls[0]?.[1]).not.toHaveProperty('deadlineAtMs');
    expect(vi.getTimerCount()).toBe(0);

    run.mockClear();
    await runPlaylistGraphWithDeadline({ run }, 'unlimited bare', { timeoutMs: null });
    expect(run).toHaveBeenCalledWith('unlimited bare');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-3: rejects non-positive or non-finite timeoutMs with RangeError without calling executor', async () => {
    const run = vi.fn<GraphDeadlineExecutor['run']>(() => Promise.resolve(createGraphState()));

    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        runPlaylistGraphWithDeadline({ run }, 'invalid timeout', { timeoutMs: invalid }),
      ).rejects.toBeInstanceOf(RangeError);
    }

    expect(run).not.toHaveBeenCalled();
  });

  it('CA-3: aborts runner signal, throws 504 REQUEST_TIMEOUT, clears timer, and swallows late rejection on timeout', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    let rejectLate: ((reason?: unknown) => void) | undefined;
    const run = vi.fn<GraphDeadlineExecutor['run']>((_prompt, options) => {
      capturedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    });

    const caughtPromise = runPlaylistGraphWithDeadline({ run }, 'slow prompt', {
      timeoutMs: 2_000,
    }).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const caught = await caughtPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(caught).toBeInstanceOf(DomainException);
    expect((caught as DomainException).code).toBe('REQUEST_TIMEOUT');
    expect((caught as DomainException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate?.(new Error('late downstream failure'));
    await Promise.resolve();
  });

  it('CA-3: handles pre-aborted and in-flight external cancellation with AbortError and full cleanup', async () => {
    vi.useFakeTimers();
    const preAborted = new AbortController();
    preAborted.abort();
    const preSpy = spyAbortListeners(preAborted.signal);
    const run = vi.fn<GraphDeadlineExecutor['run']>();

    const preError: unknown = await runPlaylistGraphWithDeadline({ run }, 'pre-aborted', {
      timeoutMs: 2_000,
      signal: preAborted.signal,
    }).catch((err: unknown) => err);

    expect(preError).toMatchObject({ name: 'AbortError' });
    expect(preError).not.toBeInstanceOf(DomainException);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(preSpy.addSpy).not.toHaveBeenCalled();
    expect(preSpy.removeSpy).not.toHaveBeenCalled();

    const external = new AbortController();
    const inFlightSpy = spyAbortListeners(external.signal);
    let capturedSignal: AbortSignal | undefined;
    let rejectLate: ((reason?: unknown) => void) | undefined;
    run.mockImplementation((_prompt, options) => {
      capturedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    });

    const caughtPromise = runPlaylistGraphWithDeadline({ run }, 'in-flight abort', {
      timeoutMs: 5_000,
      signal: external.signal,
    }).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(capturedSignal?.aborted).toBe(false);

    external.abort();
    const caught = await caughtPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(caught).toMatchObject({ name: 'AbortError' });
    expect(caught).not.toBeInstanceOf(DomainException);
    expect(vi.getTimerCount()).toBe(0);
    inFlightSpy.expectAllAbortListenersRemoved();

    rejectLate?.(new Error('late abort failure'));
    await Promise.resolve();
  });
});

describe('PlaylistsService and eval-runner deadline parity', () => {
  let globalFetchSpy: MockInstance<typeof globalThis.fetch>;

  beforeEach(() => {
    globalFetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected network call in eval-deadline-parity.spec.ts'));
  });

  afterEach(() => {
    vi.useRealTimers();
    expect(globalFetchSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('CA-4: produces matching success outcome under shared controlled clock and timeout', async () => {
    const fixedNow = 1_700_000_000_000;
    const timeoutMs = 5_000;
    const now = () => Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const makeRunner = () => {
      const llm: LlmProvider = {
        generateStructured: <T>() => {
          vi.advanceTimersByTime(200);
          const output: PlanAndProposeOutput = {
            title: 'Parity Success',
            moodSummary: 'Steady focus mood.',
            constraints: {
              targetTrackCount: 1,
              allowExplicit: true,
              popularityBalance: 'balanced',
              moodTags: ['focus'],
            },
            proposedTracks: [
              { artist: 'Synthetic Artist 1', title: 'Synthetic Track 1', reason: 'Fits.' },
            ],
          };
          return Promise.resolve(output as T);
        },
      };
      const tracked = createTrackingLlmProvider(llm);
      return {
        tracked,
        runner: new PlaylistGraphRunner(tracked.provider, createCatalogDouble(), { now }),
      };
    };

    const httpPair = makeRunner();
    const service = createPlaylistsServiceForRunner(httpPair.runner, timeoutMs);
    const httpPlaylist = await service.generate({ prompt: 'calm focus track' });

    vi.setSystemTime(fixedNow);
    const evalPair = makeRunner();
    const report = await runPlaylistEvalSuite(evalPair.runner, {
      cases: [createEvalCase('parity-ok', { prompt: 'calm focus track' })],
      model: 'gemini-2.5-flash',
      delayMs: 0,
      requestTimeoutMs: timeoutMs,
      llmCallTracker: evalPair.tracked,
      now,
      sleep: () => Promise.resolve(),
    });

    const evalCase = report.cases[0];
    expect(evalCase?.status).toBe('ok');
    expect(httpPlaylist.trackCount).toBe(evalCase?.metrics.trackCount);
    expect(httpPlaylist.metrics.llmCalls).toBe(evalCase?.metrics.llmCalls);
    expect(httpPlaylist.metrics.retryOutcome).toBe('not_needed');
    expect(httpPlaylist.fulfillment.status).toBe('complete');
    expect(report.deadlineMode).toBe('enforced');
    expect(report.requestTimeoutMs).toBe(timeoutMs);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-4: produces matching skipped_budget retry outcome when remaining budget drops below threshold', async () => {
    const fixedNow = 1_700_000_000_000;
    const timeoutMs = 5_000;
    const now = () => Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const makeRunner = () => {
      let llmCalls = 0;
      const llm: LlmProvider = {
        generateStructured: <T>(request: { schemaName?: string }) => {
          llmCalls += 1;
          if (request.schemaName === 'FillGapsOutput') {
            return Promise.reject(new Error('fill_gaps should have been skipped by budget'));
          }
          // Leave only 1500ms (< FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2000ms).
          vi.advanceTimersByTime(3_500);
          const output: PlanAndProposeOutput = {
            title: 'Parity Budget Skip',
            moodSummary: 'Partial playlist under tight deadline.',
            constraints: {
              targetTrackCount: 2,
              allowExplicit: true,
              popularityBalance: 'balanced',
              moodTags: ['focus'],
            },
            proposedTracks: [
              { artist: 'Synthetic Artist 1', title: 'Synthetic Track 1', reason: 'Fits.' },
            ],
          };
          return Promise.resolve(output as T);
        },
      };
      const tracked = createTrackingLlmProvider(llm);
      return {
        getLlmCalls: () => llmCalls,
        tracked,
        runner: new PlaylistGraphRunner(tracked.provider, createCatalogDouble(), { now }),
      };
    };

    const httpPair = makeRunner();
    const service = createPlaylistsServiceForRunner(httpPair.runner, timeoutMs);
    const httpPlaylist = await service.generate({ prompt: 'two focus tracks' });

    vi.setSystemTime(fixedNow);
    const evalPair = makeRunner();
    const report = await runPlaylistEvalSuite(evalPair.runner, {
      cases: [
        createEvalCase('parity-skipped-budget', {
          prompt: 'two focus tracks',
          expected: { targetTrackCount: 2 },
        }),
      ],
      model: 'gemini-2.5-flash',
      delayMs: 0,
      requestTimeoutMs: timeoutMs,
      llmCallTracker: evalPair.tracked,
      now,
      sleep: () => Promise.resolve(),
    });

    const evalCase = report.cases[0];
    expect(httpPair.getLlmCalls()).toBe(1);
    expect(evalPair.getLlmCalls()).toBe(1);
    expect(httpPlaylist.metrics.retryOutcome).toBe('skipped_budget');
    expect(httpPlaylist.metrics.retryCount).toBe(0);
    expect(httpPlaylist.metrics.llmCalls).toBe(1);
    expect(httpPlaylist.fulfillment.status).toBe('partial');
    expect(evalCase).toMatchObject({
      status: 'ok',
      metrics: {
        llmCalls: 1,
        retryCount: 0,
        trackCount: 1,
      },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-4: produces REQUEST_TIMEOUT (504) identically and eval suite continues to the next case preserving LLM calls', async () => {
    const fixedNow = 1_700_000_000_000;
    const timeoutMs = 2_000;
    const now = () => Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const lateRejectors: Array<(reason?: unknown) => void> = [];
    const createScenarioRunner = () => {
      const llm: LlmProvider = {
        generateStructured: <T>(request: { userPrompt: string }) => {
          if (request.userPrompt.includes('hang forever')) {
            return new Promise<T>((_resolve, reject) => {
              lateRejectors.push(reject);
            });
          }
          const output: PlanAndProposeOutput = {
            title: 'Recovered Case',
            moodSummary: 'Runs after timeout.',
            constraints: {
              targetTrackCount: 1,
              allowExplicit: true,
              popularityBalance: 'balanced',
              moodTags: ['focus'],
            },
            proposedTracks: [
              { artist: 'Synthetic Artist 1', title: 'Synthetic Track 1', reason: 'Fits.' },
            ],
          };
          return Promise.resolve(output as T);
        },
      };
      const tracked = createTrackingLlmProvider(llm);
      return {
        tracked,
        runner: new PlaylistGraphRunner(tracked.provider, createCatalogDouble(), { now }),
      };
    };

    const httpPair = createScenarioRunner();
    const service = createPlaylistsServiceForRunner(httpPair.runner, timeoutMs);
    const httpErrorPromise = service
      .generate({ prompt: 'hang forever' })
      .catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(timeoutMs);
    const httpError = await httpErrorPromise;

    expect(httpError).toBeInstanceOf(DomainException);
    expect((httpError as DomainException).code).toBe('REQUEST_TIMEOUT');
    expect((httpError as DomainException).getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(fixedNow);
    const evalPair = createScenarioRunner();
    const reportPromise = runPlaylistEvalSuite(evalPair.runner, {
      cases: [
        createEvalCase('timed-out-case', { prompt: 'hang forever' }),
        createEvalCase('recovered-case', { prompt: 'healthy after timeout' }),
      ],
      model: 'gemini-2.5-flash',
      delayMs: 0,
      requestTimeoutMs: timeoutMs,
      llmCallTracker: evalPair.tracked,
      now,
      sleep: () => Promise.resolve(),
    });

    await vi.advanceTimersByTimeAsync(timeoutMs);
    const report = await reportPromise;

    expect(report.caseCount).toBe(2);
    expect(report.successCount).toBe(1);
    expect(report.errorCount).toBe(1);
    expect(report.totalLlmCalls).toBe(2);
    expect(report.unknownLlmCallCases).toBe(0);
    expect(report.cases[0]).toMatchObject({
      caseId: 'timed-out-case',
      status: 'error',
      errorCode: 'REQUEST_TIMEOUT',
      overallScore: 0,
      metrics: { llmCalls: 1 },
    });
    expect(report.cases[1]).toMatchObject({
      caseId: 'recovered-case',
      status: 'ok',
      metrics: { llmCalls: 1 },
    });
    expect(vi.getTimerCount()).toBe(0);

    for (const rejectLate of lateRejectors) rejectLate(new Error('late timeout rejection'));
    await Promise.resolve();
  });

  it('CA-3: records deadlineMode and requestTimeoutMs for default, explicit, and unlimited runs and validates schema', async () => {
    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const run = vi.fn<EvalGraphExecutor['run']>(() => Promise.resolve(createGraphState()));
    const baseOptions = {
      cases: [createEvalCase('case-deadline')],
      model: 'gemini-2.5-flash',
      delayMs: 0,
      now: () => fixedNow,
      sleep: () => Promise.resolve(),
    };

    const defaultReport = await runPlaylistEvalSuite({ run }, baseOptions);
    expect(defaultReport.deadlineMode).toBe('enforced');
    expect(defaultReport.requestTimeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(run).toHaveBeenLastCalledWith('Synthetic prompt for case-deadline', {
      signal: expect.any(AbortSignal) as AbortSignal,
      deadlineAtMs: fixedNow + DEFAULT_REQUEST_TIMEOUT_MS,
    });
    expect(parseEvalReport(defaultReport)).toMatchObject({
      deadlineMode: 'enforced',
      requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    });

    const explicitReport = await runPlaylistEvalSuite(
      { run },
      { ...baseOptions, requestTimeoutMs: 7_500 },
    );
    expect(explicitReport.deadlineMode).toBe('enforced');
    expect(explicitReport.requestTimeoutMs).toBe(7_500);
    expect(run).toHaveBeenLastCalledWith('Synthetic prompt for case-deadline', {
      signal: expect.any(AbortSignal) as AbortSignal,
      deadlineAtMs: fixedNow + 7_500,
    });

    const fakeCallback = BaseCallbackHandler.fromMethods({});
    const createTracer = vi.fn<EvalTracerFactory>(() => [fakeCallback]);
    const unlimitedReport = await runPlaylistEvalSuite(
      { run },
      {
        ...baseOptions,
        requestTimeoutMs: null,
        tracing: { enabled: true, projectName: 'feltlist-agent-evals' },
        createTracer,
        flushCallbacks: () => Promise.resolve(),
      },
    );
    expect(unlimitedReport.deadlineMode).toBe('unlimited');
    expect(unlimitedReport.requestTimeoutMs).toBeNull();
    const lastCallOptions = run.mock.calls.at(-1)?.[1];
    expect(lastCallOptions).toMatchObject({
      callbacks: [fakeCallback],
      runName: 'eval:case-deadline',
    });
    expect(lastCallOptions).not.toHaveProperty('deadlineAtMs');
    expect(parseEvalReport(unlimitedReport)).toMatchObject({
      deadlineMode: 'unlimited',
      requestTimeoutMs: null,
    });
    expect(vi.getTimerCount()).toBe(0);

    expect(
      evalReportSchema.safeParse({ ...defaultReport, deadlineMode: 'invalid' }).success,
    ).toBe(false);
    expect(
      evalReportSchema.safeParse({ ...defaultReport, requestTimeoutMs: -1 }).success,
    ).toBe(false);
  });

  it('CA-1 & CA-4: isolates tracked LLM attempts per case so a late call after REQUEST_TIMEOUT never contaminates the next case', async () => {
    const fixedNow = 1_700_000_000_000;
    const timeoutMs = 2_000;
    const now = () => Date.now();
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    let underlyingCalls = 0;
    const tracked = createTrackingLlmProvider({
      generateStructured: <T>() => {
        underlyingCalls += 1;
        return Promise.resolve({ ok: true } as T);
      },
    });

    const request = {
      userPrompt: 'synthetic prompt',
      schema: { parse: (raw: unknown) => raw } as never,
    };

    let releaseLateCall!: () => void;
    let markLateCallDone!: () => void;
    const lateCallDone = new Promise<void>((resolve) => {
      markLateCallDone = resolve;
    });

    const executor: EvalGraphExecutor = {
      run: async (prompt) => {
        if (prompt.includes('timed-out-case')) {
          const gate = new Promise<void>((resolve) => {
            releaseLateCall = resolve;
          });
          await tracked.provider.generateStructured(request);
          // Continuation runs inside the first case's async context after REQUEST_TIMEOUT.
          void (async () => {
            await gate;
            await tracked.provider.generateStructured(request);
            markLateCallDone();
          })();
          return new Promise<PlaylistGraphStateType>(() => undefined);
        }

        // Fire the aborted case's late LLM attempt while the second case is actively running.
        releaseLateCall();
        await lateCallDone;
        await tracked.provider.generateStructured(request);
        return createGraphState({ metrics: { llmCalls: 1, fallbackUsedCount: 0, startedAtMs: 1 } });
      },
    };

    const reportPromise = runPlaylistEvalSuite(executor, {
      cases: [
        createEvalCase('timed-out-case', { prompt: 'timed-out-case' }),
        createEvalCase('recovered-case', { prompt: 'recovered-case' }),
      ],
      model: 'gemini-2.5-flash',
      delayMs: 0,
      requestTimeoutMs: timeoutMs,
      llmCallTracker: tracked,
      now,
      sleep: () => Promise.resolve(),
    });

    await vi.advanceTimersByTimeAsync(timeoutMs);
    const report = await reportPromise;

    expect(underlyingCalls).toBe(3);
    expect(report.caseCount).toBe(2);
    expect(report.successCount).toBe(1);
    expect(report.errorCount).toBe(1);
    expect(report.unknownLlmCallCases).toBe(0);
    expect(report.totalLlmCalls).toBe(2);
    expect(report.cases[0]).toMatchObject({
      caseId: 'timed-out-case',
      status: 'error',
      errorCode: 'REQUEST_TIMEOUT',
      overallScore: 0,
      metrics: { llmCalls: 1 },
      scores: { llmBudget: { score: 0, passed: false } },
    });
    expect(report.cases[1]).toMatchObject({
      caseId: 'recovered-case',
      status: 'ok',
      metrics: { llmCalls: 1 },
      scores: { llmBudget: { score: 1, passed: true } },
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
