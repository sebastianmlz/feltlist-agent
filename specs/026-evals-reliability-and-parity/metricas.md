# Métricas — 026-evals-reliability-and-parity

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | Tester a gemini-4-neon (medium) por TS18047 en eval-runner.spec.ts:269 | #108 contabilidad de llamadas Gemini en fallos; aprobado |
| T2 | codex gpt-6.3-astra (medium → high) | 1 | ninguno | #119 paridad de plazo global HTTP ↔ evals; rechazo #1 por falta de `void run.catch(() => undefined)` en `graph-deadline.ts`; aprobado |
| T3 | pendiente | 0 | ninguno | #121 huella por caso y advertencias en eval:compare |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | Opcional según flujo SDD |
| Rama | pendiente | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
