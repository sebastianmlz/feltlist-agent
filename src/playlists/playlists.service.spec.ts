import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GEMINI_BUDGET_NOW_TOKEN,
  GeminiBudgetService,
  PlaylistGraphRunner,
  type AssembledPlaylist,
  type PlaylistGraphStateType,
} from '@/agent';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { AppShutdownService, DomainException } from '@/common';
import { AppConfigService, parseEnv } from '@/config';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import { GenerationLimiterService } from './generation-limiter.service';
import { PlaylistsService } from './playlists.service';

const TEST_REQUEST_TIMEOUT_MS = 1_500;

function createAssembledPlaylist(): AssembledPlaylist {
  return {
    title: 'Morning Indie Run',
    moodSummary: 'Upbeat indie rock tracks to keep a steady running pace.',
    coverCollageUrls: [
      'https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg',
      'https://e-cdns-images.dzcdn.net/images/cover/2/250x250.jpg',
    ],
    totalDurationSec: 420,
    trackCount: 2,
    fulfillment: {
      status: 'partial',
      reason: 'insufficient_duration',
      missingTracks: 0,
      missingDurationSec: 1380,
      durationDeltaSec: -1380,
      durationWithinTolerance: false,
    },
    constraintsApplied: {
      targetDurationSec: 1800,
      allowExplicit: false,
      popularityBalance: 'balanced',
      moodTags: ['indie rock', 'upbeat', 'running'],
    },
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    metrics: {
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'not_needed',
      resolvedCount: 2,
      fallbackUsedCount: 0,
      latencyMs: 1250,
    },
    tracks: [
      {
        isrc: 'USRC17607839',
        deezerTrackId: '101',
        title: 'Run Fast',
        artist: 'The Runners',
        album: 'Daybreak',
        durationSec: 210,
        explicit: false,
        popularityRank: 550000,
        coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/1/250x250.jpg',
        previewUrl: 'https://cdns-preview.dzcdn.net/stream/1.mp3',
        previewSource: 'deezer',
        externalUrl: 'https://www.deezer.com/track/101',
        reason: 'Driving tempo ideal for running.',
      },
      {
        isrc: null,
        deezerTrackId: '102',
        title: 'Quiet Horizon',
        artist: 'Coastline',
        album: 'Early Light',
        durationSec: 210,
        explicit: false,
        popularityRank: 320000,
        coverUrl: null,
        previewUrl: null,
        previewSource: 'none',
        externalUrl: 'https://www.deezer.com/track/102',
      },
    ],
  };
}

function createGraphState(
  prompt: string,
  finalPlaylist: AssembledPlaylist | null,
): PlaylistGraphStateType {
  return {
    prompt,
    title: finalPlaylist?.title ?? '',
    moodSummary: finalPlaylist?.moodSummary ?? '',
    constraints: finalPlaylist?.constraintsApplied ?? null,
    pendingProposals: [],
    proposedTracks: [],
    resolvedTracks: finalPlaylist?.tracks ?? [],
    unresolvedProposals: [],
    attribution: finalPlaylist?.attribution ?? {
      providers: [],
      deezer: DEEZER_ATTRIBUTION,
    },
    validatedTracks: finalPlaylist?.tracks ?? [],
    rejectedTracks: [],
    gapReport: null,
    retryCount: 0,
    retryOutcome: finalPlaylist?.metrics.retryOutcome ?? 'not_needed',
    metrics: {
      llmCalls: 1,
      fallbackUsedCount: 0,
      startedAtMs: 1000,
    },
    finalPlaylist,
  };
}

describe('PlaylistsService', () => {
  const runMock = vi.fn<PlaylistGraphRunner['run']>();
  let service: PlaylistsService;
  let generationLimiter: GenerationLimiterService;
  let shutdown: AppShutdownService;
  let budgetNowMs = 1_700_000_000_000;

  async function createService(envOverrides: Record<string, string | undefined> = {}) {
    const config = new AppConfigService(
      parseEnv({
        REQUEST_TIMEOUT_MS: String(TEST_REQUEST_TIMEOUT_MS),
        MAX_CONCURRENT_GENERATIONS: '2',
        GEMINI_BUDGET_WINDOW_MS: '60000',
        GEMINI_BUDGET_MAX_CALLS: '5',
        SHUTDOWN_DRAIN_TIMEOUT_MS: '500',
        ...envOverrides,
      }),
    );
    const moduleRef = await Test.createTestingModule({
      providers: [
        AppShutdownService,
        PlaylistsService,
        GenerationLimiterService,
        GeminiBudgetService,
        {
          provide: GEMINI_BUDGET_NOW_TOKEN,
          useValue: () => budgetNowMs,
        },
        {
          provide: PlaylistGraphRunner,
          useValue: { run: runMock },
        },
        {
          provide: AppConfigService,
          useValue: config,
        },
      ],
    }).compile();

    return {
      service: moduleRef.get(PlaylistsService),
      generationLimiter: moduleRef.get(GenerationLimiterService),
      geminiBudget: moduleRef.get(GeminiBudgetService),
      shutdown: moduleRef.get(AppShutdownService),
    };
  }

  beforeEach(async () => {
    runMock.mockReset();
    budgetNowMs = 1_700_000_000_000;

    const created = await createService();
    service = created.service;
    generationLimiter = created.generationLimiter;
    shutdown = created.shutdown;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('CA-1: delegates dto.prompt with signal and deadlineAtMs to PlaylistGraphRunner.run and returns finalPlaylist unchanged', async () => {
    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);

    const playlist = createAssembledPlaylist();
    const dto: GeneratePlaylistRequestDto = {
      prompt: 'upbeat indie rock for a morning run',
    };
    runMock.mockImplementation((_prompt, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.signal?.aborted).toBe(false);
      expect(options?.deadlineAtMs).toBe(fixedNow + TEST_REQUEST_TIMEOUT_MS);
      return Promise.resolve(createGraphState(dto.prompt, playlist));
    });

    const result = await service.generate(dto);

    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith(dto.prompt, {
      signal: expect.any(AbortSignal) as AbortSignal,
      deadlineAtMs: fixedNow + TEST_REQUEST_TIMEOUT_MS,
    });
    expect(result).toBe(playlist);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-1: aborts signal and rejects with 504 REQUEST_TIMEOUT when requestTimeoutMs elapses before graphRunner resolves', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    let rejectLate: ((reason?: unknown) => void) | undefined;

    runMock.mockImplementation((_prompt, options) => {
      capturedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        rejectLate = reject;
      });
    });

    const dto: GeneratePlaylistRequestDto = { prompt: 'slow request prompt' };
    const caughtPromise = service.generate(dto).catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(TEST_REQUEST_TIMEOUT_MS - 1);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const caught = await caughtPromise;

    expect(capturedSignal?.aborted).toBe(true);
    expect(caught).toBeInstanceOf(DomainException);
    const domainError = caught as DomainException;
    expect(domainError.code).toBe('REQUEST_TIMEOUT');
    expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
    expect(domainError.message).toBe('Playlist generation timed out');
    expect(vi.getTimerCount()).toBe(0);

    // A late rejection from the losing promise must not trigger an unhandled rejection.
    rejectLate?.(new Error('late downstream abort'));
    await Promise.resolve();
  });

  it.each([
    {
      label: '422 INSUFFICIENT_TRACKS',
      error: new DomainException(
        'INSUFFICIENT_TRACKS',
        'No valid tracks could be assembled',
        HttpStatus.UNPROCESSABLE_ENTITY,
        { found: 0 },
      ),
    },
    {
      label: '429 LLM_QUOTA_EXCEEDED',
      error: new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'Gemini quota exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
      ),
    },
    {
      label: '503 LLM_UNAVAILABLE',
      error: new DomainException(
        'LLM_UNAVAILABLE',
        'Gemini service unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      ),
    },
    {
      label: '504 LLM_UNAVAILABLE',
      error: new DomainException(
        'LLM_UNAVAILABLE',
        'Gemini request timed out',
        HttpStatus.GATEWAY_TIMEOUT,
      ),
    },
    {
      label: '503 CATALOG_UNAVAILABLE',
      error: new DomainException(
        'CATALOG_UNAVAILABLE',
        'Catalog service unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      ),
    },
  ])('CA-4: rethrows DomainException unchanged ($label) and clears timer', async ({ error }) => {
    vi.useFakeTimers();
    const dto: GeneratePlaylistRequestDto = { prompt: 'chill lofi beats' };
    runMock.mockRejectedValue(error);

    await expect(service.generate(dto)).rejects.toBe(error);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith(dto.prompt, {
      signal: expect.any(AbortSignal) as AbortSignal,
      deadlineAtMs: expect.any(Number) as number,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('CA-4: throws DomainException INTERNAL_ERROR (500) when finalPlaylist is null', async () => {
    const dto: GeneratePlaylistRequestDto = { prompt: 'ambient synth for focus' };
    runMock.mockResolvedValue(createGraphState(dto.prompt, null));

    const caught: unknown = await service.generate(dto).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(DomainException);
    const domainError = caught as DomainException;
    expect(domainError.code).toBe('INTERNAL_ERROR');
    expect(domainError.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(domainError.message).toBe('Playlist generation did not produce a playlist');
  });

  describe('external cancellation (CA-5, CA-6)', () => {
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

    it('CA-5: rejects immediately with AbortError without calling graphRunner or creating timers when options.signal is already aborted', async () => {
      vi.useFakeTimers();
      const external = new AbortController();
      external.abort();
      const { addSpy, removeSpy } = spyAbortListeners(external.signal);
      const dto: GeneratePlaylistRequestDto = { prompt: 'already disconnected prompt' };

      const caught: unknown = await service
        .generate(dto, { signal: external.signal })
        .catch((err: unknown) => err);

      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(caught).not.toBeInstanceOf(DomainException);
      expect(runMock).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(addSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it('CA-6: aborts runner signal, rejects with AbortError instead of 504, and cleans up timer and listener when options.signal aborts in flight', async () => {
      vi.useFakeTimers();
      const external = new AbortController();
      const { expectAllAbortListenersRemoved } = spyAbortListeners(external.signal);
      let capturedSignal: AbortSignal | undefined;
      let rejectLate: ((reason?: unknown) => void) | undefined;

      runMock.mockImplementation((_prompt, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      });

      const dto: GeneratePlaylistRequestDto = { prompt: 'client disconnects mid flight' };
      let settled = false;
      const caughtPromise = service
        .generate(dto, { signal: external.signal })
        .catch((err: unknown) => err)
        .finally(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(TEST_REQUEST_TIMEOUT_MS - 100);
      expect(capturedSignal?.aborted).toBe(false);

      external.abort();
      await Promise.resolve();
      await Promise.resolve();
      if (!settled) {
        // Avoid hanging before T3 is implemented; let the request timeout settle the test.
        await vi.advanceTimersByTimeAsync(100);
      }
      const caught = await caughtPromise;

      expect(capturedSignal?.aborted).toBe(true);
      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(caught).not.toBeInstanceOf(DomainException);
      expect(vi.getTimerCount()).toBe(0);
      expectAllAbortListenersRemoved();

      // A late rejection from the aborted runner must not trigger an unhandled rejection.
      rejectLate?.(new Error('late downstream abort'));
      await Promise.resolve();
    });

    it('CA-5: clears timer and removes external abort listener on successful completion', async () => {
      vi.useFakeTimers();
      const external = new AbortController();
      const { expectAllAbortListenersRemoved } = spyAbortListeners(external.signal);
      const playlist = createAssembledPlaylist();
      const dto: GeneratePlaylistRequestDto = { prompt: 'happy path with abort signal' };
      runMock.mockResolvedValue(createGraphState(dto.prompt, playlist));

      const result = await service.generate(dto, { signal: external.signal });

      expect(result).toBe(playlist);
      expect(vi.getTimerCount()).toBe(0);
      expectAllAbortListenersRemoved();
    });

    it('CA-5: clears timer and removes external abort listener when graphRunner throws a DomainException', async () => {
      vi.useFakeTimers();
      const external = new AbortController();
      const { expectAllAbortListenersRemoved } = spyAbortListeners(external.signal);
      const error = new DomainException(
        'CATALOG_UNAVAILABLE',
        'Catalog unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
      const dto: GeneratePlaylistRequestDto = { prompt: 'domain error with abort signal' };
      runMock.mockRejectedValue(error);

      await expect(service.generate(dto, { signal: external.signal })).rejects.toBe(error);
      expect(vi.getTimerCount()).toBe(0);
      expectAllAbortListenersRemoved();
    });

    it('CA-6: still rejects with 504 REQUEST_TIMEOUT and removes external abort listener when requestTimeoutMs expires while options.signal remains active', async () => {
      vi.useFakeTimers();
      const external = new AbortController();
      const { expectAllAbortListenersRemoved } = spyAbortListeners(external.signal);
      let capturedSignal: AbortSignal | undefined;
      let rejectLate: ((reason?: unknown) => void) | undefined;

      runMock.mockImplementation((_prompt, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      });

      const dto: GeneratePlaylistRequestDto = { prompt: 'real timeout with active signal' };
      const caughtPromise = service
        .generate(dto, { signal: external.signal })
        .catch((err: unknown) => err);

      await vi.advanceTimersByTimeAsync(TEST_REQUEST_TIMEOUT_MS);
      const caught = await caughtPromise;

      expect(capturedSignal?.aborted).toBe(true);
      expect(external.signal.aborted).toBe(false);
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('REQUEST_TIMEOUT');
      expect(domainError.getStatus()).toBe(HttpStatus.GATEWAY_TIMEOUT);
      expect(vi.getTimerCount()).toBe(0);
      expectAllAbortListenersRemoved();

      rejectLate?.(new Error('late timeout abort'));
      await Promise.resolve();
    });
  });

  describe('concurrency admission & Gemini budget pre-check (CA-1, CA-2)', () => {
    it('CA-1: rejects excess concurrent generations early with 503 CAPACITY_EXCEEDED without calling graphRunner and admits again after completion', async () => {
      const playlist = createAssembledPlaylist();
      const resolvers: Array<() => void> = [];

      runMock.mockImplementation((prompt) => {
        return new Promise((resolve) => {
          resolvers.push(() => resolve(createGraphState(prompt, playlist)));
        });
      });

      const first = service.generate({ prompt: 'concurrent prompt 1' });
      const second = service.generate({ prompt: 'concurrent prompt 2' });

      expect(generationLimiter.inFlight).toBe(2);
      expect(runMock).toHaveBeenCalledTimes(2);

      const thirdError: unknown = await service
        .generate({ prompt: 'concurrent prompt 3' })
        .catch((err: unknown) => err);

      expect(thirdError).toBeInstanceOf(DomainException);
      const domainError = thirdError as DomainException;
      expect(domainError.code).toBe('CAPACITY_EXCEEDED');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(runMock).toHaveBeenCalledTimes(2);
      expect(generationLimiter.inFlight).toBe(2);

      resolvers[0]?.();
      await first;
      expect(generationLimiter.inFlight).toBe(1);

      const fourth = service.generate({ prompt: 'concurrent prompt 4' });
      expect(generationLimiter.inFlight).toBe(2);
      expect(runMock).toHaveBeenCalledTimes(3);

      resolvers[1]?.();
      resolvers[2]?.();
      await Promise.all([second, fourth]);
      expect(generationLimiter.inFlight).toBe(0);
    });

    it('CA-1: releases concurrency permit after DomainException and unexpected errors', async () => {
      const playlist = createAssembledPlaylist();
      const domainErr = new DomainException(
        'LLM_UNAVAILABLE',
        'LLM down',
        HttpStatus.SERVICE_UNAVAILABLE,
      );

      runMock.mockRejectedValueOnce(domainErr);
      await expect(service.generate({ prompt: 'fails with domain error' })).rejects.toBe(domainErr);
      expect(generationLimiter.inFlight).toBe(0);

      const unexpectedErr = new Error('Unexpected boom');
      runMock.mockRejectedValueOnce(unexpectedErr);
      await expect(service.generate({ prompt: 'fails with unexpected error' })).rejects.toBe(
        unexpectedErr,
      );
      expect(generationLimiter.inFlight).toBe(0);

      runMock.mockResolvedValueOnce(createGraphState('recovers cleanly', playlist));
      await expect(service.generate({ prompt: 'recovers cleanly' })).resolves.toBe(playlist);
      expect(generationLimiter.inFlight).toBe(0);
    });

    it('CA-1: releases concurrency permit after 504 REQUEST_TIMEOUT and admits the next generation', async () => {
      vi.useFakeTimers();
      const playlist = createAssembledPlaylist();
      let rejectLate: ((reason?: unknown) => void) | undefined;

      runMock.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      );

      const timedOutPromise = service
        .generate({ prompt: 'times out while holding permit' })
        .catch((err: unknown) => err);

      expect(generationLimiter.inFlight).toBe(1);
      await vi.advanceTimersByTimeAsync(TEST_REQUEST_TIMEOUT_MS);
      const caught = await timedOutPromise;

      expect(caught).toBeInstanceOf(DomainException);
      expect((caught as DomainException).code).toBe('REQUEST_TIMEOUT');
      expect(generationLimiter.inFlight).toBe(0);

      rejectLate?.(new Error('late timeout rejection'));
      await Promise.resolve();

      runMock.mockResolvedValueOnce(createGraphState('admitted after timeout', playlist));
      await expect(service.generate({ prompt: 'admitted after timeout' })).resolves.toBe(playlist);
      expect(generationLimiter.inFlight).toBe(0);
    });

    it('CA-1: releases concurrency permit on in-flight AbortError and does not acquire permit when signal is already aborted', async () => {
      const playlist = createAssembledPlaylist();
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();

      const preAbortedErr: unknown = await service
        .generate({ prompt: 'already aborted' }, { signal: alreadyAborted.signal })
        .catch((err: unknown) => err);
      expect(preAbortedErr).toMatchObject({ name: 'AbortError' });
      expect(generationLimiter.inFlight).toBe(0);

      const external = new AbortController();
      let rejectLate: ((reason?: unknown) => void) | undefined;
      runMock.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      );

      const abortedPromise = service
        .generate({ prompt: 'aborted in flight' }, { signal: external.signal })
        .catch((err: unknown) => err);

      expect(generationLimiter.inFlight).toBe(1);
      external.abort();
      const caught = await abortedPromise;

      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(generationLimiter.inFlight).toBe(0);

      rejectLate?.(new Error('late abort rejection'));
      await Promise.resolve();

      runMock.mockResolvedValueOnce(createGraphState('admitted after abort', playlist));
      await expect(service.generate({ prompt: 'admitted after abort' })).resolves.toBe(playlist);
      expect(generationLimiter.inFlight).toBe(0);
    });

    it('CA-2: rejects early with 429 LLM_QUOTA_EXCEEDED and retryAfterSec when Gemini budget is exhausted, releases concurrency permit, and recovers when window expires', async () => {
      vi.useFakeTimers();
      const created = await createService({
        MAX_CONCURRENT_GENERATIONS: '1',
        GEMINI_BUDGET_WINDOW_MS: '60000',
        GEMINI_BUDGET_MAX_CALLS: '2',
      });
      const localService = created.service;
      const localLimiter = created.generationLimiter;
      const localBudget = created.geminiBudget;

      // Exhaust the shared Gemini budget before calling PlaylistsService.generate()
      expect(localBudget.tryConsume()).toEqual({ allowed: true });
      budgetNowMs += 10_000;
      expect(localBudget.tryConsume()).toEqual({ allowed: true });
      budgetNowMs += 5_000; // 15s since oldest -> 45s remaining

      const caught: unknown = await localService
        .generate({ prompt: 'should fail before graphRunner' })
        .catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('LLM_QUOTA_EXCEEDED');
      expect(domainError.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(domainError.retryAfterSec).toBe(45);
      expect(runMock).not.toHaveBeenCalled();
      expect(localLimiter.inFlight).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // Advance past window expiration -> request is admitted again
      budgetNowMs += 45_001;
      const playlist = createAssembledPlaylist();
      runMock.mockResolvedValueOnce(createGraphState('recovered after budget window', playlist));

      await expect(
        localService.generate({ prompt: 'recovered after budget window' }),
      ).resolves.toBe(playlist);
      expect(runMock).toHaveBeenCalledTimes(1);
      expect(localLimiter.inFlight).toBe(0);
    });
  });

  describe('shutdown drain and cancellation (CA-3)', () => {
    it('CA-3: rejects new generations immediately with 503 SERVICE_UNAVAILABLE during shutdown without invoking graphRunner or acquiring permits', async () => {
      await shutdown.beginShutdown('SIGTERM');

      const caught: unknown = await service
        .generate({ prompt: 'arrives after shutdown started' })
        .catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('SERVICE_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(runMock).not.toHaveBeenCalled();
      expect(generationLimiter.inFlight).toBe(0);
      expect(shutdown.inFlight).toBe(0);
    });

    it('CA-3: allows an active generation to finish before drain timeout while rejecting new requests with 503 SERVICE_UNAVAILABLE', async () => {
      const playlist = createAssembledPlaylist();
      let resolveActive: ((value: PlaylistGraphStateType) => void) | undefined;

      runMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveActive = resolve;
          }),
      );

      const activePromise = service.generate({ prompt: 'in-flight before shutdown' });
      expect(generationLimiter.inFlight).toBe(1);
      expect(shutdown.inFlight).toBe(1);

      const drainPromise = shutdown.beginShutdown('SIGTERM');

      const rejectedDuringDrain: unknown = await service
        .generate({ prompt: 'new request during drain' })
        .catch((err: unknown) => err);

      expect(rejectedDuringDrain).toBeInstanceOf(DomainException);
      const domainError = rejectedDuringDrain as DomainException;
      expect(domainError.code).toBe('SERVICE_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(runMock).toHaveBeenCalledTimes(1);

      resolveActive?.(createGraphState('in-flight before shutdown', playlist));
      await expect(activePromise).resolves.toBe(playlist);
      await drainPromise;

      expect(shutdown.abortSignal.aborted).toBe(false);
      expect(generationLimiter.inFlight).toBe(0);
      expect(shutdown.inFlight).toBe(0);
    });

    it('CA-3: cancels an active generation with 503 SERVICE_UNAVAILABLE when shutdown drain timeout expires and releases permits', async () => {
      vi.useFakeTimers();
      const created = await createService({
        SHUTDOWN_DRAIN_TIMEOUT_MS: '200',
        REQUEST_TIMEOUT_MS: '5000',
      });
      const localService = created.service;
      const localLimiter = created.generationLimiter;
      const localShutdown = created.shutdown;

      let capturedSignal: AbortSignal | undefined;
      let rejectLate: ((reason?: unknown) => void) | undefined;

      runMock.mockImplementationOnce((_prompt, options) => {
        capturedSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectLate = reject;
        });
      });

      let settled = false;
      const activePromise = localService
        .generate({ prompt: 'hangs beyond shutdown drain timeout' })
        .catch((err: unknown) => err)
        .finally(() => {
          settled = true;
        });

      expect(localLimiter.inFlight).toBe(1);
      expect(localShutdown.inFlight).toBe(1);

      const drainPromise = localShutdown.beginShutdown('SIGTERM');

      await vi.advanceTimersByTimeAsync(199);
      expect(settled).toBe(false);
      expect(localShutdown.abortSignal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      await Promise.resolve();

      const settledBeforeRequestTimeout = settled;
      if (!settled) {
        // Avoid hanging before T3 is implemented; let request timeout settle the test.
        await vi.advanceTimersByTimeAsync(5000);
      }

      const caught = await activePromise;
      await drainPromise;

      expect(settledBeforeRequestTimeout).toBe(true);
      expect(localShutdown.abortSignal.aborted).toBe(true);
      expect(capturedSignal?.aborted).toBe(true);
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('SERVICE_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(localLimiter.inFlight).toBe(0);
      expect(localShutdown.inFlight).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      rejectLate?.(new Error('late shutdown abort'));
      await Promise.resolve();
    });

    it('CA-3: preserves client AbortError instead of 503 SERVICE_UNAVAILABLE when client disconnects before drain timeout expires', async () => {
      vi.useFakeTimers();
      const created = await createService({
        SHUTDOWN_DRAIN_TIMEOUT_MS: '500',
        REQUEST_TIMEOUT_MS: '5000',
      });
      const localService = created.service;
      const localLimiter = created.generationLimiter;
      const localShutdown = created.shutdown;

      const clientController = new AbortController();
      let rejectLate: ((reason?: unknown) => void) | undefined;

      runMock.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      );

      const activePromise = localService
        .generate(
          { prompt: 'client disconnects while draining' },
          { signal: clientController.signal },
        )
        .catch((err: unknown) => err);

      expect(localLimiter.inFlight).toBe(1);
      expect(localShutdown.inFlight).toBe(1);

      const drainPromise = localShutdown.beginShutdown('SIGTERM');

      await vi.advanceTimersByTimeAsync(50);
      clientController.abort();

      const caught = await activePromise;
      await drainPromise;

      expect(caught).toMatchObject({ name: 'AbortError' });
      expect(caught).not.toBeInstanceOf(DomainException);
      expect(localShutdown.abortSignal.aborted).toBe(false);
      expect(localLimiter.inFlight).toBe(0);
      expect(localShutdown.inFlight).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      rejectLate?.(new Error('late client abort'));
      await Promise.resolve();
    });

    it('CA-3: maps REQUEST_TIMEOUT to 503 SERVICE_UNAVAILABLE when shutdown drain aborts as the request deadline expires', async () => {
      vi.useFakeTimers();
      const created = await createService({
        SHUTDOWN_DRAIN_TIMEOUT_MS: '1200',
        REQUEST_TIMEOUT_MS: '1000',
      });
      const localService = created.service;
      const localLimiter = created.generationLimiter;
      const localShutdown = created.shutdown;

      const originalRemoveEventListener = localShutdown.abortSignal.removeEventListener.bind(
        localShutdown.abortSignal,
      );
      let triggeredShutdownAbort = false;
      vi.spyOn(localShutdown.abortSignal, 'removeEventListener').mockImplementation(
        (type, listener, options) => {
          originalRemoveEventListener(type, listener, options);
          if (!triggeredShutdownAbort && type === 'abort') {
            triggeredShutdownAbort = true;
            // Simula que el drenaje vence entre el catch de runPlaylistGraphWithDeadline
            // (que ya lanzó REQUEST_TIMEOUT) y el catch de PlaylistsService.generate.
            vi.advanceTimersByTime(200);
          }
        },
      );

      let rejectLate: ((reason?: unknown) => void) | undefined;
      runMock.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
      );

      const activePromise = localService
        .generate({ prompt: 'times out right as shutdown aborts' })
        .catch((err: unknown) => err);

      const drainPromise = localShutdown.beginShutdown('SIGTERM');

      await vi.advanceTimersByTimeAsync(1000);
      const caught = await activePromise;
      await drainPromise;

      expect(triggeredShutdownAbort).toBe(true);
      expect(localShutdown.abortSignal.aborted).toBe(true);
      expect(caught).toBeInstanceOf(DomainException);
      const domainError = caught as DomainException;
      expect(domainError.code).toBe('SERVICE_UNAVAILABLE');
      expect(domainError.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect(localLimiter.inFlight).toBe(0);
      expect(localShutdown.inFlight).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      rejectLate?.(new Error('late timeout abort'));
      await Promise.resolve();
    });

    it.each([
      {
        label: '503 LLM_UNAVAILABLE',
        error: new DomainException(
          'LLM_UNAVAILABLE',
          'Gemini service unavailable',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      },
      {
        label: '429 LLM_QUOTA_EXCEEDED',
        error: new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'Gemini quota exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
        ),
      },
      {
        label: '422 INSUFFICIENT_TRACKS',
        error: new DomainException(
          'INSUFFICIENT_TRACKS',
          'No matching tracks could be assembled',
          HttpStatus.UNPROCESSABLE_ENTITY,
          { found: 0 },
        ),
      },
      {
        label: '503 CATALOG_UNAVAILABLE',
        error: new DomainException(
          'CATALOG_UNAVAILABLE',
          'Catalog service unavailable',
          HttpStatus.SERVICE_UNAVAILABLE,
        ),
      },
      {
        label: '400 VALIDATION_ERROR',
        error: new DomainException(
          'VALIDATION_ERROR',
          'Invalid prompt constraints',
          HttpStatus.BAD_REQUEST,
        ),
      },
      {
        label: 'unexpected Error',
        error: new Error('Unexpected provider failure'),
      },
    ])(
      'CA-3: propagates non-cancellation error unchanged during shutdown drain ($label)',
      async ({ error }) => {
        vi.useFakeTimers();
        const created = await createService({
          SHUTDOWN_DRAIN_TIMEOUT_MS: '200',
          REQUEST_TIMEOUT_MS: '5000',
        });
        const localService = created.service;
        const localLimiter = created.generationLimiter;
        const localShutdown = created.shutdown;

        const originalRemoveEventListener = localShutdown.abortSignal.removeEventListener.bind(
          localShutdown.abortSignal,
        );
        let triggeredShutdownAbort = false;
        vi.spyOn(localShutdown.abortSignal, 'removeEventListener').mockImplementation(
          (type, listener, options) => {
            originalRemoveEventListener(type, listener, options);
            if (!triggeredShutdownAbort && type === 'abort') {
              triggeredShutdownAbort = true;
              // Simula que el drenaje vence entre el catch de runPlaylistGraphWithDeadline
              // y el catch de PlaylistsService.generate.
              vi.advanceTimersByTime(200);
            }
          },
        );

        let rejectRun: ((reason?: unknown) => void) | undefined;
        runMock.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectRun = reject;
            }),
        );

        const activePromise = localService
          .generate({ prompt: 'fails with real error while shutdown aborts' })
          .catch((err: unknown) => err);

        const drainPromise = localShutdown.beginShutdown('SIGTERM');

        rejectRun?.(error);
        const caught = await activePromise;
        await drainPromise;

        expect(triggeredShutdownAbort).toBe(true);
        expect(localShutdown.abortSignal.aborted).toBe(true);
        expect(caught).toBe(error);
        expect(localLimiter.inFlight).toBe(0);
        expect(localShutdown.inFlight).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });
});
