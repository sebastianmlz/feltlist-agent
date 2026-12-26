import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { PlaylistGraphRunner } from '@/agent';
import { DomainException } from '@/common';
import { AppConfigService } from '@/config';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import type { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';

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
  ) {}

  async generate(
    dto: GeneratePlaylistRequestDto,
    options?: GeneratePlaylistOptions,
  ): Promise<GeneratePlaylistResponseDto> {
    const signal = options?.signal;
    if (signal?.aborted) throw clientDisconnected();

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
        this.graphRunner.run(dto.prompt, { signal: controller.signal, deadlineAtMs }),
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
