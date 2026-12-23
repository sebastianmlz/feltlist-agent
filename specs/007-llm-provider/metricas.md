# Métricas — 007-llm-provider

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 |
| T2 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 (tester escalado a gemini-4-neon medium para corregir 3 errores en test) |
| T3 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 (tester escalado a gemini-4-neon medium para corregir tipado en fake de DI) |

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
| T2 | `src/agent/llm.provider.spec.ts`: solo verifica `typeof defaultGeminiChatModelFactory` -> propuesta: invocar `defaultGeminiChatModelFactory(...).withStructuredOutput(...)` offline para validar el wrapper sin red. | pendiente |
| T3 | `src/agent/llm.provider.di.spec.ts`: valida tipos re-exportados con una funcion dummy typeCheck -> propuesta: usar expectTypeOf de Vitest como en src/agent/schemas.spec.ts. | pendiente |
