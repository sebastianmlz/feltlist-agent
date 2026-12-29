import { Injectable } from '@nestjs/common';

export const PIPELINE_METRICS_TOKEN = Symbol('PIPELINE_METRICS_TOKEN');

export const PIPELINE_STAGES = [
  'plan_and_propose',
  'resolve_catalog',
  'validate_and_fit',
  'fill_gaps',
  'assemble_response',
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const METRIC_PROVIDERS = ['gemini', 'deezer', 'itunes'] as const;
export type MetricProvider = (typeof METRIC_PROVIDERS)[number];

export const STAGE_OUTCOMES = ['success', 'degraded', 'error', 'skipped'] as const;
export type StageOutcome = (typeof STAGE_OUTCOMES)[number];

export const PROVIDER_OUTCOMES = ['success', 'degraded', 'error'] as const;
export type ProviderOutcome = (typeof PROVIDER_OUTCOMES)[number];

export const DEGRADATION_REASONS = [
  'quota',
  'rate_limited',
  'timeout',
  'no_match',
  'unknown_duration',
  'not_found',
  'invalid_proposal',
  'invalid_output',
  'unavailable',
  'http_error',
  'network_error',
  'cooldown_active',
  'budget_exhausted',
  'explicit_filtered',
] as const;
export type DegradationReason = (typeof DEGRADATION_REASONS)[number];

export interface RecordStageMetricInput {
  stage: PipelineStage;
  outcome: StageOutcome;
  durationMs: number;
}

export interface RecordProviderCallMetricInput {
  stage: PipelineStage;
  provider: MetricProvider;
  outcome: ProviderOutcome;
  durationMs: number;
  reason?: DegradationReason;
}

export interface RecordDegradationMetricInput {
  stage: PipelineStage;
  provider: MetricProvider;
  reason: DegradationReason;
  count?: number;
}

export interface StageMetricSeries {
  stage: PipelineStage;
  outcome: StageOutcome;
  count: number;
  totalDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
}

export interface ProviderMetricSeries {
  stage: PipelineStage;
  provider: MetricProvider;
  outcome: ProviderOutcome;
  reason: DegradationReason | null;
  count: number;
  totalDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
}

export interface DegradationMetricSeries {
  stage: PipelineStage;
  provider: MetricProvider;
  reason: DegradationReason;
  count: number;
}

export interface PipelineMetricsSnapshot {
  stages: StageMetricSeries[];
  providers: ProviderMetricSeries[];
  degradations: DegradationMetricSeries[];
}

export interface PipelineMetricsRecorder {
  recordStage(input: RecordStageMetricInput): void;
  recordProviderCall(input: RecordProviderCallMetricInput): void;
  recordDegradation(input: RecordDegradationMetricInput): void;
  snapshot(): PipelineMetricsSnapshot;
  reset(): void;
}

const stages = new Set(PIPELINE_STAGES);
const providers = new Set(METRIC_PROVIDERS);
const stageOutcomes = new Set(STAGE_OUTCOMES);
const providerOutcomes = new Set(PROVIDER_OUTCOMES);
const reasons = new Set(DEGRADATION_REASONS);

function durations(
  previous: StageMetricSeries | ProviderMetricSeries | undefined,
  durationMs: number,
) {
  const ms = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;
  return {
    count: (previous?.count ?? 0) + 1,
    totalDurationMs: (previous?.totalDurationMs ?? 0) + ms,
    minDurationMs: Math.min(previous?.minDurationMs ?? ms, ms),
    maxDurationMs: Math.max(previous?.maxDurationMs ?? ms, ms),
  };
}

@Injectable()
export class PipelineMetricsRegistry implements PipelineMetricsRecorder {
  private readonly stageSeries = new Map<string, StageMetricSeries>();
  private readonly providerSeries = new Map<string, ProviderMetricSeries>();
  private readonly degradationSeries = new Map<string, DegradationMetricSeries>();

  recordStage({ stage, outcome, durationMs }: RecordStageMetricInput): void {
    if (!stages.has(stage) || !stageOutcomes.has(outcome)) return;
    const key = `${stage}:${outcome}`;
    this.stageSeries.set(key, {
      stage,
      outcome,
      ...durations(this.stageSeries.get(key), durationMs),
    });
  }

  recordProviderCall({
    stage,
    provider,
    outcome,
    reason,
    durationMs,
  }: RecordProviderCallMetricInput): void {
    if (
      !stages.has(stage) ||
      !providers.has(provider) ||
      !providerOutcomes.has(outcome) ||
      (reason !== undefined && !reasons.has(reason))
    )
      return;
    const key = `${stage}:${provider}:${outcome}:${reason ?? ''}`;
    this.providerSeries.set(key, {
      stage,
      provider,
      outcome,
      reason: reason ?? null,
      ...durations(this.providerSeries.get(key), durationMs),
    });
  }

  recordDegradation({ stage, provider, reason, count = 1 }: RecordDegradationMetricInput): void {
    if (
      !stages.has(stage) ||
      !providers.has(provider) ||
      !reasons.has(reason) ||
      !Number.isSafeInteger(count) ||
      count <= 0
    )
      return;
    const key = `${stage}:${provider}:${reason}`;
    const previous = this.degradationSeries.get(key);
    this.degradationSeries.set(key, {
      stage,
      provider,
      reason,
      count: (previous?.count ?? 0) + count,
    });
  }

  snapshot(): PipelineMetricsSnapshot {
    return {
      stages: Array.from(this.stageSeries.values(), (series) => ({ ...series })),
      providers: Array.from(this.providerSeries.values(), (series) => ({ ...series })),
      degradations: Array.from(this.degradationSeries.values(), (series) => ({ ...series })),
    };
  }

  reset(): void {
    this.stageSeries.clear();
    this.providerSeries.clear();
    this.degradationSeries.clear();
  }
}

// Los intentos con motivo también aportan al contador de degradaciones.
export function recordProviderResult(
  metrics: PipelineMetricsRecorder | undefined,
  input: RecordProviderCallMetricInput,
): void {
  if (!metrics) return;
  metrics.recordProviderCall(input);
  const { stage, provider, reason } = input;
  if (reason) metrics.recordDegradation({ stage, provider, reason });
}
