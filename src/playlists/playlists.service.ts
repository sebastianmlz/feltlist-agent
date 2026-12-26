import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { PlaylistGraphRunner } from '@/agent';
import { DomainException } from '@/common';
import { AppConfigService } from '@/config';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import type { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';

@Injectable()
export class PlaylistsService {
  constructor(
    @Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner,
    @Inject(AppConfigService) private readonly config: AppConfigService,
  ) {}

  async generate(dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto> {
    const controller = new AbortController();
    const { requestTimeoutMs } = this.config;
    const deadlineAtMs = Date.now() + requestTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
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
        timeout,
      ]);
      if (finalPlaylist === null) {
        throw new DomainException(
          'INTERNAL_ERROR',
          'Playlist generation did not produce a playlist',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      }

      return finalPlaylist;
    } finally {
      clearTimeout(timer);
    }
  }
}
