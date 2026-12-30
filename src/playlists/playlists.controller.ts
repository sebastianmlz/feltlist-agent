import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiGatewayTimeoutResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { DEEZER_ATTRIBUTION } from '@/catalog';
import { ErrorEnvelopeDto } from '@/common';
import { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';
import { PlaylistsService } from './playlists.service';

const EXAMPLE_REQUEST_ID = '8b2c4e2a-5f2b-4d7c-9c2a-1e8b3c4d5e6f';

const RESPONSE_REQUEST_ID_HEADER = {
  'X-Request-Id': {
    description: 'Correlation ID echoed from the request or generated as a UUID',
    schema: {
      type: 'string',
      example: EXAMPLE_REQUEST_ID,
    },
  },
} as const;

const COMPLETE_PLAYLIST_EXAMPLE: GeneratePlaylistResponseDto = {
  title: 'Late Night Lofi Study',
  moodSummary: 'Warm instrumental beats for deep focus.',
  coverCollageUrls: ['https://e-cdns-images.dzcdn.net/images/cover/101/250x250.jpg'],
  totalDurationSec: 210,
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
    targetTrackCount: 1,
    allowExplicit: false,
    popularityBalance: 'balanced',
    moodTags: ['lofi', 'focus'],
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
    latencyMs: 1120,
  },
  tracks: [
    {
      isrc: 'USRC17607839',
      deezerTrackId: '101',
      title: 'Midnight Desk',
      artist: 'Loft Tape',
      album: 'Quiet Hours',
      durationSec: 210,
      explicit: false,
      popularityRank: 410000,
      coverUrl: 'https://e-cdns-images.dzcdn.net/images/cover/101/250x250.jpg',
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/101.mp3',
      previewSource: 'deezer',
      externalUrl: 'https://www.deezer.com/track/101',
      reason: 'Relaxed instrumental beat for studying.',
    },
  ],
};

const PARTIAL_PLAYLIST_EXAMPLE: GeneratePlaylistResponseDto = {
  title: 'Rare Ambient Finds',
  moodSummary: 'Atmospheric ambient cuts with partial catalog coverage after one retry.',
  coverCollageUrls: [],
  totalDurationSec: 195,
  trackCount: 1,
  fulfillment: {
    status: 'partial',
    reason: 'insufficient_tracks',
    missingTracks: 2,
    missingDurationSec: 0,
    durationDeltaSec: null,
    durationWithinTolerance: null,
  },
  constraintsApplied: {
    targetTrackCount: 3,
    allowExplicit: false,
    popularityBalance: 'discovery',
    moodTags: ['ambient', 'minimal'],
  },
  attribution: {
    providers: ['deezer'],
    deezer: DEEZER_ATTRIBUTION,
  },
  metrics: {
    llmCalls: 2,
    retryCount: 1,
    retryOutcome: 'succeeded',
    resolvedCount: 1,
    fallbackUsedCount: 0,
    latencyMs: 2450,
  },
  tracks: [
    {
      isrc: null,
      deezerTrackId: '202',
      title: 'Rain On Glass',
      artist: 'Paper Clouds',
      album: 'Soft Focus',
      durationSec: 195,
      explicit: false,
      popularityRank: 120000,
      coverUrl: null,
      previewUrl: null,
      previewSource: 'none',
      externalUrl: 'https://www.deezer.com/track/202',
    },
  ],
};

@ApiTags('playlists')
@Controller('playlists')
export class PlaylistsController {
  constructor(@Inject(PlaylistsService) private readonly playlistsService: PlaylistsService) {}

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate a verified playlist from a mood or context prompt' })
  @ApiHeader({
    name: 'X-Request-Id',
    required: false,
    description:
      'Optional client-supplied correlation ID (1–128 chars matching [\\w.:-]+). Echoed in responses; a UUID is generated when omitted or invalid.',
    schema: { type: 'string', example: 'trace-abc-123' },
  })
  @ApiOkResponse({
    type: GeneratePlaylistResponseDto,
    description: 'Verified playlist',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      completePlaylist: {
        summary: 'Complete playlist meeting all constraints',
        value: COMPLETE_PLAYLIST_EXAMPLE,
      },
      partialPlaylist: {
        summary: 'Partial playlist after retry including a track without preview',
        value: PARTIAL_PLAYLIST_EXAMPLE,
      },
    },
  })
  @ApiBadRequestResponse({
    type: ErrorEnvelopeDto,
    description: 'Request validation failed',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      validationError: {
        summary: 'Invalid or out-of-range prompt',
        value: {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Validation failed',
            requestId: EXAMPLE_REQUEST_ID,
            details: ['prompt must be longer than or equal to 3 characters'],
          },
        },
      },
    },
  })
  @ApiUnprocessableEntityResponse({
    type: ErrorEnvelopeDto,
    description: 'No valid tracks found',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      insufficientTracks: {
        summary: 'No valid tracks resolved after retry',
        value: {
          error: {
            code: 'INSUFFICIENT_TRACKS',
            message: 'No valid tracks could be assembled',
            requestId: EXAMPLE_REQUEST_ID,
            details: {
              reason: 'no_valid_tracks',
              resolvedCount: 0,
              rejectedCount: 0,
              unresolvedCount: 12,
              retryCount: 1,
            },
          },
        },
      },
    },
  })
  @ApiTooManyRequestsResponse({
    type: ErrorEnvelopeDto,
    description:
      'Rate limit exceeded (RATE_LIMITED per-IP throttling with Retry-After header) or LLM quota exceeded (LLM_QUOTA_EXCEEDED: includes Retry-After when triggered by the shared per-process Gemini budget; omitted when triggered by upstream Gemini quota)',
    headers: {
      ...RESPONSE_REQUEST_ID_HEADER,
      'Retry-After': {
        required: false,
        description:
          'Seconds until the client may retry. Present on per-IP RATE_LIMITED and shared-budget LLM_QUOTA_EXCEEDED responses; omitted on upstream Gemini LLM_QUOTA_EXCEEDED responses.',
        schema: { type: 'string', example: '60' },
      },
    },
    examples: {
      rateLimited: {
        summary: 'Per-IP rate limit exceeded (includes Retry-After header)',
        value: {
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests, please try again later',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
      sharedGeminiBudgetExceeded: {
        summary: 'Shared per-process Gemini call budget exceeded (includes Retry-After header)',
        value: {
          error: {
            code: 'LLM_QUOTA_EXCEEDED',
            message: 'Shared Gemini call budget exceeded',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
      llmQuotaExceeded: {
        summary: 'Upstream LLM quota exceeded (no Retry-After header)',
        value: {
          error: {
            code: 'LLM_QUOTA_EXCEEDED',
            message: 'LLM quota exceeded',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
    },
  })
  @ApiInternalServerErrorResponse({
    type: ErrorEnvelopeDto,
    description: 'Unexpected internal server error (INTERNAL_ERROR)',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      internalError: {
        summary: 'Unexpected unhandled failure',
        value: {
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
    },
  })
  @ApiServiceUnavailableResponse({
    type: ErrorEnvelopeDto,
    description:
      'LLM, catalog, process concurrency capacity unavailable, or service shutting down/draining',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      llmUnavailable: {
        summary: 'Upstream LLM provider unavailable',
        value: {
          error: {
            code: 'LLM_UNAVAILABLE',
            message: 'LLM provider unavailable',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
      capacityExceeded: {
        summary: 'Concurrent playlist generation capacity exceeded',
        value: {
          error: {
            code: 'CAPACITY_EXCEEDED',
            message: 'Too many concurrent playlist generations in progress',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
      serviceShuttingDown: {
        summary: 'Service is shutting down or draining in-flight generations',
        value: {
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service is shutting down and not accepting new playlist generations',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
    },
  })
  @ApiGatewayTimeoutResponse({
    type: ErrorEnvelopeDto,
    description: 'Request or upstream timed out',
    headers: RESPONSE_REQUEST_ID_HEADER,
    examples: {
      requestTimeout: {
        summary: 'Overall request deadline exceeded',
        value: {
          error: {
            code: 'REQUEST_TIMEOUT',
            message: 'Request timed out',
            requestId: EXAMPLE_REQUEST_ID,
          },
        },
      },
    },
  })
  async generate(
    @Body() dto: GeneratePlaylistRequestDto,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<GeneratePlaylistResponseDto> {
    if (!res) return this.playlistsService.generate(dto);

    const disconnect = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) disconnect.abort();
    };
    if (res.destroyed) onClose();
    else res.on('close', onClose);

    try {
      const playlist = await this.playlistsService.generate(dto, { signal: disconnect.signal });
      if (disconnect.signal.aborted) throw new DOMException('Client disconnected', 'AbortError');
      return playlist;
    } finally {
      res.off('close', onClose);
    }
  }
}
