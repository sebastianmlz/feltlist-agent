import { Body, Controller, HttpCode, HttpStatus, Inject, Post, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiGatewayTimeoutResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ErrorEnvelopeDto } from '@/common';
import { GeneratePlaylistRequestDto } from './dto/generate-playlist-request.dto';
import { GeneratePlaylistResponseDto } from './dto/generate-playlist-response.dto';
import { PlaylistsService } from './playlists.service';

@ApiTags('playlists')
@Controller('playlists')
export class PlaylistsController {
  constructor(@Inject(PlaylistsService) private readonly playlistsService: PlaylistsService) {}

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate a verified playlist from a mood or context prompt' })
  @ApiOkResponse({ type: GeneratePlaylistResponseDto, description: 'Verified playlist' })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, description: 'Request validation failed' })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, description: 'No valid tracks found' })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto, description: 'LLM quota exceeded' })
  @ApiServiceUnavailableResponse({
    type: ErrorEnvelopeDto,
    description: 'LLM or catalog unavailable',
  })
  @ApiGatewayTimeoutResponse({
    type: ErrorEnvelopeDto,
    description: 'Request or upstream timed out',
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
