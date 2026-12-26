# Tasks — 023-production-logging-and-stage-metrics

- Issues: #115, #118
- Rama: feat/023-production-logging-and-stage-metrics

## Tareas

- [ ] **T1 — (#115) Contexto `requestId`, logger estructurado allowlist y sanitización de logs HTTP**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/common/request-context.ts`, `src/common/structured-log.ts`, `src/common/structured-log.spec.ts`, `src/common/request-id.middleware.ts`, `src/common/request-id.middleware.spec.ts`, `src/common/http-exception.filter.ts`, `src/common/http-exception.filter.spec.ts`, `src/common/index.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** crea `structured-log.spec.ts` y `request-id.middleware.spec.ts`, y actualiza `http-exception.filter.spec.ts` para verificar: (a) `stripQueryFromUrl` elimina query strings y fragmentos; (b) `runWithRequestContext` / `getRequestId` propagan `requestId` en ejecuciones asíncronas; (c) `formatStructuredLog` conserva solo campos permitidos; (d) `RequestIdMiddleware` registra `path` sin query junto con `requestId`, `method`, `status` y `durationMs`; (e) `HttpExceptionFilter` omite `exception.message` y `stack` cuando `isProduction === true` manteniendo `requestId`, `code`, `status`, `path` limpio y `errorName`.
    - **Implementador:** implementa `src/common/request-context.ts` (`AsyncLocalStorage`) y `src/common/structured-log.ts`, actualiza `RequestIdMiddleware` y `HttpExceptionFilter` para usar el logger estructurado allowlist, y re-exporta los símbolos desde `src/common/index.ts`.

- [ ] **T2 — (#115) Sanitizar logs de catálogo y nodos del pipeline con campos permitidos y correlación por `requestId`**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/resolve-catalog.node.spec.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza y añade tests unitarios en `catalog.service.spec.ts`, `itunes.client.spec.ts`, `resolve-catalog.node.spec.ts` y `fill-gaps.node.spec.ts` que ejecutan bajo `runWithRequestContext({ requestId })` con marcadores sintéticos en artista, título y mensajes de error externos, verificando que los `Logger.prototype.warn` son JSON estructurado con `requestId`, `stage`, `provider` y `code`, y que ningún marcador sintético aparece en los logs.
    - **Implementador:** reemplaza todos los `logger.warn(...)` en texto libre de `CatalogService`, `ItunesClient`, `resolve-catalog.node.ts` y `fill-gaps.node.ts` por `formatStructuredLog(...)` con campos permitidos y códigos cerrados, eliminando cualquier interpolación de `artist`, `title`, `term` o `error.message` / `String(error)`.

- [ ] **T3 — (#118) Registro de métricas operativas acotadas e instrumentación de proveedores de catálogo (`deezer`, `itunes`)**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/common/pipeline-metrics.ts`, `src/common/pipeline-metrics.spec.ts`, `src/common/observability.module.ts`, `src/common/index.ts`, `src/app.module.ts`, `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `src/common/pipeline-metrics.spec.ts` (agregación de tiempos/contadores, `snapshot()`, `reset()`, guardia de enums cerrados en runtime) y amplía `catalog.service.spec.ts` e `itunes.client.spec.ts` verificando registro de duración, intentos y degradaciones (`rate_limited`, `timeout`, `not_found`, `no_match`, `budget_exhausted`, `cooldown_active`, `explicit_filtered`) para `deezer` e `itunes` sin etiquetas de alta cardinalidad.
    - **Implementador:** implementa `PipelineMetricsRegistry`, `PIPELINE_METRICS_TOKEN` y `@Global() ObservabilityModule` (registrado en `AppModule`), e instrumenta `CatalogService` e `ItunesClient` con inyección `@Optional() @Inject(PIPELINE_METRICS_TOKEN)` sin modificar DTOs HTTP ni `openapi/openapi.json`.

- [ ] **T4 — (#118, #115) Instrumentación de etapas del pipeline (`gemini` + 5 nodos) y suite E2E offline de observabilidad**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/assemble-response.node.ts`, `src/agent/playlist.graph.ts`, `src/agent/playlist.graph.spec.ts`, `test/observability.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** amplía `src/agent/playlist.graph.spec.ts` (registro de las 5 etapas y proveedor `gemini` en éxito, cuota, falta de match, timeout y presupuesto agotado) y crea `test/observability.e2e-spec.ts` en modo producción (`NODE_ENV: 'production'`) validando: (a) ausencia total de marcadores sintéticos de query, prompt, artista/título y errores externos/5xx en logs + correlación por `requestId`; (b) contadores y tiempos en `PipelineMetricsRegistry` para éxito, cuota, falta de match y timeout sin prompts, artistas ni IDs (`requestId`, `trackId`, `isrc`) como etiquetas; (c) contrato HTTP público y `openapi/openapi.json` sin alteraciones.
    - **Implementador:** instrumenta las 5 etapas y las llamadas a `gemini` en los nodos y en `PlaylistGraphRunner` / `compilePlaylistGraph` (inyectando `@Optional() @Inject(PIPELINE_METRICS_TOKEN)`). Verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.
