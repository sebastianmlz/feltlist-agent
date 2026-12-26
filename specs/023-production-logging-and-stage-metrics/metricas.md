# Métricas — 023-production-logging-and-stage-metrics

## Tareas

| Tarea | Issue(s) | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | --- | :-: | --- | --- |
| T1 | #115 | `gemini-4-neon` (`medium`) | 0 | Tester (`gemini-helium` → `gemini-4-neon` `medium` por TS2345 en spec) | Fallback directo a `gemini-4-neon (medium)` por límite de uso de Codex |
| T2 | #115 | `gemini-4-neon` (`medium`) | 0 | Tester (`gemini-helium` → `gemini-4-neon` `medium` por 4 errores ESLint `no-base-to-string` y aserción de texto plano heredada en `resolve-catalog.integration.spec.ts:640`) | Fallback directo a `gemini-4-neon (medium)` por límite de uso de Codex |
| T3 | #118 | `codex` `gpt-6.3-astra` (`medium`) | 0 | Tester (`gemini-helium` → `gemini-4-neon` `medium` por TS2300 import duplicado en `itunes.client.spec.ts` y 3 errores ESLint `no-unsafe-assignment` en `catalog.service.spec.ts`) | Implementado en intento 1 sin rechazos de código |
| T4 | #118, #115 | `codex` `gpt-6.3-astra` (`medium`) | 0 | Tester (`gemini-4-neon` `medium` por errores de lint/typecheck en tests: `schemaName`, casts innecesarios, import sin uso y aserciones exactas `NodeOptions`) | Implementado en intento 1 sin rechazos de código |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | | 0 | 0 | |
| Rama | `claude-sonnet-5-5` (`low`) | 4 | 0 | 2 media (exportación futura ya fuera de alcance en spec; helper compartido `geminiFailureReason`) y 2 baja (`path` sin parámetros actuales; 400 en stage error / `recordProviderCall` en retry agotado); descartados en Gate 2 por no ser bloqueantes. |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/common/http-exception.filter.spec.ts` no ejercita el fallback a `getRequestId()` cuando `req.requestId` es `undefined` dentro de `runWithRequestContext` (menor, no bloqueante). | — |
| T2 | ninguna | — |
| T3 | `src/common/index.ts` usa `export *` para re-exportar `pipeline-metrics` y `observability.module` (menor, no bloqueante). | — |
| T4 | En `PlaylistGraphRunner` preferir `options.metrics ?? metrics` y unificar guardas antes de `recordProviderResult` (menor, no bloqueante). | — |
