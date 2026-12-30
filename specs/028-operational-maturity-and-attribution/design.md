# Design — 028-operational-maturity-and-attribution

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/014-assemble-response/` y memorias relevantes de Engram para que Tester, Implementador y Evaluador dispongan de todo lo necesario sin depender de Engram:

- **Stack y reglas del repo:** Node.js 22+ (soporta `AbortSignal.any`), NestJS v11 CommonJS, TypeScript estricto (`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`), alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Vitest v4 + SWC. Nunca leer `process.env` fuera de `src/config/`. Nunca hacer llamadas de red reales en tests (bloquear `globalThis.fetch` y restaurar con `vi.restoreAllMocks()`).
- **Módulos globales existentes:** `AppConfigModule` (`src/config/config.module.ts`) y `ObservabilityModule` (`src/common/observability.module.ts`) son `@Global()` y se importan en `AppModule`. `HealthModule` no debe importar `PlaylistsModule` (evita acoplar healthchecks al grafo/catálogo).
- **Regla estricta de OpenAPI en E2E:** `test/app.e2e-spec.ts` compara `openapi/openapi.json` contra `buildOpenApiDocument(app)` con igualdad profunda (`expect(exportedDocument).toEqual(liveDocument)`). Por eso, cualquier cambio a `ERROR_CODES` (referenciado por `ErrorDetailDto`), endpoints o decoradores Swagger debe ir acompañado de `pnpm openapi:export` en la **misma tarea** para que `pnpm test:e2e` pase en cada commit.
- **Cancelación en LangGraph:** al abortar un `AbortSignal` dentro de `PlaylistGraphRunner` / `runPlaylistGraphWithDeadline`, la carrera puede rechazar con `DOMException('AbortError')` o con `DomainException('REQUEST_TIMEOUT', ..., 504)`. `PlaylistsService` debe inspeccionar si el aborto provino del drenaje de apagado antes de dejar escapar `AbortError`.
- **Revisión de la Decisión 2A de `specs/014-assemble-response/`:** en la spec 014, `resolveFinalAttribution` consultaba `state.attribution.providers.includes('itunes') || state.attribution.itunes !== undefined` únicamente porque `ResolvedCatalogTrack` no registraba el origen de `coverUrl`. Con `coverSource` por pista (#123), esta spec reemplaza esa heurística de lote por inspección exacta de las pistas sobrevivientes.

## Decisiones de diseño

1. **Coordinador de ciclo de vida desacoplado en `src/common/shutdown.service.ts` (`AppShutdownService`) exportado por `ObservabilityModule`:**
   - Centraliza el estado de apagado/readiness (`isShuttingDown`, `isReady`, `inFlight`, `abortSignal`) e implementa `BeforeApplicationShutdown` (`async beforeApplicationShutdown(signal?: string): Promise<void>`).
   - *Por qué:* `ObservabilityModule` ya es `@Global()` en `AppModule`, de modo que `HealthController`, `GenerationLimiterService` y `PlaylistsService` pueden inyectarlo (con `@Optional()` para no romper instanciaciones unitarias directas sin DI) sin crear dependencias circulares ni acoplar `HealthModule` con `PlaylistsModule`.
   - `app.enableShutdownHooks()` se invoca en `src/main.ts` (no en `configureApp`) para evitar registrar listeners repetidos de `SIGTERM`/`SIGINT` sobre `process` en tests E2E; en tests, `await app.close()` dispara igualmente `beforeApplicationShutdown`.

2. **Semántica de drenaje en dos fases dentro de `beforeApplicationShutdown`:**
   - Al entrar en `beforeApplicationShutdown`:
     1. Marca `shuttingDown = true` de inmediato (readiness cae a `503`, nuevas generaciones rechazan con `503`).
     2. Si `inFlight === 0`, loguea `shutdown_drain_completed` (`outcome: 'idle'`) y retorna de inmediato.
     3. Si `inFlight > 0`, espera hasta que `inFlight` llegue a `0` o venza `config.shutdownDrainTimeoutMs`.
     4. Si drena a tiempo: limpia el timer, loguea `shutdown_drain_completed` (`outcome: 'drained'`) y retorna.
     5. Si vence el plazo: dispara `this.abortController.abort(new DOMException('Application shutting down', 'AbortError'))`, loguea `shutdown_drain_timeout` (`remainingInFlight`), aguarda de forma acotada a que los `finally` de las generaciones activas liberen sus permisos (espera `inFlight === 0` acotada a un margen breve de settle, ej. `50 ms`, con timer limpiado en `finally`) y retorna para que NestJS complete el cierre sin colgarse.
   - *Por qué:* Durante el drenaje las peticiones ya aceptadas deben poder terminar con `200 OK`; la señal de cancelación solo se dispara al agotarse el plazo configurado.

3. **Separación de liveness (`GET /health`) y readiness (`GET /health/ready`) + código `SERVICE_UNAVAILABLE`:**
   - `GET /health` mantiene intacto su contrato `200 OK` (`HealthResponseDto`: `{ status: 'ok', version, uptimeSec }`) incluso durante drenaje/apagado.
   - `GET /health/ready` retorna `200 OK` (`ReadinessResponseDto`: `{ status: 'ready', version, uptimeSec }`) cuando `shutdown?.isReady ?? true` es `true`, y lanza `new DomainException('SERVICE_UNAVAILABLE', 'Service is shutting down', HttpStatus.SERVICE_UNAVAILABLE)` cuando está drenando/apagándose.
   - Se agrega `'SERVICE_UNAVAILABLE'` a `ERROR_CODES` en `src/common/errors.ts` para distinguir rechazo por apagado de `CAPACITY_EXCEEDED` (saturación de concurrencia) y alinear `GET /health/ready` y `POST /playlists/generate` con `HttpExceptionFilter` (`ErrorEnvelope`).
   - Ambos endpoints heredan `@SkipThrottle()` del controlador y nunca llaman a Gemini, Deezer ni iTunes.

4. **`coverSource?: CoverSource` interno en `ResolvedCatalogTrack` y atribución final estricta (#123):**
   - Se agrega `COVER_SOURCES = ['deezer', 'itunes', 'none'] as const` y `type CoverSource = (typeof COVER_SOURCES)[number]` en `src/catalog/catalog.types.ts`, más `coverSource?: CoverSource` en `ResolvedCatalogTrack`.
   - Es opcional en el tipo para mantener compatibilidad con `PlaylistTrackDto implements ResolvedCatalogTrack` y fixtures unitarios existentes, pero `CatalogService` siempre lo pobla (`'deezer'` si Deezer trajo `coverUrl`, `'none'` si no, y `'itunes'` cuando `completeTrack` rellena un `coverUrl` previamente `null`).
   - `resolveFinalAttribution(attribution, tracks)` calcula:
     ```ts
     const usedItunes = tracks.some(
       (track) => track.previewSource === 'itunes' || track.coverSource === 'itunes',
     );
     ```
     y devuelve `providers: ['deezer', 'itunes']` + `itunes: attribution.itunes ?? ITUNES_ATTRIBUTION` solo si `usedItunes` es `true`; de lo contrario `providers: ['deezer']` sin clave `itunes`.
   - En `assembleResponse`: primero se calcula `resolveFinalAttribution(state.attribution, state.validatedTracks)` usando las pistas con `coverSource`, y al mapear `finalPlaylist.tracks` se omite `coverSource` (`const { coverSource: _coverSource, ...publicTrack } = track`) para preservar sin cambios el contrato JSON público v1.0.0.
   - `finalPlaylist.metrics.fallbackUsedCount` sigue leyendo `state.metrics.fallbackUsedCount`, conservando la visibilidad de actividad de fallback del lote por separado de la atribución final.

## Contratos e interfaces

### 1. Configuración (`src/config/env.schema.ts`, `src/config/app-config.service.ts`, `.env.example`)

- Nuevo campo en `envSchema`:
  ```ts
  SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(15000),
  ```
- Nuevo getter en `AppConfigService`:
  ```ts
  get shutdownDrainTimeoutMs(): number {
    return this.env.SHUTDOWN_DRAIN_TIMEOUT_MS;
  }
  ```
- En `.env.example`:
  ```env
  # Tiempo máximo de drenaje de generaciones activas durante el apagado en milisegundos (100 a 120000).
  SHUTDOWN_DRAIN_TIMEOUT_MS=15000
  ```

### 2. Errores y coordinador de apagado (`src/common/errors.ts`, `src/common/shutdown.service.ts`, `src/common/observability.module.ts`, `src/common/index.ts`)

- `src/common/errors.ts`: agrega `'SERVICE_UNAVAILABLE'` a `ERROR_CODES`.
- `src/common/shutdown.service.ts`:
  ```ts
  export const SHUTDOWN_DRAIN_SETTLE_MS = 50;

  @Injectable()
  export class AppShutdownService implements BeforeApplicationShutdown {
    constructor(@Inject(AppConfigService) private readonly config: AppConfigService);

    get isShuttingDown(): boolean;
    get isReady(): boolean;
    get inFlight(): number;
    get drainTimeoutMs(): number;
    get abortSignal(): AbortSignal;

    /**
     * Registra una operación en curso para el drenaje.
     * Retorna null si el servicio ya está en apagado; si se adquiere, retorna
     * un callback idempotente de liberación.
     */
    beginOperation(): (() => void) | null;

    /**
     * Inicia (de forma idempotente) el drenaje acotado y espera a que inFlight llegue a 0
     * o venza drainTimeoutMs, abortando abortSignal al vencer el plazo.
     */
    beginShutdown(signal?: string): Promise<void>;

    beforeApplicationShutdown(signal?: string): Promise<void>;
  }
  ```
- `ObservabilityModule` provee y exporta `AppShutdownService`.
- `src/common/index.ts` re-exporta `AppShutdownService` y `SHUTDOWN_DRAIN_SETTLE_MS`.
- `src/main.ts` invoca `app.enableShutdownHooks()` después de `configureApp(app, config)`.

### 3. Health / Readiness (`src/health/health.dto.ts`, `src/health/health.controller.ts`, `src/health/index.ts`)

- `src/health/health.dto.ts`:
  ```ts
  export class ReadinessResponseDto {
    @ApiProperty({ example: 'ready', enum: ['ready'] })
    status!: 'ready';

    @ApiProperty({ example: '1.0.0' })
    version!: string;

    @ApiProperty({ example: 42, description: 'Process uptime in whole seconds' })
    uptimeSec!: number;
  }
  ```
- `src/health/health.controller.ts`:
  - Constructor: `constructor(@Optional() @Inject(AppShutdownService) private readonly shutdown?: AppShutdownService) {}`
  - `GET /health`: sin cambios (`200 OK`, `HealthResponseDto`).
  - `GET /health/ready`:
    - Decoradores Swagger: `@ApiOperation({ summary: 'Service readiness probe for accepting traffic' })`, `@ApiOkResponse({ type: ReadinessResponseDto })`, `@ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, description: 'Service is shutting down and not accepting new traffic' })`.
    - Si `this.shutdown?.isShuttingDown`, lanza `new DomainException('SERVICE_UNAVAILABLE', 'Service is shutting down', HttpStatus.SERVICE_UNAVAILABLE)`.
    - En caso contrario retorna `{ status: 'ready', version: this.version, uptimeSec: Math.floor(process.uptime()) }`.
- `src/health/index.ts`: exporta `ReadinessResponseDto`.

### 4. Integración en Playlists (`src/playlists/generation-limiter.service.ts`, `src/playlists/playlists.service.ts`, `src/playlists/playlists.controller.ts`)

- `GenerationLimiterService`:
  - Inyecta `@Optional() @Inject(AppShutdownService) private readonly shutdown?: AppShutdownService`.
  - En `tryAcquire()`:
    - Si `this.shutdown?.isShuttingDown` o `this.active >= this.maxConcurrent`, retorna `null`.
    - Si `this.shutdown` está presente, llama `const releaseShutdown = this.shutdown.beginOperation()`; si retorna `null`, retorna `null`.
    - Incrementa `this.active += 1` y retorna callback idempotente que decrementa `this.active -= 1` y ejecuta `releaseShutdown?.()`.
- `PlaylistsService`:
  - Inyecta `@Optional() @Inject(AppShutdownService) private readonly shutdown?: AppShutdownService`.
  - En `generate(dto, options)`:
    1. Si `this.shutdown?.isShuttingDown`, lanza `new DomainException('SERVICE_UNAVAILABLE', 'Service is shutting down and not accepting new playlist generations', HttpStatus.SERVICE_UNAVAILABLE)`.
    2. Si `signal?.aborted`, lanza `clientDisconnected()`.
    3. `const release = this.generationLimiter.tryAcquire();` (si `null`: si `this.shutdown?.isShuttingDown` lanza `SERVICE_UNAVAILABLE` 503; si no, `CAPACITY_EXCEEDED` 503).
    4. Combina `signal` y `this.shutdown?.abortSignal` con `AbortSignal.any([signal, shutdownSignal])` cuando ambos existen (o el disponible).
    5. Ejecuta `runWithTimeoutAndCancellation(dto.prompt, effectiveSignal)` dentro de `try { ... } catch (error) { if (this.shutdown?.abortSignal.aborted && !signal?.aborted) throw new DomainException('SERVICE_UNAVAILABLE', 'Playlist generation cancelled due to application shutdown', HttpStatus.SERVICE_UNAVAILABLE); throw error; } finally { release(); }`.
- `PlaylistsController`:
  - En `@ApiServiceUnavailableResponse` de `POST /playlists/generate`, agregar ejemplo `serviceShuttingDown` con `code: 'SERVICE_UNAVAILABLE'` y actualizar la descripción para mencionar apagado/drenaje.
  - Regenerar `openapi/openapi.json` con `pnpm openapi:export`.

### 5. Catálogo y atribución final (`src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/agent/nodes/assemble-response.node.ts`)

- `src/catalog/catalog.types.ts`:
  ```ts
  export const COVER_SOURCES = ['deezer', 'itunes', 'none'] as const;
  export type CoverSource = (typeof COVER_SOURCES)[number];
  ```
  En `ResolvedCatalogTrack`: agregar `coverSource?: CoverSource;`.
- `src/catalog/catalog.service.ts`:
  - En `searchDeezer`: normaliza `coverUrl = normalizeUrl(track.coverUrl)` y asigna `coverSource: coverUrl ? 'deezer' : 'none'`.
  - En `completeTrack`: después de `track.coverUrl ??= normalizeUrl(fallback.coverUrl);`, si `!coverUrl && track.coverUrl`, asigna `track.coverSource = 'itunes'`.
- `src/agent/nodes/assemble-response.node.ts`:
  - `resolveFinalAttribution(attribution: CatalogAttribution, tracks: readonly ResolvedCatalogTrack[]): CatalogAttribution`:
    - `usedItunes = tracks.some((track) => track.previewSource === 'itunes' || track.coverSource === 'itunes')`.
    - Retorna `{ providers: usedItunes ? [...CATALOG_PROVIDERS] : ['deezer'], deezer: DEEZER_ATTRIBUTION, ...(usedItunes ? { itunes: attribution.itunes ?? ITUNES_ATTRIBUTION } : {}) }`.
  - `assembleResponse`:
    - Calcula `attribution = resolveFinalAttribution(state.attribution, state.validatedTracks)`.
    - Construye `tracks = state.validatedTracks.map(({ coverSource: _coverSource, ...track }) => ({ ...track, isrc: normalizeIsrc(track.isrc) }))`.
    - Mantiene `metrics.fallbackUsedCount = nonNegativeInteger(state.metrics.fallbackUsedCount)`.

### Códigos de error

| Origen | Condición | `DomainException.code` | HTTP Status |
| --- | --- | :-: | :-: |
| `HealthController.getReadiness` | `shutdown.isShuttingDown === true` | `SERVICE_UNAVAILABLE` | `503` |
| `PlaylistsService.generate` | Nueva petición recibida durante apagado/drenaje | `SERVICE_UNAVAILABLE` | `503` |
| `PlaylistsService.generate` | Generación en curso cancelada al vencer `SHUTDOWN_DRAIN_TIMEOUT_MS` (cliente conectado) | `SERVICE_UNAVAILABLE` | `503` |

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer o iTunes) y con `globalThis.fetch` bloqueado/verificado en `afterEach(() => vi.restoreAllMocks())`.

### Unitarios (`src/**/*.spec.ts`)

- **`src/catalog/catalog.service.spec.ts` (CA-4):**
  - Pista resuelta por Deezer con portada y preview → `coverSource: 'deezer'`, `previewSource: 'deezer'`.
  - Pista sin portada ni preview en Deezer y sin fallback → `coverSource: 'none'`, `previewSource: 'none'`.
  - Fallback iTunes solo en portada (Deezer ya tenía preview) → `coverSource: 'itunes'`, `previewSource: 'deezer'`, `fallbackUsedCount: 1`.
  - Fallback iTunes solo en preview (Deezer ya tenía portada) → `previewSource: 'itunes'`, `coverSource: 'deezer'`, `fallbackUsedCount: 1`.
  - Fallback iTunes filtrado por `allowExplicit: false` o degradado (429/timeout) → `coverSource` y `previewSource` intactos, `fallbackUsedCount: 0`.
- **`src/agent/nodes/assemble-response.node.spec.ts` (CA-5):**
  - iTunes solo en portada (`coverSource: 'itunes'`, `previewSource: 'deezer'`) → incluye `'itunes'` y `ITUNES_ATTRIBUTION`, y `finalPlaylist.tracks` no expone `coverSource`.
  - iTunes solo en preview (`previewSource: 'itunes'`, `coverSource: 'deezer'`) → incluye `'itunes'` y `ITUNES_ATTRIBUTION`.
  - iTunes solo en pista descartada (`state.attribution` contiene `'itunes'` y `state.metrics.fallbackUsedCount === 1`, pero `validatedTracks` solo tiene pistas Deezer) → `finalPlaylist.attribution` es solo `{ providers: ['deezer'], deezer: DEEZER_ATTRIBUTION }` (sin clave `itunes`) mientras `finalPlaylist.metrics.fallbackUsedCount === 1`.
  - Actualiza los tests heredados de spec 014 que antes esperaban que `state.attribution` forzara `itunes` sin rastro en `tracks`.
- **`src/config/env.schema.spec.ts` (CA-1):**
  - Default `SHUTDOWN_DRAIN_TIMEOUT_MS: 15000`, parseo válido en extremos (`100`, `120000`), rechazo fuera de rango (`99`, `120001`, decimal, texto) y getter `AppConfigService.shutdownDrainTimeoutMs`.
- **`src/common/shutdown.service.spec.ts` (CA-1, CA-3):**
  - Apagado en reposo (`inFlight === 0`) resuelve inmediato y marca `isShuttingDown === true`, `isReady === false`.
  - Apagado con operación activa que finaliza antes del timeout resuelve apenas libera y NO aborta `abortSignal`.
  - Apagado con operación activa colgada vence al alcanzar `shutdownDrainTimeoutMs`, aborta `abortSignal` y finaliza dentro del plazo acotado.
  - Idempotencia de `beginShutdown` y del callback `release()` de `beginOperation()`; rechazo (`null`) de nuevas operaciones durante drenaje.
- **`src/health/health.controller.spec.ts` (CA-2):**
  - `GET /health` devuelve `200`-equivalent `{ status: 'ok', version, uptimeSec }` tanto en operación normal como durante apagado.
  - `GET /health/ready` devuelve `{ status: 'ready', version, uptimeSec }` cuando `isReady === true` y lanza `DomainException('SERVICE_UNAVAILABLE', ..., 503)` cuando `isShuttingDown === true`.
- **`src/playlists/generation-limiter.service.spec.ts` y `src/playlists/playlists.service.spec.ts` (CA-3):**
  - `GenerationLimiterService.tryAcquire()` retorna `null` durante apagado y coordina `inFlight` con `AppShutdownService`.
  - `PlaylistsService.generate()` rechaza nuevas peticiones durante apagado con `503 SERVICE_UNAVAILABLE` sin invocar al grafo; permite terminar en curso antes del timeout; cancela con `503 SERVICE_UNAVAILABLE` al vencer el drenaje y libera el permiso (`inFlight === 0`).

### E2E (`test/*.e2e-spec.ts`)

- **`test/app.e2e-spec.ts` (CA-2, CA-3):**
  - `GET /health/ready` retorna `200 OK` (`{ status: 'ready', version, uptimeSec }`) en operación normal y queda verificado en el snapshot de `openapi/openapi.json` (incluyendo `503 SERVICE_UNAVAILABLE` en `/health/ready` y `/playlists/generate`).
  - Simulación de cierre con app aislada (`SHUTDOWN_DRAIN_TIMEOUT_MS` corto, ej. `150 ms`):
    1. Con una generación en curso que completa antes del plazo: `app.close()` cambia `/health/ready` a `503`, mantiene `/health` en `200`, rechaza una segunda generación con `503 SERVICE_UNAVAILABLE`, deja terminar la primera en `200 OK` y libera `GenerationLimiterService.inFlight === 0`.
    2. Con una generación colgada que excede `SHUTDOWN_DRAIN_TIMEOUT_MS`: `app.close()` cancela la generación en curso, libera `GenerationLimiterService.inFlight === 0` y cierra en plazo acotado.
- **`test/playlists.e2e-spec.ts` (CA-4, CA-5):**
  - Flujo offline completo probando:
    1. iTunes solo en portada (Deezer con preview, sin cover) → `attribution.providers` incluye `'itunes'` con `notice: 'provided courtesy of iTunes'`, `metrics.fallbackUsedCount >= 1`, pista sin campo `coverSource`.
    2. iTunes solo en preview (Deezer con cover, sin preview) → `attribution.providers` incluye `'itunes'` con `notice: 'provided courtesy of iTunes'`.
    3. iTunes solo en una pista que luego se descarta (p. ej. por artista excluido o recorte por `targetTrackCount`) → `attribution` contiene únicamente `deezer` (sin `itunes`), mientras `metrics.fallbackUsedCount >= 1`.

### Mocks / Fakes

- Solo se mockean fronteras externas (`LlmProvider` / `GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DeezerClient` / `DEEZER_FETCH_TOKEN`, `ItunesClient` / `ITUNES_FETCH_TOKEN`, y `PlaylistGraphRunner` en `test/app.e2e-spec.ts`). El ciclo de vida NestJS (`app.close()`), `AppShutdownService`, `GenerationLimiterService`, `HealthController`, `CatalogService`, `validate_and_fit` y `assemble_response` se ejecutan reales.
