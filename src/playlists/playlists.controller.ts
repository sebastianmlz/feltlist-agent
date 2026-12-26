import { Body, Controller, HttpCode, HttpStatus, Inject, Post } from '@nestjs/common';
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
  generate(@Body() dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto> {
    return this.playlistsService.generate(dto);
  }
}
