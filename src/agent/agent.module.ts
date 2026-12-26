import { Module } from '@nestjs/common';
import { CatalogModule } from '@/catalog';
import { GeminiBudgetService } from './gemini-budget.service';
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
    GeminiBudgetService,
    PlaylistGraphRunner,
  ],
  exports: [LLM_PROVIDER_TOKEN, GeminiBudgetService, PlaylistGraphRunner],
})
export class AgentModule {}
