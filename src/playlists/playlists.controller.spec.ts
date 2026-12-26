import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { HttpStatus, RequestMethod } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { DomainException, ERROR_CODES, ErrorEnvelopeDto } from '@/common';
import { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';
import { PlaylistsController } from './playlists.controller';
import { PlaylistsService } from './playlists.service';

const SWAGGER_API_TAGS = 'swagger/apiUseTags';
const SWAGGER_API_OPERATION = 'swagger/apiOperation';
const SWAGGER_API_RESPONSE = 'swagger/apiResponse';
const SWAGGER_API_PARAMETERS = 'swagger/apiParameters';

function createPlaylistResponse(): GeneratePlaylistResponseDto {
  return {
    title: 'Late Night Focus',
    moodSummary: 'Minimal instrumental tracks for deep work.',
    coverCollageUrls: ['https://e-cdns-images.dzcdn.net/images/cover/10/250x250.jpg'],
    totalDurationSec: 240,
    trackCount: 1,
    fulfillment: {
      status: 'complete',
      reason: null,
      missingTracks: 0,
      missingDurationSec: 0,
      durationDeltaSec: null,
      durationWithinTolerance: null,
    },
    constraintsApplied: {
      allowExplicit: false,
      popularityBalance: 'discovery',
      moodTags: ['ambient', 'focus'],
    },
    attribution: {
      providers: ['deezer'],
      deezer: DEEZER_ATTRIBUTION,
    },
    metrics: {
      llmCalls: 1,
      retryCount: 0,
      retryOutcome: 'not_needed',
      resolvedCount: 1,
      fallbackUsedCount: 0,
      latencyMs: 980,
    },
    tracks: [
      {
        isrc: 'USRC12345678',
        deezerTrackId: '999',
        title: 'Driftwood',
        artist: 'Tape Echo',
        album: 'Quiet Rooms',
        durationSec: 240,
        explicit: false,
        popularityRank: 120000,
        coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/10/250x250.jpg',
        previewUrl: 'https://cdns-preview.dzcdn.net/stream/999.mp3',
        previewSource: 'deezer',
        externalUrl: 'https://www.deezer.com/track/999',
      },
    ],
  };
}

describe('PlaylistsController', () => {
  const generateMock = vi.fn<PlaylistsService['generate']>();
  let controller: PlaylistsController;

  beforeEach(async () => {
    generateMock.mockReset();

    const moduleRef = await Test.createTestingModule({
      controllers: [PlaylistsController],
      providers: [
        {
          provide: PlaylistsService,
          useValue: { generate: generateMock },
        },
      ],
    }).compile();

    controller = moduleRef.get(PlaylistsController);
  });

  it('CA-1: delegates generate(dto) to PlaylistsService.generate and returns the playlist', async () => {
    const dto: GeneratePlaylistRequestDto = {
      prompt: 'minimal instrumental tracks for deep work',
    };
    const response = createPlaylistResponse();
    generateMock.mockResolvedValue(response);

    const result = await controller.generate(dto);

    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(generateMock).toHaveBeenCalledWith(dto);
    expect(result).toBe(response);
  });

  it('CA-1: configures POST /playlists/generate route returning HTTP 200 OK', () => {
    const generateHandler = PlaylistsController.prototype.generate;

    expect(Reflect.getMetadata(PATH_METADATA, PlaylistsController)).toBe('playlists');
    expect(Reflect.getMetadata(PATH_METADATA, generateHandler)).toBe('generate');
    expect(Reflect.getMetadata(METHOD_METADATA, generateHandler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, generateHandler)).toBe(HttpStatus.OK);
  });

  it('CA-2: binds the generate request body parameter to GeneratePlaylistRequestDto', () => {
    const routeArgs = Reflect.getMetadata(ROUTE_ARGS_METADATA, PlaylistsController, 'generate') as
      Record<string, { index: number }> | undefined;
    const paramTypes = Reflect.getMetadata(
      'design:paramtypes',
      PlaylistsController.prototype,
      'generate',
    ) as unknown[] | undefined;

    expect(routeArgs).toBeDefined();
    const bodyArgKey = Object.keys(routeArgs ?? {}).find((key) =>
      key.startsWith(`${RouteParamtypes.BODY}:`),
    );
    expect(bodyArgKey).toBeDefined();
    expect(paramTypes?.[0]).toBe(GeneratePlaylistRequestDto);
  });

  it.each([
    {
      label: '422 INSUFFICIENT_TRACKS',
      error: new DomainException(
        'INSUFFICIENT_TRACKS',
        'No valid tracks found',
        HttpStatus.UNPROCESSABLE_ENTITY,
      ),
    },
    {
      label: '429 LLM_QUOTA_EXCEEDED',
      error: new DomainException(
        'LLM_QUOTA_EXCEEDED',
        'Quota exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
      ),
    },
    {
      label: '503 LLM_UNAVAILABLE',
      error: new DomainException(
        'LLM_UNAVAILABLE',
        'Provider unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      ),
    },
  ])('CA-4: propagates errors thrown by PlaylistsService ($label)', async ({ error }) => {
    const dto: GeneratePlaylistRequestDto = { prompt: 'sad acoustic songs' };
    generateMock.mockRejectedValue(error);

    await expect(controller.generate(dto)).rejects.toBe(error);
  });

  it('CA-4: declares Swagger tag playlists, operation metadata, and 200/400/422/429/500/503/504 responses', () => {
    const generateHandler = PlaylistsController.prototype.generate;
    const tags = Reflect.getMetadata(SWAGGER_API_TAGS, PlaylistsController) as string[] | undefined;
    const operation = Reflect.getMetadata(SWAGGER_API_OPERATION, generateHandler) as
      Record<string, unknown> | undefined;
    const responses = Reflect.getMetadata(SWAGGER_API_RESPONSE, generateHandler) as
      Record<string, { type?: unknown }> | undefined;

    expect(tags).toContain('playlists');
    expect(operation).toBeDefined();
    expect(responses?.['200']?.type).toBe(GeneratePlaylistResponseDto);

    for (const status of ['400', '422', '429', '500', '503', '504'] as const) {
      expect(responses?.[status]?.type, `response ${status} should use ErrorEnvelopeDto`).toBe(
        ErrorEnvelopeDto,
      );
    }
  });

  it('CA-5: declares X-Request-Id header, 429 RATE_LIMITED/LLM_QUOTA_EXCEEDED with Retry-After, 500 INTERNAL_ERROR, and response examples in Swagger metadata', () => {
    const generateHandler = PlaylistsController.prototype.generate;
    const parameters = Reflect.getMetadata(SWAGGER_API_PARAMETERS, generateHandler) as
      Array<{ in?: string; name?: string; required?: boolean }> | undefined;
    const headers = parameters?.filter((param) => param.in === 'header');
    const responses = Reflect.getMetadata(SWAGGER_API_RESPONSE, generateHandler) as
      | Record<
          string,
          {
            type?: unknown;
            description?: string;
            headers?: Record<string, unknown>;
            examples?: Record<string, { value?: unknown }>;
          }
        >
      | undefined;

    expect(headers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          in: 'header',
          name: 'X-Request-Id',
          required: false,
        }),
      ]),
    );

    for (const status of ['200', '400', '422', '429', '500', '503', '504'] as const) {
      expect(
        responses?.[status]?.headers?.['X-Request-Id'],
        `response ${status} should document X-Request-Id header`,
      ).toBeDefined();
      expect(
        Object.keys(responses?.[status]?.examples ?? {}).length,
        `response ${status} should document at least one example`,
      ).toBeGreaterThan(0);
    }

    const tooManyRequests = responses?.['429'];
    expect(tooManyRequests?.description).toContain('RATE_LIMITED');
    expect(tooManyRequests?.description).toContain('LLM_QUOTA_EXCEEDED');
    expect(tooManyRequests?.headers?.['Retry-After']).toBeDefined();
    expect(tooManyRequests?.examples?.rateLimited?.value).toMatchObject({
      error: { code: 'RATE_LIMITED' },
    });
    expect(tooManyRequests?.examples?.llmQuotaExceeded?.value).toMatchObject({
      error: { code: 'LLM_QUOTA_EXCEEDED' },
    });

    const internalError = responses?.['500'];
    expect(internalError?.type).toBe(ErrorEnvelopeDto);
    expect(internalError?.description).toContain('INTERNAL_ERROR');
    expect(internalError?.examples?.internalError?.value).toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
  });

  it('CA-1: includes REQUEST_TIMEOUT in ERROR_CODES and documents 504 timeout response', () => {
    const generateHandler = PlaylistsController.prototype.generate;
    const responses = Reflect.getMetadata(SWAGGER_API_RESPONSE, generateHandler) as
      Record<string, { type?: unknown; description?: string }> | undefined;

    expect(ERROR_CODES).toContain('REQUEST_TIMEOUT');
    expect(responses?.['504']?.type).toBe(ErrorEnvelopeDto);
    expect(responses?.['504']?.description).toBe('Request or upstream timed out');
  });

  describe('client disconnect handling (CA-5)', () => {
    interface MockResponse extends EventEmitter {
      destroyed: boolean;
      writableEnded: boolean;
    }

    function createMockResponse(
      overrides: Partial<{ destroyed: boolean; writableEnded: boolean }> = {},
    ): MockResponse {
      const res = new EventEmitter() as MockResponse;
      res.destroyed = overrides.destroyed ?? false;
      res.writableEnded = overrides.writableEnded ?? false;
      return res;
    }

    function createDeferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('CA-5: aborts signal passed to service and removes close listener when response closes prematurely (!writableEnded)', async () => {
      const dto: GeneratePlaylistRequestDto = { prompt: 'songs for a rainy evening' };
      const response = createPlaylistResponse();
      const res = createMockResponse({ destroyed: false, writableEnded: false });
      const deferred = createDeferred<GeneratePlaylistResponseDto>();
      let capturedSignal: AbortSignal | undefined;

      generateMock.mockImplementation((_dto, options) => {
        capturedSignal = options?.signal;
        options?.signal?.addEventListener(
          'abort',
          () => deferred.reject(new DOMException('Client disconnected', 'AbortError')),
          { once: true },
        );
        return deferred.promise;
      });

      const pending = controller
        .generate(dto, res as unknown as Response)
        .catch((err: unknown) => err);
      await Promise.resolve();
      res.emit('close');
      // Unblock the deferred if T3 is not yet implemented so the test fails fast.
      deferred.resolve(response);
      const outcome = await pending;

      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(true);
      expect(outcome).toMatchObject({ name: 'AbortError' });
      expect(res.listenerCount('close')).toBe(0);
    });

    it('CA-5: does not abort signal and removes close listener on normal close (writableEnded: true)', async () => {
      const dto: GeneratePlaylistRequestDto = { prompt: 'sunny afternoon acoustic' };
      const response = createPlaylistResponse();
      const res = createMockResponse({ destroyed: false, writableEnded: false });
      let capturedSignal: AbortSignal | undefined;

      generateMock.mockImplementation((_dto, options) => {
        capturedSignal = options?.signal;
        res.writableEnded = true;
        res.emit('close');
        return Promise.resolve(response);
      });

      const result = await controller.generate(dto, res as unknown as Response);

      expect(result).toBe(response);
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);
      expect(res.listenerCount('close')).toBe(0);
    });

    it('CA-5: passes an already-aborted signal without attaching a close listener when response is already destroyed', async () => {
      const dto: GeneratePlaylistRequestDto = { prompt: 'already closed connection' };
      const res = createMockResponse({ destroyed: true, writableEnded: false });
      const onSpy = vi.spyOn(res, 'on');
      let capturedSignal: AbortSignal | undefined;

      generateMock.mockImplementation((_dto, options) => {
        capturedSignal = options?.signal;
        return Promise.reject(new DOMException('Client disconnected', 'AbortError'));
      });

      const outcome = await controller
        .generate(dto, res as unknown as Response)
        .catch((err: unknown) => err);

      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(true);
      expect(onSpy).not.toHaveBeenCalled();
      expect(res.listenerCount('close')).toBe(0);
      expect(outcome).toMatchObject({ name: 'AbortError' });
    });

    it('CA-5: rejects with AbortError and removes close listener if client disconnects right as service resolves', async () => {
      const dto: GeneratePlaylistRequestDto = { prompt: 'race on response resolution' };
      const response = createPlaylistResponse();
      const res = createMockResponse({ destroyed: false, writableEnded: false });
      let capturedSignal: AbortSignal | undefined;

      generateMock.mockImplementation((_dto, options) => {
        capturedSignal = options?.signal;
        res.emit('close');
        return Promise.resolve(response);
      });

      const outcome = await controller
        .generate(dto, res as unknown as Response)
        .catch((err: unknown) => err);

      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(true);
      expect(outcome).toMatchObject({ name: 'AbortError' });
      expect(res.listenerCount('close')).toBe(0);
    });

    it('CA-5: removes close listener when service rejects with a DomainException', async () => {
      const dto: GeneratePlaylistRequestDto = { prompt: 'failing generation' };
      const res = createMockResponse({ destroyed: false, writableEnded: false });
      const error = new DomainException(
        'INSUFFICIENT_TRACKS',
        'No valid tracks found',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
      generateMock.mockRejectedValue(error);

      await expect(controller.generate(dto, res as unknown as Response)).rejects.toBe(error);
      expect(res.listenerCount('close')).toBe(0);
    });
  });
});
