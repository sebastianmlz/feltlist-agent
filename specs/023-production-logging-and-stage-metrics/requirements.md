# Requirements — 023-production-logging-and-stage-metrics

## Objetivo

Endurecer la observabilidad de producción de `feltlist-agent` cubriendo los issues **#115** y **#118** (PR 4 del roadmap post-MVP): minimizar los datos de petición y de terceros en logs de producción usando rutas sin query string, campos estructurados permitidos y correlación consistente por `requestId`, e incorporar métricas operativas en memoria por etapa del pipeline y por proveedor con dimensiones estrictamente acotadas, completamente separadas de la respuesta HTTP pública.

## Alcance

- **Incluye:**
  - **#115 (Minimizar datos de petición y de proveedores externos en logs de producción):**
    - Propagar `requestId` a lo largo del ciclo de vida de cada petición HTTP mediante contexto asíncrono (`AsyncLocalStorage` de `node:async_hooks`, cero dependencias externas) desde `RequestIdMiddleware`, de modo que middleware, filtro de excepciones, nodos del grafo y clientes de catálogo correlacionen sus logs con el mismo `requestId`.
    - Registrar en `RequestIdMiddleware` la ruta sanitizada sin parámetros de query ni fragmentos (`path` limpio en lugar de `req.originalUrl`) junto con campos permitidos estructurados (`event`, `requestId`, `stage`, `method`, `path`, `status`, `durationMs`).
    - Eliminar en `HttpExceptionFilter` la emisión de `exception.message` y `exception.stack` cuando `AppConfigService.isProduction === true`, conservando únicamente campos permitidos estructurados (`event`, `requestId`, `stage`, `code`, `status`, `method`, `path`, `errorName`). Fuera de producción (`!isProduction`) se permite conservar `error` y `stack` para depuración local.
    - Reemplazar todos los logs de texto libre en `CatalogService`, `ItunesClient`, `resolve_catalog` y `fill_gaps` por entradas JSON estructuradas con lista cerrada de campos permitidos (`event`, `requestId`, `stage`, `provider`, `code`, `status`, `durationMs`), eliminando cualquier registro de `artist`, `title`, prompts, query strings o mensajes crudos devueltos por terceros (Deezer, iTunes, Gemini).
    - Verificar mediante pruebas unitarias y E2E offline (en modo producción `NODE_ENV=production`) con marcadores sintéticos inyectados en query strings, prompts, artista/título y mensajes de error de proveedores que ningún marcador aparece en los logs capturados y que todos los logs emitidos durante una solicitud comparten el `requestId`.
  - **#118 (Registrar latencia de proveedores y degradación por etapa del pipeline con dimensiones acotadas):**
    - Implementar un registro de métricas operativas en memoria (`PipelineMetricsRegistry`, sin dependencias npm nuevas) completamente separado de los DTOs HTTP públicos y de `openapi/openapi.json`.
    - Registrar duración (`count`, `totalDurationMs`, `minDurationMs`, `maxDurationMs`) e intentos por etapa del pipeline (`plan_and_propose`, `resolve_catalog`, `validate_and_fit`, `fill_gaps`, `assemble_response`) y por proveedor (`gemini`, `deezer`, `itunes`), así como contadores de motivos de degradación usando exclusivamente enums cerrados (`PipelineStage`, `MetricProvider`, `StageOutcome`, `ProviderOutcome`, `DegradationReason`).
    - Imponer validación en tiempo de compilación y en tiempo de ejecución para impedir que etiquetas de alta cardinalidad o datos sensibles (prompts, artistas, títulos, `requestId`, `trackId`, `isrc`) puedan registrarse como dimensiones de métricas.
    - Simular en pruebas unitarias y E2E offline (con dobles locales) escenarios de **éxito**, **cuota agotada** (`quota` / `rate_limited`), **falta de coincidencia** (`no_match` / `not_found`) y **timeout** (`timeout` / `budget_exhausted`), verificando contadores, tiempos acumulados y ausencia absoluta de prompts, artistas o IDs en las etiquetas de métricas.
  - Todas las pruebas 100% offline con dobles locales para Gemini, Deezer e iTunes.
- **No incluye (para después):**
  - Modificaciones a DTOs HTTP públicos (`GeneratePlaylistRequestDto`, `GeneratePlaylistResponseDto`, `PlaylistMetricsDto`, `ErrorEnvelopeDto`) ni a `openapi/openapi.json` (`#118` exige separar explícitamente las métricas operativas de la respuesta pública).
  - Endpoints HTTP nuevos de exportación de métricas (p. ej. `/metrics` en formato Prometheus) ni dependencias externas de telemetría (OpenTelemetry, `prom-client`, Pino, etc.).
  - Lecturas directas de `process.env` fuera de `src/config/`.

## Criterios de aceptación

- **CA-1 (#115 — Logs estructurados con campos permitidos y sin texto libre en producción):** Dado el registro de logs en `RequestIdMiddleware`, `HttpExceptionFilter`, `CatalogService`, `ItunesClient`, `resolve_catalog` y `fill_gaps`:
  - todas las entradas emitidas son JSON estructurado serializado a partir de una lista cerrada de campos permitidos (`event`, `requestId`, `stage`, `provider`, `code`, `status`, `method`, `path`, `durationMs`, `errorName`, y solo cuando `isProduction === false`, `error` y `stack` en `HttpExceptionFilter`);
  - `RequestIdMiddleware` registra la ruta sin query string ni fragmento (p. ej. `/playlists/generate` para `/playlists/generate?token=SECRET&mood=MARKER#hash`);
  - `HttpExceptionFilter` en producción (`isProduction === true`) nunca registra `exception.message` ni `exception.stack` ante errores `5xx`;
  - `CatalogService`, `ItunesClient`, `resolve_catalog` y `fill_gaps` nunca registran `artist`, `title`, `prompt`, URLs con query ni `error.message` / `String(error)` de terceros.
- **CA-2 (#115 — Ausencia de marcadores sintéticos y correlación por `requestId`):** Dada una prueba E2E offline en modo producción (`NODE_ENV=production`) que envía peticiones con `X-Request-Id` conocido y marcadores sintéticos distintos en query string, prompt, artista/título y mensajes de error de Deezer, iTunes y errores `500` inesperados:
  - ningún marcador sintético aparece en ninguna entrada de log capturada (`log`, `warn`, `error`);
  - cada entrada de log emitida durante la solicitud (HTTP, advertencias de catálogo/etapas y errores `5xx`) incluye el mismo `requestId` que coincide con la cabecera `X-Request-Id` de la respuesta.
- **CA-3 (#118 — Métricas operativas por etapa, proveedor y motivo de degradación con enums cerrados):** Dado `PipelineMetricsRegistry` inyectado vía DI (`PIPELINE_METRICS_TOKEN`, opcional para tests unitarios directos) e instrumentado en las 5 etapas (`plan_and_propose`, `resolve_catalog`, `validate_and_fit`, `fill_gaps`, `assemble_response`) y los 3 proveedores (`gemini`, `deezer`, `itunes`):
  - registra duración (`count`, `totalDurationMs`, `minDurationMs`, `maxDurationMs`) e intentos por `(stage, outcome)` y por `(stage, provider, outcome, reason)`;
  - registra contadores de degradación por `(stage, provider, reason)` utilizando exclusivamente los enums cerrados definidos;
  - rechaza o ignora dimensiones fuera de los enums cerrados, garantizando cardinalidad acotada y cero etiquetas con prompts, artistas, títulos, `requestId`, `trackId` o `isrc`.
- **CA-4 (#118 — Cobertura verificada de éxito, cuota, falta de match y timeout):** Dadas simulaciones offline con dobles locales para Gemini, Deezer e iTunes:
  - **éxito:** registra intentos y duraciones no negativas en las etapas ejecutadas y en `gemini` / `deezer` (e `itunes` cuando aplica fallback) con `outcome: 'success'` y `0` degradaciones espurias;
  - **cuota (`quota` / `rate_limited`):** registra degradación `quota` para Gemini (`LLM_QUOTA_EXCEEDED`) y `rate_limited` para Deezer (`429` o código de cuota `4`) e iTunes (`429` o límite local de ventana);
  - **falta de match (`no_match` / `not_found`):** registra degradación `not_found` (respuesta vacía) y `no_match` (candidatos descartados por el matcher) en `deezer` e `itunes`;
  - **timeout (`timeout` / `budget_exhausted`):** registra `timeout` ante vencimiento de `gemini`, `deezer` o `itunes` y `budget_exhausted` cuando `fill_gaps`, `resolve_catalog` o el fallback de `itunes` omiten o cortan trabajo por presupuesto restante insuficiente;
  - el snapshot de métricas (`snapshot()`) nunca contiene cadenas de prompt, artista, título, `requestId`, `deezerTrackId` ni `isrc` en ninguna clave o etiqueta.
- **CA-5 (#118 — Separación estricta de la respuesta HTTP pública y contrato OpenAPI intacto):**
  - ningún DTO HTTP público ni `openapi/openapi.json` cambia respecto al contrato existente;
  - las respuestas `200 OK` y de error de `POST /playlists/generate` no exponen el snapshot de métricas operativas internas y siguen pasando `test/app.e2e-spec.ts` y `test/openapi-contract.e2e-spec.ts` sin cambios en `openapi/openapi.json`.

## Casos límite y errores

- **URL con múltiples `?`, `#` o vacía en middleware:** `stripQueryFromUrl('/playlists/generate?a=1?b=2#sec')` devuelve `'/playlists/generate'`; si `originalUrl` es `undefined` o vacío, usa `req.path` (también sanitizado) o `'/'`.
- **Errores sin instancia `Error` en `HttpExceptionFilter`:** si se lanza un string o valor primitivo con texto sensible (`throw 'SECRET_UPSTREAM_TEXT'`), en producción se registra `errorName: 'UnknownError'` sin incluir el valor lanzado.
- **Contexto fuera de petición HTTP (tests unitarios directos):** cuando `CatalogService`, `ItunesClient` o los nodos del grafo se invocan directamente sin `RequestIdMiddleware`, `getRequestId()` devuelve `undefined` y la clave `requestId` simplemente se omite del JSON estructurado sin lanzar errores.
- **Métricas opcionales en tests unitarios directos:** `CatalogService`, `ItunesClient`, `PlaylistGraphRunner` y `compilePlaylistGraph` aceptan `metrics?: PipelineMetricsRecorder` de forma opcional (`@Optional() @Inject(PIPELINE_METRICS_TOKEN)`), manteniendo retrocompatibilidad con instancias directas en suites unitarias existentes.
- **Preservación de errores y cancelaciones:** la instrumentación de métricas y logs nunca altera el flujo de excepciones (`DomainException`, `AbortError`, `CATALOG_UNAVAILABLE`, `422 INSUFFICIENT_TRACKS`) ni introduce llamadas adicionales a proveedores externos.
- **Cero llamadas de red reales:** `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e` deben pasar 100% offline.
