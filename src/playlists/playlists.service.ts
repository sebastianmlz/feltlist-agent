import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  GeminiBudgetService,
  PlaylistGraphRunner,
  runPlaylistGraphWithDeadline,
  type GeminiBudgetConsumer,
} from '@/agent';
import { DomainException } from '@/common';
import { AppConfigService } from '@/config';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import type { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';
import { GenerationLimiterService } from './generation-limiter.service';

export interface GeneratePlaylistOptions {
  signal?: AbortSignal;
}

function clientDisconnected(): DOMException {
  return new DOMException('Client disconnected', 'AbortError');
}

@Injectable()
export class PlaylistsService {
  constructor(
    @Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner,
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(GenerationLimiterService)
    private readonly generationLimiter: GenerationLimiterService,
    @Optional()
    @Inject(GeminiBudgetService)
    private readonly geminiBudget?: GeminiBudgetConsumer,
  ) {}

  async generate(
    dto: GeneratePlaylistRequestDto,
    options?: GeneratePlaylistOptions,
  ): Promise<GeneratePlaylistResponseDto> {
    const signal = options?.signal;
    if (signal?.aborted) throw clientDisconnected();

    const release = this.generationLimiter.tryAcquire();
    if (!release) {
      throw new DomainException(
        'CAPACITY_EXCEEDED',
        'Too many concurrent playlist generations in progress',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    try {
      const budgetCheck = this.geminiBudget?.checkAvailability();
      if (budgetCheck && !budgetCheck.available) {
        throw new DomainException(
          'LLM_QUOTA_EXCEEDED',
          'Shared Gemini call budget exceeded',
          HttpStatus.TOO_MANY_REQUESTS,
          undefined,
          budgetCheck.retryAfterSec,
        );
      }

      return await this.runWithTimeoutAndCancellation(dto.prompt, signal);
    } finally {
      release();
    }
  }

  private async runWithTimeoutAndCancellation(
    prompt: string,
    signal?: AbortSignal,
  ): Promise<GeneratePlaylistResponseDto> {
    const { finalPlaylist } = await runPlaylistGraphWithDeadline(this.graphRunner, prompt, {
      timeoutMs: this.config.requestTimeoutMs,
      signal,
    });
    if (finalPlaylist === null) {
      throw new DomainException(
        'INTERNAL_ERROR',
        'Playlist generation did not produce a playlist',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    return finalPlaylist;
  }
}
