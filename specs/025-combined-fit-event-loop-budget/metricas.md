# Métricas — 025-combined-fit-event-loop-budget

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Antigravity gemini-4-neon medium | 0 | ninguno | Línea base `pnpm bench:fit`: `max_combined_varied_hits` p95=2045.08ms, eventLoopDelayMax=2040.42ms, peakRss=251.90MiB; `max_combined_balanced` p95=1637.94ms; `max_duration_only` p95=111.61ms. Evaluador: aprobado sin observaciones. |
| T2 | Antigravity gemini-4-neon medium | 0 | ninguno | Evaluador: aprobado con 1 observación menor. |
| T3 | N/A (solo E2E + verificación) | 0 | ninguno | Evaluador: aprobado (`gemini-4-neon` medium). `pnpm bench:fit` post-optimización PASS (presupuesto 50 ms). |

## Benchmark `pnpm bench:fit` (antes vs después)

| Escenario | Antes (`T1` línea base) | Después (`T3` post-optimización) |
| --- | --- | --- |
| `typical_duration_only` | — | p95=5.42ms, eventLoopDelayMax=11.27ms, peakHeap=10.13MiB, peakRss=61.12MiB (PASS) |
| `typical_combined` | — | p95=5.25ms, eventLoopDelayMax=11.39ms, peakHeap=12.01MiB, peakRss=69.38MiB (PASS) |
| `max_duration_only` | p95=111.61ms | p95=40.74ms, eventLoopDelayMax=35.88ms, peakHeap=12.45MiB, peakRss=69.67MiB (PASS) |
| `max_combined_balanced` | p95=1637.94ms | p95=12.38ms, eventLoopDelayMax=7.61ms, peakHeap=11.00MiB, peakRss=67.92MiB (PASS) |
| `max_combined_varied_hits` | p95=2045.08ms, eventLoopDelayMax=2040.42ms, peakRss=251.90MiB | p95=11.38ms, eventLoopDelayMax=6.49ms, peakHeap=9.87MiB, peakRss=72.30MiB (PASS) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida (ahorro de cuota) | 0 | 0 | Auditoría única al final de la rama |
| Rama | claude-sonnet-5-5 (low) | 3 | 0 | 2 medias, 1 baja, 0 bloqueantes; Aud #2 ya documentado en tabla de benchmark y Aud #3 ya cubierto por `fulfillment.duration_outside_tolerance` (PR #128). |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | En `duration-popularity-fit.oracle.spec.ts`, déficit y overshoot máximos toleran 60 s y podrían exigir igualdad exacta. | no |
