# Design — 023-production-logging-and-stage-metrics

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/001-bootstrap/`, `specs/018-timeouts-and-degradation/`, `specs/020-deadline-budget-and-cancellation/`, `specs/021-filtering-and-clean-policy/` y `specs/022-api-contract-and-openapi/` para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC (`pnpm test` corre `src/**/*.spec.ts`, `pnpm test:e2e` corre `test/**/*.e2e-spec.ts`). Cero dependencias npm nuevas y cero lecturas directas de `process.env` fuera de `src/config/`.
- **Regla de no regresión del contrato HTTP público (`#118`):** No modificar `GeneratePlaylistRequestDto`, `GeneratePlaylistResponseDto`, `PlaylistMetricsDto`, `ErrorEnvelopeDto`, `PlaylistsController` ni `openapi/openapi.json`. `test/app.e2e-spec.ts` y `test/openapi-contract.e2e-spec.ts` validan paridad exacta con `openapi/openapi.json`.
- **Estado actual de los puntos con fugas de datos en logs (`#115`):**
  - `src/common/request-id.middleware.ts`: registra `path: req.originalUrl` (incluye query string completo) y no establece un contexto `AsyncLocalStorage` para correlacionar logs de capas inferiores.
  - `src/common/http-exception.filter.ts`: ante `mapped.status >= 500`, registra `error: exception instanceof Error ? exception.message : 'Unknown error'` incluso cuando `this.config.isProduction === true` (solo omitía `stack`).
  - `src/catalog/catalog.service.ts`: 5 llamadas `this.logger.warn(...)` en texto plano; 3 de ellas interpolan `${artist} - ${title}` y `${error.message}` / `${String(error)}` (donde `DeezerClientError.message` en `API_ERROR` / `RATE_LIMITED` contiene el mensaje crudo de la API de Deezer).
  - `src/catalog/itunes.client.ts`: 5 llamadas `this.logger.warn(...)` en texto plano; en `catch (error)` registra `${reason}: ${detail}` donde `detail` es `error.message` / `String(error)` (pudiendo incluir URLs con `term=<artist>+<title>` o texto de terceros).
  - `src/agent/nodes/resolve-catalog.node.ts` y `src/agent/nodes/fill-gaps.node.ts`: emiten `logger.warn(...)` en texto plano sin `requestId` ni estructura JSON.
- **Estado actual de métricas (`#118`):**
  - `PlaylistResponseMetrics` solo expone `llmCalls`, `retryCount`, `retryOutcome`, `resolvedCount`, `fallbackUsedCount` y `latencyMs` total de la generación. No existe desglose operativo de duración por etapa (`plan_and_propose`, `resolve_catalog`, `validate_and_fit`, `fill_gaps`, `assemble_response`), ni por proveedor (`gemini`, `deezer`, `itunes`), ni contadores tipados de motivos de degradación.
- **Tests existentes que deben actualizarse de forma consciente:**
  - `src/common/http-exception.filter.spec.ts`: actualmente comprueba `expect(entry).toMatchObject({ requestId: 'req-stack', status: 500, error: 'boom' })` tanto para `isProduction: false` como `isProduction: true`. Con `#115`, para `isProduction: true` debe comprobar ausencia de `error` y `stack` (y presencia de `event`, `requestId`, `stage`, `code`, `status`, `errorName`), mientras para `isProduction: false` conserva `error` y `stack`.
  - Cualquier test en `src/catalog/catalog.service.spec.ts`, `src/catalog/itunes.client.spec.ts`, `src/agent/nodes/resolve-catalog.node.spec.ts` o `src/agent/nodes/fill-gaps.node.spec.ts` que inspeccione `Logger.prototype.warn` esperando subcadenas de texto plano debe actualizarse para parsear JSON y verificar los campos estructurados permitidos (`provider`, `stage`, `code`, etc.).

## Decisiones de diseño

### 1. Contexto de correlación por `requestId` (`src/common/request-context.ts`)

- Usa `AsyncLocalStorage<RequestContext>` de `node:async_hooks` (nativo de Node.js 22+).
- `RequestIdMiddleware.use` resuelve `requestId`, lo asigna a `req.requestId` y a la cabecera de respuesta `x-request-id`, registra el listener `res.on('finish', ...)` y ejecuta `runWithRequestContext({ requestId }, () => next())`.
- *Por qué:* Permite que `HttpExceptionFilter`, `CatalogService`, `ItunesClient` y los nodos de `src/agent/nodes/` incluyan automáticamente `requestId` en sus logs estructurados sin contaminar firmas de funciones puras ni acoplar el catálogo o el grafo a Express.

### 2. Logger estructurado con lista cerrada de campos permitidos (`src/common/structured-log.ts`)

- Exporta `stripQueryFromUrl(rawUrl: string | undefined, fallbackPath?: string): string`:
  - Toma el primer valor no vacío (`rawUrl`, o `fallbackPath`), corta en el primer `?` o `#`, hace `trim()` y devuelve `'/'` si el resultado queda vacío.
- Exporta `formatStructuredLog(entry: StructuredLogEntry): string`:
  - Construye un objeto nuevo copiando **únicamente** las claves explícitamente permitidas (`event`, `requestId`, `stage`, `provider`, `code`, `status`, `method`, `path`, `durationMs`, `errorName`, y solo cuando se pasan explícitamente en desarrollo `error`, `stack`).
  - Rellena `requestId` con `entry.requestId ?? getRequestId()` si existe.
  - Normaliza `durationMs` a entero no negativo (`Math.max(0, Math.round(durationMs))`) cuando es finito.
  - Omite toda propiedad `undefined` y devuelve `JSON.stringify(payload)`.
- **Política por archivo:**
  - `RequestIdMiddleware`: emite `formatStructuredLog({ event: 'http_request', requestId, stage: 'http', method: req.method, path: stripQueryFromUrl(req.originalUrl, req.path), status: res.statusCode, durationMs })`.
  - `HttpExceptionFilter`: en `mapped.status >= 500`, emite `formatStructuredLog({ event: 'http_error', requestId, stage: 'http', code: mapped.code, status: mapped.status, method: req.method, path: stripQueryFromUrl(req.originalUrl, req.path), errorName: exception instanceof Error ? exception.name : 'UnknownError', ...(this.config.isProduction ? {} : { error: exception instanceof Error ? exception.message : 'Unknown error', stack: exception instanceof Error ? exception.stack : undefined }) })`.
  - `CatalogService`:
    - Error de Deezer (`DeezerClientError`): `formatStructuredLog({ event: 'provider_degradation', stage: 'resolve_catalog', provider: 'deezer', code: error.reason, ...(error.statusCode !== undefined ? { status: error.statusCode } : {}), durationMs })`. **Nunca** incluye `artist`, `title` ni `error.message`.
    - Error de matcher: `formatStructuredLog({ event: 'provider_degradation', stage: 'resolve_catalog', provider: 'deezer', code: 'MATCH_ERROR', durationMs })`.
    - Presupuesto iTunes insuficiente / abortado: `formatStructuredLog({ event: 'provider_degradation', stage: 'resolve_catalog', provider: 'itunes', code: 'BUDGET_EXHAUSTED' })`.
    - Error inesperado en `completeTrack`: `formatStructuredLog({ event: 'provider_degradation', stage: 'resolve_catalog', provider: 'itunes', code: 'FALLBACK_ERROR', durationMs })`.
  - `ItunesClient`:
    - Cooldown activo: `code: 'COOLDOWN_ACTIVE'`.
    - Límite local de ventana: `code: 'RATE_LIMITED'`.
    - HTTP no 2xx: `code: response.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR'`, `status: response.status`, `durationMs`.
    - Payload inválido: `code: 'INVALID_RESPONSE'`, `durationMs`.
    - Excepción en `fetch`: `code: signal.aborted ? 'TIMEOUT' : 'NETWORK_ERROR'`, `durationMs`. **Nunca** incluye `error.message`, `String(error)` ni `term`.
  - `resolve_catalog`:
    - Presupuesto de reintento agotado: `formatStructuredLog({ event: 'stage_degradation', stage: 'resolve_catalog', provider: 'deezer', code: 'RETRY_BUDGET_EXHAUSTED', durationMs })`.
    - `CATALOG_UNAVAILABLE` degradado conservando pase 1: `formatStructuredLog({ event: 'stage_degradation', stage: 'resolve_catalog', provider: 'deezer', code: 'CATALOG_UNAVAILABLE', durationMs })`.
  - `fill_gaps`:
    - Omitido por presupuesto: `code: 'SKIPPED_BUDGET'`.
    - Timeout de reintento: `code: 'TIMEOUT'`, `durationMs`.
    - Error recuperable de Gemini (`LLM_QUOTA_EXCEEDED`, `LLM_UNAVAILABLE`, `AgentSchemaError` → `'INVALID_OUTPUT'`): `code`, `durationMs`.

### 3. Registro de métricas operativas con dimensiones acotadas (`src/common/pipeline-metrics.ts` y `src/common/observability.module.ts`)

- **Enums cerrados (únicas dimensiones permitidas):**
  - `PIPELINE_STAGES`: `'plan_and_propose' | 'resolve_catalog' | 'validate_and_fit' | 'fill_gaps' | 'assemble_response'`
  - `METRIC_PROVIDERS`: `'gemini' | 'deezer' | 'itunes'`
  - `STAGE_OUTCOMES`: `'success' | 'degraded' | 'error' | 'skipped'`
  - `PROVIDER_OUTCOMES`: `'success' | 'degraded' | 'error'`
  - `DEGRADATION_REASONS`: `'quota' | 'rate_limited' | 'timeout' | 'no_match' | 'not_found' | 'invalid_proposal' | 'invalid_output' | 'unavailable' | 'http_error' | 'network_error' | 'cooldown_active' | 'budget_exhausted' | 'explicit_filtered'`
- **Garantía de cardinalidad acotada:**
  - Las claves internas y el snapshot (`PipelineMetricsSnapshot`) usan exclusivamente combinaciones de los 5 enums cerrados anteriores.
  - Los métodos `recordStage`, `recordProviderCall` y `recordDegradation` validan en tiempo de ejecución contra `Set` construidos desde los arrays `as const` y descartan (no-op) cualquier entrada cuyo valor no pertenezca al enum cerrado.
  - Ningún método acepta `prompt`, `artist`, `title`, `requestId`, `trackId`, `isrc` ni diccionarios libres `Record<string, string>` como etiquetas.
- **Agregación por serie:**
  - Cada serie temporal (`StageMetricSeries`, `ProviderMetricSeries`) guarda `{ count, totalDurationMs, minDurationMs, maxDurationMs }` normalizando `durationMs` a entero no negativo (`Math.max(0, Math.round(durationMs))`).
  - Cada serie de degradación (`DegradationMetricSeries`) guarda `{ stage, provider, reason, count }`.
- **Inyección NestJS sin acoplamiento fuerte:**
  - `ObservabilityModule` (`@Global()`) provee `PipelineMetricsRegistry` y expone `PIPELINE_METRICS_TOKEN` (`useExisting: PipelineMetricsRegistry`), y se importa en `AppModule` (mismo patrón que `AppConfigModule`).
  - `CatalogService`, `ItunesClient` y `PlaylistGraphRunner` inyectan `@Optional() @Inject(PIPELINE_METRICS_TOKEN) private readonly metrics?: PipelineMetricsRecorder`.
  - `compilePlaylistGraph` y las fábricas de nodos (`PlanAndProposeNodeOptions`, `ResolveCatalogNodeOptions`, `ValidateAndFitNodeOptions`, `FillGapsNodeOptions`, `AssembleResponseNodeOptions`) aceptan `metrics?: PipelineMetricsRecorder` (y `now?: () => number` para mediciones deterministas en tests).

### 4. Mapeo determinista de eventos a métricas por etapa y proveedor

| Origen | Etapa (`stage`) | Proveedor (`provider`) | Evento / condición | `outcome` | `reason` (degradación) |
| --- | --- | --- | --- | --- | --- |
| `plan_and_propose` | `plan_and_propose` | `gemini` | Llamada LLM exitosa | `success` | — |
| `plan_and_propose` | `plan_and_propose` | `gemini` | `LLM_QUOTA_EXCEEDED` | `error` | `quota` |
| `plan_and_propose` | `plan_and_propose` | `gemini` | `504` / `REQUEST_TIMEOUT` / `AbortError` | `error` | `timeout` |
| `plan_and_propose` | `plan_and_propose` | `gemini` | `AgentSchemaError` / invalid output | `error` | `invalid_output` |
| `plan_and_propose` | `plan_and_propose` | `gemini` | `LLM_UNAVAILABLE` (503 u otro) | `error` | `unavailable` |
| `CatalogService` | `resolve_catalog` | `deezer` | Match exitoso | `success` | — |
| `CatalogService` | `resolve_catalog` | `deezer` | `candidates.length === 0` | `degraded` | `not_found` |
| `CatalogService` | `resolve_catalog` | `deezer` | `selectBestTrackMatch` sin match | `degraded` | `no_match` |
| `CatalogService` | `resolve_catalog` | `deezer` | Propuesta inválida (sin artista/título) | — (solo degradación) | `invalid_proposal` |
| `CatalogService` | `resolve_catalog` | `deezer` | `DeezerClientError('RATE_LIMITED')` | `error` | `rate_limited` |
| `CatalogService` | `resolve_catalog` | `deezer` | `DeezerClientError('TIMEOUT')` | `error` | `timeout` |
| `CatalogService` | `resolve_catalog` | `deezer` | `DeezerClientError('HTTP_ERROR' \| 'API_ERROR')` | `error` | `http_error` |
| `CatalogService` | `resolve_catalog` | `deezer` | `DeezerClientError('NETWORK_ERROR')` | `error` | `network_error` |
| `CatalogService` | `resolve_catalog` | `deezer` | `DeezerClientError('INVALID_RESPONSE')` | `error` | `invalid_output` |
| `CatalogService` | `resolve_catalog` | `itunes` | Presupuesto insuficiente / aborto de enriquecimiento | — (solo degradación) | `budget_exhausted` |
| `CatalogService` | `resolve_catalog` | `itunes` | Aporte descartado por política clean (`explicit === true`) | — (solo degradación) | `explicit_filtered` |
| `ItunesClient` | `resolve_catalog` | `itunes` | Fallback encontrado | `success` | — |
| `ItunesClient` | `resolve_catalog` | `itunes` | Cooldown activo | — (solo degradación) | `cooldown_active` |
| `ItunesClient` | `resolve_catalog` | `itunes` | Límite local de ventana o HTTP `429` | `error` (si HTTP 429) | `rate_limited` |
| `ItunesClient` | `resolve_catalog` | `itunes` | Timeout (`signal.aborted`) | `error` | `timeout` |
| `ItunesClient` | `resolve_catalog` | `itunes` | HTTP no 2xx (distinto de 429) | `error` | `http_error` |
| `ItunesClient` | `resolve_catalog` | `itunes` | Error de red | `error` | `network_error` |
| `ItunesClient` | `resolve_catalog` | `itunes` | Payload inválido | `error` | `invalid_output` |
| `ItunesClient` | `resolve_catalog` | `itunes` | 200 sin resultados / sin match | `degraded` | `not_found` / `no_match` |
| `resolve_catalog` | `resolve_catalog` | `deezer` | Reintento cortado por presupuesto | etapa `degraded` | `budget_exhausted` |
| `resolve_catalog` | `resolve_catalog` | `deezer` | `CATALOG_UNAVAILABLE` degradado en pase 2 | etapa `degraded` | `unavailable` |
| `validate_and_fit` | `validate_and_fit` | — | Selección terminada (`satisfied` true / false) | `success` / `degraded` | — |
| `fill_gaps` | `fill_gaps` | `gemini` | Omitido por presupuesto (`skipped_budget`) | etapa `skipped` | `budget_exhausted` |
| `fill_gaps` | `fill_gaps` | `gemini` | Timeout de reintento | `error` (etapa `degraded`) | `timeout` |
| `fill_gaps` | `fill_gaps` | `gemini` | Cuota / indisponibilidad / esquema inválido | `error` (etapa `degraded` o `error`) | `quota` / `unavailable` / `invalid_output` |
| `fill_gaps` | `fill_gaps` | `gemini` | Reintento exitoso | `success` (etapa `success`) | — |
| `assemble_response` | `assemble_response` | — | `complete` / `partial` / `422` | `success` / `degraded` / `error` | — |

## Contratos e interfaces

### Módulos y archivos

- **Observabilidad común (`src/common/`):**
  - `src/common/request-context.ts` (nuevo)
  - `src/common/structured-log.ts` (nuevo)
  - `src/common/pipeline-metrics.ts` (nuevo)
  - `src/common/observability.module.ts` (nuevo)
  - `src/common/request-id.middleware.ts`
  - `src/common/http-exception.filter.ts`
  - `src/common/index.ts`
  - `src/app.module.ts`
- **Catálogo (`src/catalog/`):**
  - `src/catalog/catalog.service.ts`
  - `src/catalog/itunes.client.ts`
- **Grafo agéntico (`src/agent/`):**
  - `src/agent/nodes/plan-and-propose.node.ts`
  - `src/agent/nodes/resolve-catalog.node.ts`
  - `src/agent/nodes/validate-and-fit.node.ts`
  - `src/agent/nodes/fill-gaps.node.ts`
  - `src/agent/nodes/assemble-response.node.ts`
  - `src/agent/playlist.graph.ts`
- **Pruebas E2E (`test/`):**
  - `test/observability.e2e-spec.ts` (nuevo)

### Firmas exportadas

```ts
// src/common/request-context.ts
export interface RequestContext {
  readonly requestId: string;
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T;
export function getRequestId(): string | undefined;
```

```ts
// src/common/structured-log.ts
export const LOG_STAGES = [
  'http',
  'plan_and_propose',
  'resolve_catalog',
  'validate_and_fit',
  'fill_gaps',
  'assemble_response',
] as const;
export type LogStage = (typeof LOG_STAGES)[number];

export const LOG_PROVIDERS = ['gemini', 'deezer', 'itunes'] as const;
export type LogProvider = (typeof LOG_PROVIDERS)[number];

export interface StructuredLogEntry {
  event: string;
  requestId?: string;
  stage?: LogStage;
  provider?: LogProvider;
  code?: string;
  status?: number;
  method?: string;
  path?: string;
  durationMs?: number;
  errorName?: string;
  /** Solo permitido fuera de producción (p. ej. HttpExceptionFilter cuando !config.isProduction). */
  error?: string;
  /** Solo permitido fuera de producción (p. ej. HttpExceptionFilter cuando !config.isProduction). */
  stack?: string;
}

export function stripQueryFromUrl(rawUrl: string | undefined, fallbackPath?: string): string;
export function formatStructuredLog(entry: StructuredLogEntry): string;
```

```ts
// src/common/pipeline-metrics.ts
export const PIPELINE_METRICS_TOKEN = Symbol('PIPELINE_METRICS_TOKEN');

export const PIPELINE_STAGES = [
  'plan_and_propose',
  'resolve_catalog',
  'validate_and_fit',
  'fill_gaps',
  'assemble_response',
] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const METRIC_PROVIDERS = ['gemini', 'deezer', 'itunes'] as const;
export type MetricProvider = (typeof METRIC_PROVIDERS)[number];

export const STAGE_OUTCOMES = ['success', 'degraded', 'error', 'skipped'] as const;
export type StageOutcome = (typeof STAGE_OUTCOMES)[number];

export const PROVIDER_OUTCOMES = ['success', 'degraded', 'error'] as const;
export type ProviderOutcome = (typeof PROVIDER_OUTCOMES)[number];

export const DEGRADATION_REASONS = [
  'quota',
  'rate_limited',
  'timeout',
  'no_match',
  'not_found',
  'invalid_proposal',
  'invalid_output',
  'unavailable',
  'http_error',
  'network_error',
  'cooldown_active',
  'budget_exhausted',
  'explicit_filtered',
] as const;
export type DegradationReason = (typeof DEGRADATION_REASONS)[number];

export interface RecordStageMetricInput {
  stage: PipelineStage;
  outcome: StageOutcome;
  durationMs: number;
}

export interface RecordProviderCallMetricInput {
  stage: PipelineStage;
  provider: MetricProvider;
  outcome: ProviderOutcome;
  durationMs: number;
  reason?: DegradationReason;
}

export interface RecordDegradationMetricInput {
  stage: PipelineStage;
  provider: MetricProvider;
  reason: DegradationReason;
  count?: number;
}

export interface StageMetricSeries {
  stage: PipelineStage;
  outcome: StageOutcome;
  count: number;
  totalDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
}

export interface ProviderMetricSeries {
  stage: PipelineStage;
  provider: MetricProvider;
  outcome: ProviderOutcome;
  reason: DegradationReason | null;
  count: number;
  totalDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
}

export interface DegradationMetricSeries {
  stage: PipelineStage;
  provider: MetricProvider;
  reason: DegradationReason;
  count: number;
}

export interface PipelineMetricsSnapshot {
  stages: StageMetricSeries[];
  providers: ProviderMetricSeries[];
  degradations: DegradationMetricSeries[];
}

export interface PipelineMetricsRecorder {
  recordStage(input: RecordStageMetricInput): void;
  recordProviderCall(input: RecordProviderCallMetricInput): void;
  recordDegradation(input: RecordDegradationMetricInput): void;
  snapshot(): PipelineMetricsSnapshot;
  reset(): void;
}

@Injectable()
export class PipelineMetricsRegistry implements PipelineMetricsRecorder { ... }
```

### Códigos de error y contrato HTTP

No se añaden, eliminan ni modifican códigos de error, DTOs HTTP ni `openapi/openapi.json`.

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes) y restauran spies/timers en `afterEach`.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/common/structured-log.spec.ts` (**CA-1, CA-2**): verifica `stripQueryFromUrl` (query strings, fragmentos, múltiples `?`, fallback), `runWithRequestContext` / `getRequestId` en cadenas asíncronas concurrentes, y `formatStructuredLog` (descarta propiedades fuera de la lista permitida, normaliza `durationMs`, adjunta `requestId` del contexto).
  - `src/common/request-id.middleware.spec.ts` (**CA-1, CA-2**): verifica que el log emitido en `finish` usa ruta sin query (`path: '/playlists/generate'` cuando `originalUrl` contiene `?secret=MARKER_QUERY`), incluye `requestId`, `method`, `status`, `durationMs`, y propaga `requestId` en `AsyncLocalStorage` durante `next()`.
  - `src/common/http-exception.filter.spec.ts` (**CA-1, CA-2**): actualiza y amplía los casos de `isProduction: true` vs `isProduction: false` verificando que en producción ningún marcador en `exception.message` o `exception.stack` aparece en el log `5xx`, manteniendo `requestId`, `code`, `status`, `path` sin query y `errorName`.
  - `src/catalog/catalog.service.spec.ts` y `src/catalog/itunes.client.spec.ts` (**CA-1, CA-2, CA-3, CA-4**):
    - Verifican que ante errores de Deezer (incluyendo `API_ERROR` con mensaje externo sintético), errores de matcher y errores/timeouts/429 de iTunes, los logs `warn` son JSON estructurado con `requestId` (cuando hay contexto activo), `stage: 'resolve_catalog'`, `provider` y `code`, sin filtrar `artist`, `title` ni mensajes externos.
    - Verifican el registro en `PipelineMetricsRegistry` de llamadas `deezer` e `itunes` para éxito, `rate_limited`, `timeout`, `not_found`, `no_match`, `budget_exhausted` y `cooldown_active`.
  - `src/common/pipeline-metrics.spec.ts` (**CA-3, CA-4**): verifica agregación de tiempos (`count`, `totalDurationMs`, `minDurationMs`, `maxDurationMs`), contadores de degradación, `reset()`, aislamiento del `snapshot()` (copia defensiva) y rechazo en runtime de valores fuera de los enums cerrados.
  - `src/agent/nodes/resolve-catalog.node.spec.ts`, `src/agent/nodes/fill-gaps.node.spec.ts` y `src/agent/playlist.graph.spec.ts` (**CA-1, CA-3, CA-4**): verifican logs estructurados sin texto libre y registro completo de las 5 etapas + proveedor `gemini` ante éxito, cuota (`quota`), falta de match (`no_match` / `not_found`), timeout (`timeout`) y presupuesto agotado (`budget_exhausted`).
- **E2E (`test/observability.e2e-spec.ts` — CA-1..CA-5):**
  - Levanta `AppModule` offline con `NODE_ENV: 'production'` y dobles locales para `LLM_PROVIDER_TOKEN`, `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN`, espiando `Logger.prototype.log`, `Logger.prototype.warn` y `Logger.prototype.error`.
  - **Sanitización y correlación (`#115`):** envía `POST /playlists/generate?token=QUERY_MARKER_999&user=LEAK_ME` con `X-Request-Id: trace-obs-115`, prompt con `PROMPT_MARKER_115`, propuestas con `ARTIST_MARKER_115` / `TITLE_MARKER_115`, y errores de Deezer/iTunes que contienen `DEEZER_UPSTREAM_MARKER` / `ITUNES_UPSTREAM_MARKER`, más un caso `500` con `INTERNAL_SECRET_MARKER`. Verifica que:
    1. ninguno de los marcadores sintéticos aparece en la serialización de todos los logs capturados;
    2. cada log JSON emitido contiene `requestId: 'trace-obs-115'` y `path` limpio (`'/playlists/generate'`).
  - **Métricas operativas (`#118`):** inspecciona `app.get(PipelineMetricsRegistry).snapshot()` tras simular éxito, cuota (`LLM_QUOTA_EXCEEDED` y Deezer/iTunes `429`), falta de match (`no_match` / `not_found`) y timeout (`timeout` / `budget_exhausted`), comprobando:
    1. contadores y tiempos presentes para etapas y proveedores esperados;
    2. `JSON.stringify(snapshot)` no contiene prompts, artistas, títulos, `requestId`, `deezerTrackId` ni `isrc`;
    3. la respuesta HTTP `200 OK` no incluye métricas operativas internas ni altera el contrato de `GeneratePlaylistResponseDto`.
