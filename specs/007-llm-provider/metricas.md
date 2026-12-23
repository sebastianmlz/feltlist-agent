# Métricas — 007-llm-provider

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 |
| T2 | pendiente | 0 | ninguno | |
| T3 | pendiente | 0 | ninguno | |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | pendiente | 0 | 0 | |
| Rama | pendiente | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/agent/llm.errors.ts`: `retryAfter` busca solo `retry-after` y `Retry-After` en objetos planos y `positiveSeconds` no recorta espacios -> propuesta: buscar cabeceras sin distinguir mayúsculas y aplicar `trim` en `positiveSeconds`. | pendiente |
| T1 | `src/agent/llm.errors.spec.ts`: `mapLlmError` no ejercita `retryDelay` en `errorDetails` ni instancias `Headers` nativas -> propuesta: agregar un caso unitario para ambos formatos de `retryAfterSec`. | pendiente |
