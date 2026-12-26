import { Global, Module } from '@nestjs/common';
import { PIPELINE_METRICS_TOKEN, PipelineMetricsRegistry } from './pipeline-metrics';

@Global()
@Module({
  providers: [
    PipelineMetricsRegistry,
    { provide: PIPELINE_METRICS_TOKEN, useExisting: PipelineMetricsRegistry },
  ],
  exports: [PipelineMetricsRegistry, PIPELINE_METRICS_TOKEN],
})
export class ObservabilityModule {}
