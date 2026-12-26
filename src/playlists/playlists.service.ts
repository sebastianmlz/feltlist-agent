import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { PlaylistGraphRunner } from '@/agent';
import { DomainException } from '@/common';
import type { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import type { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';

@Injectable()
export class PlaylistsService {
  constructor(@Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner) {}

  async generate(dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto> {
    const { finalPlaylist } = await this.graphRunner.run(dto.prompt);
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
