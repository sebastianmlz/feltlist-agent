import { Global, Module } from '@nestjs/common';
import { PIPELINE_METRICS_TOKEN, PipelineMetricsRegistry } from './pipeline-metrics';
import { AppShutdownService } from './shutdown.service';

@Global()
@Module({
  providers: [
    PipelineMetricsRegistry,
    { provide: PIPELINE_METRICS_TOKEN, useExisting: PipelineMetricsRegistry },
    AppShutdownService,
  ],
  exports: [PipelineMetricsRegistry, PIPELINE_METRICS_TOKEN, AppShutdownService],
})
export class ObservabilityModule {}
