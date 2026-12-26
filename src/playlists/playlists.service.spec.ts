import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistGraphRunner, type AssembledPlaylist, type PlaylistGraphStateType } from '@/agent';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { DomainException } from '@/common';
import { AppConfigService, parseEnv } from '@/config';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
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

  beforeEach(async () => {
    runMock.mockReset();

    const config = new AppConfigService(
      parseEnv({ REQUEST_TIMEOUT_MS: String(TEST_REQUEST_TIMEOUT_MS) }),
    );
    const moduleRef = await Test.createTestingModule({
      providers: [
        PlaylistsService,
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

    service = moduleRef.get(PlaylistsService);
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
});
