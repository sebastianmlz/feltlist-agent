import { Module } from '@nestjs/common';
import { AgentModule } from '@/agent';
import { GenerationLimiterService } from './generation-limiter.service';
import { PlaylistsController } from './playlists.controller';
import { PlaylistsService } from './playlists.service';

@Module({
  imports: [AgentModule],
  controllers: [PlaylistsController],
  providers: [GenerationLimiterService, PlaylistsService],
})
export class PlaylistsModule {}
