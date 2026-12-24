import { Module } from '@nestjs/common';
import { CatalogModule } from '@/catalog';
import { GeminiLlmProvider } from './llm.provider';
import { LLM_PROVIDER_TOKEN } from './llm.types';
import { PlaylistGraphRunner } from './playlist.graph';

@Module({
  imports: [CatalogModule],
  providers: [
    {
      provide: LLM_PROVIDER_TOKEN,
      useClass: GeminiLlmProvider,
    },
    PlaylistGraphRunner,
  ],
  exports: [LLM_PROVIDER_TOKEN, PlaylistGraphRunner],
})
export class AgentModule {}
