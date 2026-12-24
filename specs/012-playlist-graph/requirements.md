# Requirements — 012-playlist-graph

## Objetivo

Compilar el `StateGraph` de playlists en `src/agent/playlist.graph.ts` con el camino lineal de los tres nodos ya implementados (`plan_and_propose` → `resolve_catalog` → `validate_and_fit`), exponer un runner inyectable (`PlaylistGraphRunner`) y registrar `AgentModule` en `AppModule` para dejar la columna vertebral agéntica integrada en NestJS antes de sumar el reintento condicional (`#14`) y el ensamblado final (`#22`).

## Alcance

- **Incluye:**
  - Compilación pura del grafo lineal en `src/agent/playlist.graph.ts` (`compilePlaylistGraph(deps, options?)`) sobre `PlaylistGraphState`, cableando `START → plan_and_propose → resolve_catalog → validate_and_fit → END` con las factories reales (`createPlanAndProposeNode`, `createResolveCatalogNode`, `createValidateAndFitNode`).
  - Runner inyectable `@Injectable() PlaylistGraphRunner` en `src/agent/playlist.graph.ts` que recibe `LLM_PROVIDER_TOKEN`, `CatalogService` (tipado contra `CatalogResolver`) y el token opcional `PLAYLIST_GRAPH_OPTIONS_TOKEN`, compila el grafo una sola vez en el constructor y expone `run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>`.
  - Inicialización de `metrics.startedAtMs` desde el runner (`now()`) al iniciar cada ejecución y reenvío opcional de `options.signal` (`AbortSignal`) a la configuración de ejecución de LangGraph.
  - Propagación transparente de errores: cualquier `DomainException` (u otro `Error`) lanzado por un nodo o por LangGraph llega intacto al caller, sin envoltorios ni transformaciones.
  - Módulo dedicado `src/agent/agent.module.ts` (`AgentModule`) que importa `CatalogModule`, provee `{ provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider }` y `PlaylistGraphRunner`, y exporta ambos.
  - Registro de `AgentModule` en `AppModule` (`src/app.module.ts`) y re-exportación de `./playlist.graph` y `./agent.module` desde `src/agent/index.ts`.
  - Pruebas unitarias del grafo compilado y del runner (`src/agent/playlist.graph.spec.ts`) e integración DI offline de `AgentModule` y `AppModule` (`src/agent/agent.module.spec.ts`).
- **No incluye (para después):**
  - Arista condicional y nodo `fill_gaps` con reintento acotado a `MAX_LLM_RETRIES` (`#14`).
  - Nodo final `assemble_response`, `coverCollageUrls` y error `INSUFFICIENT_TRACKS` (`#22`).
  - Endpoint HTTP `POST /playlists/generate`, DTOs y `openapi/openapi.json` (`#15`).
  - Presupuesto de timeout end-to-end, traducción de `AbortError` en el runner y límite global de Deezer (`#71`).
  - Checkpointing persistente, streaming de eventos o trazado LangSmith (`#70`).

## Criterios de aceptación

- **CA-1 (Ejecución completa del camino lineal con fakes):** Dado un `LlmProvider` fake y un `CatalogService` / `CatalogResolver` fake conectados a `compilePlaylistGraph` o `PlaylistGraphRunner`, cuando se ejecuta un prompt realista, entonces el grafo recorre exactamente `plan_and_propose → resolve_catalog → validate_and_fit` en 1 llamada al LLM y 1 llamada al catálogo, devolviendo las canciones válidas en `validatedTracks` junto con `title`, `moodSummary`, `constraints`, `rejectedTracks` y `gapReport`.
- **CA-2 (Preservación íntegra del estado entre nodos):** Dada una ejecución con propuestas deduplicadas, fallos parciales de catálogo (`not_found`, `no_match`, `deezer_error`), fallback de iTunes (`previewSource: 'itunes'`), pistas rechazadas por filtros duros (`allowExplicit: false` / `excludedArtists`) y ajuste de duración o cantidad, cuando finaliza el grafo, entonces el estado final conserva sin pérdidas `prompt`, `title`, `moodSummary`, `constraints`, `proposedTracks`, `pendingProposals: []`, `resolvedTracks` (con `reason` del LLM preservado), `unresolvedProposals`, `attribution` (incluyendo `itunes` cuando aplique), `validatedTracks`, `rejectedTracks`, `gapReport`, `retryCount: 0`, `finalPlaylist: null` y `metrics` (`llmCalls: 1`, `fallbackUsedCount`, `startedAtMs > 0`).
- **CA-3 (Propagación intacta de errores de dominio):** Dado un error de dominio lanzado por cualquier nodo del grafo (`VALIDATION_ERROR` 400 en `plan_and_propose`, `LLM_QUOTA_EXCEEDED` 429 o `LLM_UNAVAILABLE` 503/504 desde `LlmProvider`, o `CATALOG_UNAVAILABLE` 503 en pase 1 desde `CatalogService`), cuando se invoca el grafo compilado o `PlaylistGraphRunner.run(...)`, entonces el error alcanza al caller exactamente con la misma instancia, código, HTTP status, mensaje y `details`, sin continuar hacia nodos posteriores.
- **CA-4 (Resolución completa vía NestJS DI):** Dados `AgentModule` y `AppModule` compilados con `Test.createTestingModule`, cuando se resuelve `PlaylistGraphRunner` (y `LLM_PROVIDER_TOKEN`) por DI, entonces `AgentModule` provee `GeminiLlmProvider` y `PlaylistGraphRunner` listos para ejecutarse con `CatalogModule`, permite sobrescribir `LLM_PROVIDER_TOKEN`, `CatalogService` o los tokens de frontera (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `PLAYLIST_GRAPH_OPTIONS_TOKEN`) en tests offline, arranca sin errores cuando `GEMINI_API_KEY` está vacía en `test`/`development`, y mantiene exportada toda la API pública en `src/agent/index.ts`.

## Casos límite y errores

- **Prompt inválido (`""`, solo espacios o `> 1000` caracteres):** `plan_and_propose` lanza `DomainException('VALIDATION_ERROR', ..., 400)` antes de tocar `LlmProvider` o `CatalogService`; el error llega intacto al caller con `0` llamadas al LLM y `0` llamadas al catálogo.
- **Fallo del LLM en `plan_and_propose`:** `LLM_QUOTA_EXCEEDED` (`429`, conservando `details.retryAfterSec`), `LLM_UNAVAILABLE` (`504` timeout / `503` salida inválida o clave faltante) y errores inesperados (`Error`) suben intactos al caller sin ejecutar `resolve_catalog` ni `validate_and_fit`.
- **Caída total del catálogo en pase 1 (`CATALOG_UNAVAILABLE`, `503`):** `resolve_catalog` lo relanza intacto y el grafo aborta sin ejecutar `validate_and_fit`.
- **Fallos parciales o 100% `not_found` en catálogo:** no lanzan excepción; `resolve_catalog` registra las entradas en `unresolvedProposals` y limpia `pendingProposals: []`, y `validate_and_fit` produce `gapReport.satisfied === false` con el motivo exacto (`no_resolved_tracks`, `all_tracks_explicit`, `insufficient_tracks`, `insufficient_duration`, etc.).
- **Aislamiento entre ejecuciones en una misma instancia de `PlaylistGraphRunner`:** múltiples llamadas consecutivas o concurrentes a `runner.run(...)` no comparten ni contaminan `proposedTracks`, `resolvedTracks`, `unresolvedProposals`, `attribution` ni `metrics` entre sí; `startedAtMs` se calcula por cada llamada.
- **Reenvío de `AbortSignal`:** al pasar `{ signal }` en `runner.run(prompt, { signal })`, LangGraph recibe la señal y la propaga a `plan_and_propose` (y a `LlmProvider`), abortando una invocación en curso sin transformar el error en el runner (`#71` definirá la política de timeout/abort end-to-end).
- **Arranque de `AppModule` sin secretos:** `AppModule` (incluyendo los tests E2E existentes en `test/app.e2e-spec.ts`) arranca limpiamente con `GEMINI_API_KEY` vacía en `test`/`development` y con cero llamadas de red, porque `GeminiLlmProvider` instancia el modelo de forma perezosa.
- **Sin cambios en códigos de error HTTP ni en nodos existentes:** no se modifican `ERROR_CODES`, `HttpExceptionFilter`, ni la lógica interna de `plan_and_propose`, `resolve_catalog` o `validate_and_fit`.
