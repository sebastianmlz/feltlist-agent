import { Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { ObservabilityModule } from './observability.module';
import {
  DEGRADATION_REASONS,
  METRIC_PROVIDERS,
  PIPELINE_METRICS_TOKEN,
  PIPELINE_STAGES,
  PROVIDER_OUTCOMES,
  PipelineMetricsRegistry,
  STAGE_OUTCOMES,
  type DegradationReason,
  type MetricProvider,
  type PipelineStage,
  type ProviderOutcome,
  type RecordDegradationMetricInput,
  type RecordProviderCallMetricInput,
  type RecordStageMetricInput,
  type StageOutcome,
} from './pipeline-metrics';

describe('PipelineMetricsRegistry', () => {
  it('CA-3: exports closed enums and DI token matching the design contract', () => {
    expect(typeof PIPELINE_METRICS_TOKEN).toBe('symbol');
    expect(PIPELINE_STAGES).toEqual([
      'plan_and_propose',
      'resolve_catalog',
      'validate_and_fit',
      'fill_gaps',
      'assemble_response',
    ]);
    expect(METRIC_PROVIDERS).toEqual(['gemini', 'deezer', 'itunes']);
    expect(STAGE_OUTCOMES).toEqual(['success', 'degraded', 'error', 'skipped']);
    expect(PROVIDER_OUTCOMES).toEqual(['success', 'degraded', 'error']);
    expect(DEGRADATION_REASONS).toEqual([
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
    ]);
  });

  it('CA-3: aggregates stage durations per (stage, outcome) and normalizes durationMs', () => {
    const registry = new PipelineMetricsRegistry();

    registry.recordStage({ stage: 'plan_and_propose', outcome: 'success', durationMs: 120.4 });
    registry.recordStage({ stage: 'plan_and_propose', outcome: 'success', durationMs: 80.6 });
    registry.recordStage({ stage: 'plan_and_propose', outcome: 'success', durationMs: -15 });
    registry.recordStage({ stage: 'plan_and_propose', outcome: 'error', durationMs: Number.NaN });
    registry.recordStage({
      stage: 'fill_gaps',
      outcome: 'skipped',
      durationMs: Number.POSITIVE_INFINITY,
    });

    const snapshot = registry.snapshot();
    expect(snapshot.stages).toHaveLength(3);
    expect(snapshot.stages).toEqual(
      expect.arrayContaining([
        {
          stage: 'plan_and_propose',
          outcome: 'success',
          count: 3,
          totalDurationMs: 201,
          minDurationMs: 0,
          maxDurationMs: 120,
        },
        {
          stage: 'plan_and_propose',
          outcome: 'error',
          count: 1,
          totalDurationMs: 0,
          minDurationMs: 0,
          maxDurationMs: 0,
        },
        {
          stage: 'fill_gaps',
          outcome: 'skipped',
          count: 1,
          totalDurationMs: 0,
          minDurationMs: 0,
          maxDurationMs: 0,
        },
      ]),
    );
    expect(snapshot.providers).toEqual([]);
    expect(snapshot.degradations).toEqual([]);
  });

  it('CA-3: aggregates provider call metrics per (stage, provider, outcome, reason)', () => {
    const registry = new PipelineMetricsRegistry();

    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'success',
      durationMs: 45,
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'success',
      durationMs: 105.2,
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'itunes',
      outcome: 'error',
      durationMs: 300,
      reason: 'timeout',
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'itunes',
      outcome: 'error',
      durationMs: 250,
      reason: 'timeout',
    });

    const snapshot = registry.snapshot();
    expect(snapshot.providers).toHaveLength(2);
    expect(snapshot.providers).toEqual(
      expect.arrayContaining([
        {
          stage: 'resolve_catalog',
          provider: 'deezer',
          outcome: 'success',
          reason: null,
          count: 2,
          totalDurationMs: 150,
          minDurationMs: 45,
          maxDurationMs: 105,
        },
        {
          stage: 'resolve_catalog',
          provider: 'itunes',
          outcome: 'error',
          reason: 'timeout',
          count: 2,
          totalDurationMs: 550,
          minDurationMs: 250,
          maxDurationMs: 300,
        },
      ]),
    );
  });

  it('CA-3: aggregates degradation counters defaulting count to 1 and accumulating explicit counts', () => {
    const registry = new PipelineMetricsRegistry();

    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'deezer',
      reason: 'rate_limited',
    });
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'deezer',
      reason: 'rate_limited',
      count: 3,
    });
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'itunes',
      reason: 'explicit_filtered',
    });

    const snapshot = registry.snapshot();
    expect(snapshot.degradations).toHaveLength(2);
    expect(snapshot.degradations).toEqual(
      expect.arrayContaining([
        {
          stage: 'resolve_catalog',
          provider: 'deezer',
          reason: 'rate_limited',
          count: 4,
        },
        {
          stage: 'resolve_catalog',
          provider: 'itunes',
          reason: 'explicit_filtered',
          count: 1,
        },
      ]),
    );
  });

  it('CA-3: ignores out-of-enum dimensions at runtime and drops extra high-cardinality fields', () => {
    const registry = new PipelineMetricsRegistry();

    registry.recordStage({
      stage: 'PROMPT_STAGE_LEAK' as unknown as PipelineStage,
      outcome: 'success',
      durationMs: 10,
    });
    registry.recordStage({
      stage: 'resolve_catalog',
      outcome: 'UNKNOWN_OUTCOME' as unknown as StageOutcome,
      durationMs: 10,
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'spotify' as unknown as MetricProvider,
      outcome: 'success',
      durationMs: 20,
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'skipped' as unknown as ProviderOutcome,
      durationMs: 20,
    });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'degraded',
      durationMs: 20,
      reason: 'TRACK_ID_999' as unknown as DegradationReason,
    });
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'itunes',
      reason: 'ARTIST_MARKER_118' as unknown as DegradationReason,
    });
    registry.recordDegradation({
      stage: 'BAD_STAGE' as unknown as PipelineStage,
      provider: 'itunes',
      reason: 'timeout',
    });
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'UNKNOWN_PROVIDER' as unknown as MetricProvider,
      reason: 'timeout',
    });

    expect(registry.snapshot()).toEqual({
      stages: [],
      providers: [],
      degradations: [],
    });

    registry.recordStage({
      stage: 'resolve_catalog',
      outcome: 'success',
      durationMs: 15,
      prompt: 'PROMPT_MARKER_118',
      requestId: 'REQ_MARKER_118',
    } as RecordStageMetricInput);
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'success',
      durationMs: 25,
      artist: 'ARTIST_MARKER_118',
      title: 'TITLE_MARKER_118',
      isrc: 'ISRC_MARKER_118',
    } as RecordProviderCallMetricInput);
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'itunes',
      reason: 'no_match',
      trackId: 'TRACK_MARKER_118',
    } as RecordDegradationMetricInput);

    const serialized = JSON.stringify(registry.snapshot());
    for (const marker of [
      'PROMPT_MARKER_118',
      'REQ_MARKER_118',
      'ARTIST_MARKER_118',
      'TITLE_MARKER_118',
      'ISRC_MARKER_118',
      'TRACK_MARKER_118',
      'PROMPT_STAGE_LEAK',
    ]) {
      expect(serialized).not.toContain(marker);
    }
    expect(registry.snapshot().stages).toHaveLength(1);
    expect(registry.snapshot().providers).toHaveLength(1);
    expect(registry.snapshot().degradations).toHaveLength(1);
  });

  it('CA-3: returns defensive copies from snapshot() and clears state on reset()', () => {
    const registry = new PipelineMetricsRegistry();
    registry.recordStage({ stage: 'validate_and_fit', outcome: 'success', durationMs: 12 });
    registry.recordProviderCall({
      stage: 'resolve_catalog',
      provider: 'deezer',
      outcome: 'success',
      durationMs: 34,
    });
    registry.recordDegradation({
      stage: 'resolve_catalog',
      provider: 'itunes',
      reason: 'cooldown_active',
    });

    const firstSnapshot = registry.snapshot();
    firstSnapshot.stages[0]!.count = 999;
    firstSnapshot.providers[0]!.totalDurationMs = 999;
    firstSnapshot.degradations[0]!.count = 999;
    firstSnapshot.stages.push({
      stage: 'assemble_response',
      outcome: 'error',
      count: 1,
      totalDurationMs: 1,
      minDurationMs: 1,
      maxDurationMs: 1,
    });

    const secondSnapshot = registry.snapshot();
    expect(secondSnapshot.stages).toEqual([
      {
        stage: 'validate_and_fit',
        outcome: 'success',
        count: 1,
        totalDurationMs: 12,
        minDurationMs: 12,
        maxDurationMs: 12,
      },
    ]);
    expect(secondSnapshot.providers[0]?.totalDurationMs).toBe(34);
    expect(secondSnapshot.degradations[0]?.count).toBe(1);

    registry.reset();
    expect(registry.snapshot()).toEqual({
      stages: [],
      providers: [],
      degradations: [],
    });
  });

  it('CA-3: exposes PipelineMetricsRegistry globally via ObservabilityModule and PIPELINE_METRICS_TOKEN', async () => {
    @Injectable()
    class ConsumerProbe {}

    const moduleRef = await Test.createTestingModule({
      imports: [ObservabilityModule],
      providers: [ConsumerProbe],
    }).compile();

    try {
      const registry = moduleRef.get(PipelineMetricsRegistry);
      const tokenInstance = moduleRef.get<PipelineMetricsRegistry>(PIPELINE_METRICS_TOKEN);

      expect(registry).toBeInstanceOf(PipelineMetricsRegistry);
      expect(tokenInstance).toBe(registry);

      tokenInstance.recordStage({
        stage: 'assemble_response',
        outcome: 'success',
        durationMs: 5,
      });
      expect(registry.snapshot().stages).toEqual([
        {
          stage: 'assemble_response',
          outcome: 'success',
          count: 1,
          totalDurationMs: 5,
          minDurationMs: 5,
          maxDurationMs: 5,
        },
      ]);
    } finally {
      await moduleRef.close();
    }
  });
});
