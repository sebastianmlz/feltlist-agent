# Métricas — 004-catalog-service

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en 1er intento; observaciones: ninguna |
| T2 | codex gpt-6.3-astra (medium) | 0 | Tester gemini-4-neon (medium) por fix sync en test CA-1 | aprobado en 1er intento de código; 2 observaciones |
| T3 | codex gpt-6.3-astra (medium) | 0 | Tester gemini-4-neon (medium) por TS2344 en spy globalFetchSpy | aprobado en 1er intento de código; 1 observación |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | pendiente | 0 | 0 | |
| Rama | pendiente | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | `src/catalog/catalog.service.ts`: `Logger.warn` en `searchDeezer` usa `String(error)` y omite `error.reason` en `DeezerClientError` -> propuesta: incluir `error.reason` junto al mensaje cuando sea `DeezerClientError` | no |
| T2 | `src/catalog/catalog.service.ts`: `previewUrl` y `coverUrl` se comprueban con `trim()` pero se almacenan sin recortar -> propuesta: normalizar con `trim() || null` en `searchDeezer` y `completeTrack` | no |
| T3 | `src/catalog/catalog.module.spec.ts`: `createOfflineFetchModule` acepta la opción `maxRequestsPerWindow` que ningún test usa -> propuesta: eliminar esa opción no utilizada para mantener el helper mínimo | no |
