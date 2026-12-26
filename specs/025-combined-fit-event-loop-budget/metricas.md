# Métricas — 025-combined-fit-event-loop-budget

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Antigravity gemini-4-neon medium | 0 | ninguno | Línea base `pnpm bench:fit`: `max_combined_varied_hits` p95=2045.08ms, eventLoopDelayMax=2040.42ms, peakRss=251.90MiB; `max_combined_balanced` p95=1637.94ms; `max_duration_only` p95=111.61ms. Evaluador: aprobado sin observaciones. |
| T2 | Antigravity gemini-4-neon medium | 0 | ninguno | Evaluador: aprobado con 1 observación menor. |
| T3 | Codex Astra medium | 0 | ninguno | |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Sonnet 5.5 low | 0 | 0 | |
| Rama | Sonnet 5.5 low | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | En `duration-popularity-fit.oracle.spec.ts`, déficit y overshoot máximos toleran 60 s y podrían exigir igualdad exacta. | no |
