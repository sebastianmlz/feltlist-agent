# Métricas — 020-deadline-budget-and-cancellation

## Tareas

| Tarea | Issue(s) | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | --- | :-: | --- | --- |
| T1 | #98 | Codex `gpt-6.3-astra` (medium) | 0 | Tester `gemini-4-neon` (medium) para lint | Aprobada en primer intento de código; Tester corrigió 3 errores de lint (`expect.any(AbortSignal)`) en `src/catalog/catalog.service.spec.ts`. |
| T2 | #99 | Codex `gpt-6.3-astra` (medium) | 0 | Tester `gemini-4-neon` (medium) para aserción de tipo | Aprobada en primer intento de código; Tester escalado actualizó `expectTypeOf<ResolveCatalogNodeOptions>()` en `src/agent/nodes/resolve-catalog.integration.spec.ts:226`. |
| T3 | #109 | Codex `gpt-6.3-astra` (medium) | 0 | ninguno | Aprobada en primer intento; 12 tests nuevos en rojo escritos por Tester (`gemini-helium` high), 888 unitarios y 44 E2E en verde. |
| T4 | #98, #99, #109 | ninguno (solo tests E2E) | 0 | ninguno | Aprobada en primer intento; Tester (`gemini-4-neon` medium) añadió 4 escenarios E2E offline en `test/resilience.e2e-spec.ts` (48/48 E2E, 888/888 unitarios, lint y typecheck en verde). |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | | 0 | 0 | |
| Rama | | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/catalog/catalog.service.ts` omite búsquedas subsiguientes sin warn cuando `remainingMs` cae bajo `1000` ms en `completeTrack` (propuesta: loguear `Logger.warn` para paridad con el corte en vuelo). | no |
| T1 | `createEnrichmentBudget` no chequea `signal.aborted` previo antes de `addEventListener` (propuesta: resolver `aborted` inmediatamente si `signal.aborted` es `true` como guarda defensiva). | no |
| T2 | `src/agent/nodes/retry-budget.ts` usa aserción no nula `onAbort!` en `finally` (propuesta: inicializar `onAbort` en un helper de presupuesto como `createEnrichmentBudget` en `catalog.service.ts` para evitar el operador non-null). | no |
| T3 | En `src/playlists/playlists.service.ts`, opcional evitar definite assignment en `onExternalAbort` y cubrir carrera de `DomainException` síncrono en abort. | no |
| T4 | En `test/resilience.e2e-spec.ts`, `fillGapsTimeoutMs` podría afirmar `<= 1600` ms y el test de desconexión podría afirmar `deezerFetch` llamado 2 veces. | no |
