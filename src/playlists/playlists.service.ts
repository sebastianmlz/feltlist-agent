import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { GeminiBudgetService, PlaylistGraphRunner, type GeminiBudgetConsumer } from '@/agent';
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
    const controller = new AbortController();
    const { requestTimeoutMs } = this.config;
    const deadlineAtMs = Date.now() + requestTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let onExternalAbort!: () => void;
    const cancellation = new Promise<never>((_, reject) => {
      onExternalAbort = () => {
        reject(clientDisconnected());
        controller.abort();
      };
      signal?.addEventListener('abort', onExternalAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        // Rechazar primero para que el error de cancelación del grafo no gane la carrera.
        reject(
          new DomainException(
            'REQUEST_TIMEOUT',
            'Playlist generation timed out',
            HttpStatus.GATEWAY_TIMEOUT,
          ),
        );
        controller.abort();
      }, requestTimeoutMs);
    });
    try {
      const { finalPlaylist } = await Promise.race([
        this.graphRunner.run(prompt, { signal: controller.signal, deadlineAtMs }),
        cancellation,
      ]);
      if (finalPlaylist === null) {
        throw new DomainException(
          'INTERNAL_ERROR',
          'Playlist generation did not produce a playlist',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      }

      return finalPlaylist;
    } catch (error) {
      if (signal?.aborted && !timedOut) throw clientDisconnected();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
