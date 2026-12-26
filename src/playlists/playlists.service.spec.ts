import 'reflect-metadata';
import { HttpStatus } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaylistGraphRunner, type AssembledPlaylist, type PlaylistGraphStateType } from '@/agent';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { DomainException } from '@/common';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import { PlaylistsService } from './playlists.service';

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

    const moduleRef = await Test.createTestingModule({
      providers: [
        PlaylistsService,
        {
          provide: PlaylistGraphRunner,
          useValue: { run: runMock },
        },
      ],
    }).compile();

    service = moduleRef.get(PlaylistsService);
  });

  it('CA-1: delegates dto.prompt to PlaylistGraphRunner.run and returns finalPlaylist unchanged', async () => {
    const playlist = createAssembledPlaylist();
    const dto: GeneratePlaylistRequestDto = {
      prompt: 'upbeat indie rock for a morning run',
    };
    runMock.mockResolvedValue(createGraphState(dto.prompt, playlist));

    const result = await service.generate(dto);

    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith(dto.prompt);
    expect(result).toBe(playlist);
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
  ])('CA-4: rethrows DomainException unchanged ($label)', async ({ error }) => {
    const dto: GeneratePlaylistRequestDto = { prompt: 'chill lofi beats' };
    runMock.mockRejectedValue(error);

    await expect(service.generate(dto)).rejects.toBe(error);
    expect(runMock).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledWith(dto.prompt);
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
