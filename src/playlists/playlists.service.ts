import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  GeminiBudgetService,
  PlaylistGraphRunner,
  runPlaylistGraphWithDeadline,
  type GeminiBudgetConsumer,
} from '@/agent';
import { AppShutdownService, DomainException } from '@/common';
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

function serviceShuttingDownError(): DomainException {
  return new DomainException(
    'SERVICE_UNAVAILABLE',
    'Service is shutting down and not accepting new playlist generations',
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}

function isShutdownCancellationError(error: unknown): boolean {
  if ((error instanceof DOMException || error instanceof Error) && error.name === 'AbortError') {
    return true;
  }
  return error instanceof DomainException && error.code === 'REQUEST_TIMEOUT';
}

function linkAbortSignals(
  clientSignal?: AbortSignal,
  shutdownSignal?: AbortSignal,
): { signal?: AbortSignal; cleanup: () => void } {
  if (!clientSignal && !shutdownSignal) {
    return { signal: undefined, cleanup: () => undefined };
  }
  if (!shutdownSignal) {
    return { signal: clientSignal, cleanup: () => undefined };
  }
  if (!clientSignal) {
    return { signal: shutdownSignal, cleanup: () => undefined };
  }

  const controller = new AbortController();
  const onClientAbort = () => controller.abort(clientSignal.reason);
  const onShutdownAbort = () => controller.abort(shutdownSignal.reason);

  if (clientSignal.aborted) {
    onClientAbort();
  } else if (shutdownSignal.aborted) {
    onShutdownAbort();
  } else {
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
    shutdownSignal.addEventListener('abort', onShutdownAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clientSignal.removeEventListener('abort', onClientAbort);
      shutdownSignal.removeEventListener('abort', onShutdownAbort);
    },
  };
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
    @Optional()
    @Inject(AppShutdownService)
    private readonly shutdown?: AppShutdownService,
  ) {}

  async generate(
    dto: GeneratePlaylistRequestDto,
    options?: GeneratePlaylistOptions,
  ): Promise<GeneratePlaylistResponseDto> {
    if (this.shutdown?.isShuttingDown) {
      throw serviceShuttingDownError();
    }

    const signal = options?.signal;
    if (signal?.aborted) throw clientDisconnected();

    const release = this.generationLimiter.tryAcquire();
    if (!release) {
      if (this.shutdown?.isShuttingDown) {
        throw serviceShuttingDownError();
      }
      throw new DomainException(
        'CAPACITY_EXCEEDED',
        'Too many concurrent playlist generations in progress',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const linked = linkAbortSignals(signal, this.shutdown?.abortSignal);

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

      return await this.runWithTimeoutAndCancellation(dto.prompt, linked.signal);
    } catch (error) {
      if (
        this.shutdown?.abortSignal.aborted &&
        !signal?.aborted &&
        isShutdownCancellationError(error)
      ) {
        throw new DomainException(
          'SERVICE_UNAVAILABLE',
          'Playlist generation cancelled due to application shutdown',
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      throw error;
    } finally {
      linked.cleanup();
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
