# Tasks — 012-playlist-graph

- Issue: #69
- Rama: `feat/012-playlist-graph`

## Tareas

- [ ] **T1 — Grafo lineal compilado (`compilePlaylistGraph`) y runner inyectable (`PlaylistGraphRunner`) + pruebas unitarias**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/playlist.graph.ts`, `src/agent/playlist.graph.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Crea `src/agent/playlist.graph.ts` con `PLAYLIST_GRAPH_OPTIONS_TOKEN`, los tipos públicos (`PlaylistGraphDeps`, `PlaylistGraphOptions`, `PlaylistGraphRunOptions`, `CompiledPlaylistGraph`), la fábrica pura `compilePlaylistGraph` (cableando `START → plan_and_propose → resolve_catalog → validate_and_fit → END` sobre `PlaylistGraphState` con las 3 factories de nodos existentes) y la clase `@Injectable() PlaylistGraphRunner` (inyectando `LLM_PROVIDER_TOKEN`, `CatalogService` como `CatalogResolver` y `PLAYLIST_GRAPH_OPTIONS_TOKEN` opcional, compilando el grafo una vez en el constructor, inicializando `metrics.startedAtMs` por corrida y propagando `signal` y errores de dominio sin transformarlos). Añade `src/agent/playlist.graph.spec.ts` 100% offline cubriendo camino lineal completo en modo cantidad y modo duración/popularidad, preservación íntegra de propuestas/unresolved/attribution/métricas, caso 100% `not_found`, aislamiento de corridas consecutivas y concurrentes, reenvío de `AbortSignal`, propagación exacta de `DomainException` (`VALIDATION_ERROR`, `LLM_QUOTA_EXCEEDED`, `LLM_UNAVAILABLE`, `CATALOG_UNAVAILABLE`) y errores genéricos, y verificación de tipos con `expectTypeOf`.

- [ ] **T2 — `AgentModule`, registro en `AppModule`, barrel público y pruebas de integración DI offline**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/agent.module.ts`, `src/agent/index.ts`, `src/app.module.ts`, `src/agent/agent.module.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Crea `src/agent/agent.module.ts` (`AgentModule` importando `CatalogModule`, proveyendo `{ provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider }` y `PlaylistGraphRunner`, y exportando ambos), lo registra en `src/app.module.ts` y re-exporta `./playlist.graph` y `./agent.module` desde `src/agent/index.ts`. Añade `src/agent/agent.module.spec.ts` 100% offline (`globalThis.fetch` bloqueado) validando las exportaciones del barrel (`expectTypeOf`), arranque seguro de `AgentModule` y `AppModule` con `GEMINI_API_KEY: ''`, resolución por DI de `PlaylistGraphRunner` y `LLM_PROVIDER_TOKEN`, ejecución end-to-end mediante `overrideProvider` de `LLM_PROVIDER_TOKEN` y `CatalogService`, ejecución de la pila real offline (`GeminiLlmProvider` + `CatalogService` con tokens de fábrica/fetch mockeados) y propagación intacta de `DomainException` vía DI, además de confirmar que `pnpm test:e2e` sigue en verde.
