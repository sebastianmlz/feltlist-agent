# Tasks — 028-operational-maturity-and-attribution

- Issues: #122, #123
- Rama: feat/028-operational-maturity-and-attribution

## Tareas

- [x] **T1 — Track internal `coverSource` in catalog and base final attribution on surviving tracks (#123)**
  - `cubre:` CA-4, CA-5
  - `archivos:` `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/agent/nodes/assemble-response.node.ts`, `src/agent/nodes/assemble-response.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Agrega `COVER_SOURCES` / `CoverSource` y el campo interno opcional `coverSource?: CoverSource` en `ResolvedCatalogTrack`. `CatalogService` registra `coverSource` en `searchDeezer` y `completeTrack`. `resolveFinalAttribution` pasa a depender estrictamente de `previewSource === 'itunes' || coverSource === 'itunes'` sobre las pistas finales (desacoplándola de `state.attribution` de lote), mientras `assembleResponse` omite `coverSource` en `finalPlaylist.tracks` y conserva `metrics.fallbackUsedCount` por separado. Incluye tests unitarios para iTunes solo en portada, solo en preview y solo en pista descartada.

- [x] **T2 — Add shutdown drain timeout config, `AppShutdownService`, and Nest shutdown hooks (#122)**
  - `cubre:` CA-1, CA-3
  - `archivos:` `.env.example`, `src/config/env.schema.ts`, `src/config/app-config.service.ts`, `src/config/env.schema.spec.ts`, `src/common/shutdown.service.ts`, `src/common/shutdown.service.spec.ts`, `src/common/observability.module.ts`, `src/common/index.ts`, `src/main.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Agrega `SHUTDOWN_DRAIN_TIMEOUT_MS` (`100..120000`, default `15000`) en `env.schema.ts`, `AppConfigService` y `.env.example`. Crea `AppShutdownService` con `BeforeApplicationShutdown`, seguimiento de operaciones activas, drenaje acotado y `abortSignal` al vencer el plazo; lo exporta desde `ObservabilityModule` y habilita `app.enableShutdownHooks()` en `src/main.ts`. No toca `ERROR_CODES` ni Swagger aún para mantener verde el snapshot de OpenAPI en E2E.

- [x] **T3 — Wire readiness probe `/health/ready`, playlist drain rejection/cancellation, and export OpenAPI (#122)**
  - `cubre:` CA-2, CA-3
  - `archivos:` `src/common/errors.ts`, `src/health/health.dto.ts`, `src/health/health.controller.ts`, `src/health/health.controller.spec.ts`, `src/health/index.ts`, `src/playlists/generation-limiter.service.ts`, `src/playlists/generation-limiter.service.spec.ts`, `src/playlists/playlists.service.ts`, `src/playlists/playlists.service.spec.ts`, `src/playlists/playlists.controller.ts`, `openapi/openapi.json`
  - `complejidad:` alta
  - Qué cambia y por qué: Agrega `'SERVICE_UNAVAILABLE'` a `ERROR_CODES`. Añade `GET /health/ready` (`ReadinessResponseDto` 200 / `ErrorEnvelopeDto` 503 en apagado) manteniendo `GET /health` en 200 sin sondeos externos. Conecta `GenerationLimiterService` y `PlaylistsService` con `AppShutdownService` para rechazar nuevas generaciones con `503 SERVICE_UNAVAILABLE`, permitir terminar las activas o cancelarlas al vencer el drenaje liberando permisos. Documenta el `503` en Swagger y regenera `openapi/openapi.json` ejecutando `pnpm openapi:export`.

- [x] **T4 — Add offline E2E tests for shutdown drain, readiness probe, and final media attribution (#122, #123)**
  - `cubre:` CA-2, CA-3, CA-4, CA-5
  - `archivos:` `test/app.e2e-spec.ts`, `test/playlists.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Agrega pruebas E2E offline en `test/app.e2e-spec.ts` para `GET /health/ready` (200 vs 503), contratos OpenAPI actualizados y simulación de `app.close()` con generación activa (finalización ordenada y cancelación por timeout con liberación de `GenerationLimiterService`), y en `test/playlists.e2e-spec.ts` para iTunes solo en portada, solo en preview y solo en pista descartada preservando `metrics.fallbackUsedCount` y créditos visibles.

- [x] **T5 — Preserve non-cancellation errors in `PlaylistsService.generate` during shutdown drain (Gate 2 finding #1)**
  - `cubre:` CA-3
  - `archivos:` `src/playlists/playlists.service.ts`, `src/playlists/playlists.service.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Hallazgo #1 de la auditoría de rama: en el `catch` de `PlaylistsService.generate`, reescribir el error a `DomainException('SERVICE_UNAVAILABLE', ..., 503)` únicamente cuando el error sea una cancelación/timeout originado por el drenaje de apagado (`AbortError` o `DomainException` con código `REQUEST_TIMEOUT` mientras `this.shutdown?.abortSignal.aborted && !signal?.aborted`), relanzando sin modificar cualquier otro error real de negocio o proveedor (p. ej. `GEMINI_UNAVAILABLE`, `NO_MATCHING_TRACKS`, validación). Incluye tests unitarios verificando que `AbortError` y `REQUEST_TIMEOUT` durante shutdown mapean a `503 SERVICE_UNAVAILABLE` mientras `GEMINI_UNAVAILABLE` / errores de dominio se propagan intactos.
