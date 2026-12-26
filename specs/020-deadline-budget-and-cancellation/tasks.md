# Tasks — 020-deadline-budget-and-cancellation

- Issues: #98, #99, #109
- Rama: feat/020-deadline-budget-and-cancellation

## Tareas

- [x] **T1 — (#98) Presupuesto dinámico y reserva de ensamblado en enriquecimiento opcional de iTunes**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/concurrency.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** verifica `CATALOG_ITUNES_RESERVE_MS === 500` en `src/catalog/concurrency.spec.ts`; actualiza en `src/catalog/catalog.service.spec.ts` el caso `deadlineAtMs: fixedNow + 1500` para exigir la reserva de `500` ms (`timeoutMs: 1000` + señal local de enriquecimiento) y añade unitarios para: recálculo del margen antes de cada búsqueda, concurrencia `1` con 2 fallbacks lentos omitiendo el 2.º cuando ya no cabe, corte en vuelo del enriquecimiento conservando pistas de Deezer y aportes previos (`fallbackUsedCount`/`attribution`), y preservación de `AbortError` ante aborto de la señal global externa.
    - **Implementador:** exporta `CATALOG_ITUNES_RESERVE_MS = 500` en `src/catalog/catalog.types.ts` y refactoriza Fase 2 de `CatalogService.resolveBatch` / `completeTrack` para reservar `CATALOG_ITUNES_RESERVE_MS`, recalcular el margen antes de cada consulta a iTunes, acotar cada búsqueda con señal de enriquecimiento aislada (`createRequestTimeout`) e interrumpir solo el enriquecimiento al agotarlo sin enmascarar el aborto de `options.signal`.

- [x] **T2 — (#99) Presupuesto acotado del reintento completo (`fill_gaps` + `resolve_catalog` pase 2) preservando la primera selección**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/agent/nodes/retry-budget.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/playlist.graph.ts`, `src/agent/index.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`, `src/agent/nodes/resolve-catalog.node.spec.ts`, `src/agent/playlist.graph.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza las aserciones exactas `expectTypeOf<FillGapsNodeOptions>()` y `expectTypeOf<ResolveCatalogNodeOptions>()`; añade unitarios en `fill-gaps.node.spec.ts` (2100 ms restantes → `timeoutMs` acotado a `1100` ms y degradación con aborto local si Gemini cuelga; sin recorte si `validatedTracks` está vacío), en `resolve-catalog.node.spec.ts` (pase 2 con `validatedTracks.length > 0` acotado a `deadlineAtMs - retryReserveMs`, omisión si presupuesto `<= 0` y aborto local con degradación si catálogo cuelga; pase 1 sin recorte), y en `playlist.graph.spec.ts` (simulación separada de Gemini lento y catálogo lento en pase 2 verificando respuesta parcial de la primera selección, cancelación del trabajo pendiente y máximo 2 llamadas LLM).
    - **Implementador:** crea `src/agent/nodes/retry-budget.ts` (`RETRY_DEADLINE_RESERVE_MS = 1_000`, `resolveFiniteDeadline`, `computeRetryDeadline`, `runWithRetryBudget`, re-exportado en `src/agent/index.ts`), aplica el presupuesto acotado de reintento en `fill-gaps.node.ts` y `resolve-catalog.node.ts` cuando hay pistas válidas de pase 1, y reenvía `options.now` a `createResolveCatalogNode` en `src/agent/playlist.graph.ts`.

- [x] **T3 — (#109) Cancelación al desconectarse el cliente HTTP sin escrituras tardías ni fugas de listeners**
  - `cubre:` CA-5, CA-6
  - `archivos:` `src/playlists/playlists.service.ts`, `src/playlists/playlists.controller.ts`, `src/common/http-exception.filter.ts`, `src/playlists/playlists.service.spec.ts`, `src/playlists/playlists.controller.spec.ts`, `src/common/http-exception.filter.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** añade unitarios en `playlists.service.spec.ts` (`options.signal` ya abortada, abortada en vuelo cancelando runner y rechazando con `AbortError` en lugar de `504`, limpieza de listener y timer en éxito/error/timeout), en `playlists.controller.spec.ts` (cierre prematuro `!writableEnded` abortando señal y limpiando listener, cierre normal `writableEnded: true` sin abortar, respuesta ya destruida y carrera al resolver; preservando metadata Swagger), y en `http-exception.filter.spec.ts` (retorno sin escrituras ni `Logger.error` cuando `res.destroyed || res.writableEnded || res.headersSent`).
    - **Implementador:** añade `GeneratePlaylistOptions` y soporte de `options?.signal` en `PlaylistsService.generate`, conecta detección de cierre prematuro de `res` (`@Res({ passthrough: true }) res?: Response`) con limpieza en `finally` en `PlaylistsController.generate`, y añade guarda temprana en `HttpExceptionFilter.catch` para evitar escrituras tardías sobre respuestas cerradas/destruidas.

- [x] **T4 — (#98, #99, #109) Escenarios E2E offline de presupuestos de tiempo y desconexión de cliente HTTP**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5, CA-6
  - `archivos:` `test/resilience.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** agrega a `test/resilience.e2e-spec.ts` escenarios 100% offline con dobles locales para: (1) `#98` concurrencia `1` con 2 fallbacks lentos de iTunes respondiendo `200`, conservando pistas resueltas y omitiendo la 2.ª llamada a iTunes (manteniendo `504` para vencimiento global real); (2) `#99` Gemini lento en `fill_gaps` y catálogo lento en pase 2 por separado respondiendo `200` con la primera selección, señal de pase 2 abortada y `llmCalls === 2`; (3) `#109` cliente `node:http` local cerrando la conexión mientras Deezer espera con `CATALOG_CONCURRENCY: '1'`, verificando señal abortada, liberación de permiso del semáforo con una 2.ª petición `200 OK`, ausencia de reintentos y ausencia de escrituras tardías o errores `500`.
    - **Implementador:** verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` (incluyendo paridad intacta de `openapi/openapi.json` en `test/app.e2e-spec.ts`) y corrige cualquier detalle de integración entre capas si algún escenario E2E falla.

- [x] **T5 — (Cierre Gate 2) Endurecimiento defensivo tras auditoría de rama (`catalog.service.ts` y `retry-budget.ts`)**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-6
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/agent/nodes/retry-budget.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade pruebas unitarias para: (1) en `src/catalog/catalog.service.spec.ts`, verificar que al omitirse búsquedas subsiguientes de iTunes por margen `< CATALOG_MIN_ITUNES_BUDGET_MS` se emite `Logger.warn`, y que la invariante `allowExplicit`/`track.explicit` se preserva en el enriquecimiento; (2) en `src/agent/nodes/fill-gaps.node.spec.ts` (o spec dedicado si corresponde, manteniendo solo archivos de la tarea), verificar que tras un timeout local en `runWithRetryBudget` un rechazo tardío de un proveedor que ignora `signal` queda neutralizado sin `unhandledRejection`.
    - **Implementador:** (1) en `src/catalog/catalog.service.ts`, restaura el guard defensivo de `allowExplicit`/`track.explicit` en `completeTrack`, añade guarda defensiva `if (signal.aborted)` antes de `addEventListener` en `createEnrichmentBudget`, y emite `Logger.warn` cuando `completeTrack` omite una búsqueda subsiguiente por margen `< CATALOG_MIN_ITUNES_BUDGET_MS`; (2) en `src/agent/nodes/retry-budget.ts`, añade `void work.catch(() => undefined)` (o `work.catch(() => {})`) antes de la carrera para neutralizar rechazos tardíos si el proveedor ignora `signal`, y elimina la aserción non-null (`onAbort!`) inicializando el listener limpiamente.
