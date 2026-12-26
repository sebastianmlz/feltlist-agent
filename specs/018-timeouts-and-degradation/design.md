# Design — 018-timeouts-and-degradation

## Decisiones de diseño

1. **Presupuesto total por request (`REQUEST_TIMEOUT_MS`, default `25000` ms) y código `REQUEST_TIMEOUT` (`504`):**
   - `HTTP_TIMEOUT_MS` (default `8000` ms) acota cada llamada individual a Gemini, Deezer o iTunes, pero un request completo ejecuta hasta 2 llamadas LLM + 2 lotes de catálogo + fallbacks de iTunes. Se introduce `REQUEST_TIMEOUT_MS` (`1000..120000`, default `25000` ms) para fijar un techo end-to-end por debajo de los timeouts típicos de proxies (30 s).
   - Se agrega `'REQUEST_TIMEOUT'` a `ERROR_CODES` (`src/common/errors.ts`) para distinguir inequívocamente el agotamiento del presupuesto global del request (`504 REQUEST_TIMEOUT`) de un timeout individual de Gemini (`504 LLM_UNAVAILABLE`) o caída del catálogo (`503 CATALOG_UNAVAILABLE`). Al cambiar el enum de `ErrorDetailDto`, se actualiza la descripción de `@ApiGatewayTimeoutResponse` en `PlaylistsController` a `'Request or upstream timed out'` y se regenera `openapi/openapi.json` ejecutando `pnpm openapi:export` (nunca editar a mano).
2. **Cancelación compartida vía `AbortSignal` y manejo de la carrera con LangGraph (contexto Engram #269):**
   - **Contexto crítico de arquitectura:** cuando se pasa un `AbortSignal` a `graph.invoke(input, { signal })` y la señal dispara a mitad de un nodo, el runtime Pregel de LangGraph y `GeminiLlmProvider.invokeWithTimeout` compiten sobre la misma señal, por lo que `graph.invoke` puede rechazar con un `AbortError` nativo (`error.name === 'AbortError'`) en lugar del `DomainException` del nodo.
   - `PlaylistsService.generate(dto)` inyecta `AppConfigService` (global vía `AppConfigModule`), calcula `deadlineAtMs = Date.now() + this.config.requestTimeoutMs`, crea un `AbortController` con `setTimeout(() => { timedOut = true; controller.abort(); }, this.config.requestTimeoutMs)` y ejecuta `this.graphRunner.run(dto.prompt, { signal: controller.signal, deadlineAtMs })` en carrera contra el aborto del controlador (garantizando respuesta inmediata incluso si un mock o promesa downstream ignora `signal`, y neutralizando rechazos tardíos de la promesa perdedora para evitar `UnhandledPromiseRejection`).
   - En `PlaylistsService.generate`, si `timedOut === true` al capturar cualquier error (o al disparar el timer), lanza `new DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', HttpStatus.GATEWAY_TIMEOUT)`. Si `timedOut === false`, propaga el error original intacto (preservando `LLM_UNAVAILABLE` 504, `CATALOG_UNAVAILABLE` 503, `INSUFFICIENT_TRACKS` 422, etc.).
   - En `PlaylistGraphRunner.run(prompt, options)`, si `options?.signal?.aborted` es `true` o si `graph.invoke` rechaza con un `AbortError` nativo (que no es `DomainException`), lo traduce a `new DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', HttpStatus.GATEWAY_TIMEOUT)`. Así el contrato de `PlaylistGraphRunner` también es seguro si se invoca fuera de `PlaylistsService`.
3. **Semáforo global de proceso para Deezer (`AsyncSemaphore`) en `src/catalog/concurrency.ts`:**
   - Actualmente `CatalogService.resolveBatch` limita concurrencia por lote (`mapWithConcurrency`), pero `N` usuarios simultáneos multiplican las peticiones a Deezer (`N × CATALOG_CONCURRENCY`).
   - Se implementa `AsyncSemaphore` en `src/catalog/concurrency.ts` (exportado en `src/catalog/index.ts`) con cola FIFO, `acquire(signal?: AbortSignal)` y `run<T>(fn, signal?: AbortSignal)`.
   - `DeezerClient` (singleton NestJS en `CatalogModule`) posee una instancia de `AsyncSemaphore(this.config.catalogConcurrency)` y envuelve la ejecución de `fetch` + lectura de `response.json()` dentro de `this.semaphore.run(..., controller.signal)`.
   - El `AbortController` interno de `DeezerClient.searchTracks` combina el timer `timeoutMs` local con `options.signal` (limpiando ambos en `finally`). De este modo:
     - Múltiples requests HTTP concurrentes comparten estrictamente el tope global `CATALOG_CONCURRENCY`.
     - Si una llamada expira por `timeoutMs` o por `options.signal` mientras espera turno en el semáforo, abandona la cola inmediatamente sin consumir ni fugar un slot.
     - Si `options.signal?.aborted` es `true` al fallar/abortar `searchTracks`, `DeezerClient` lanza `AbortError` (o `CatalogService` detecta `options.signal?.aborted`) para distinguirlo de un timeout individual de Deezer (`DeezerClientError('TIMEOUT')`).
4. **Propagación de `AbortSignal`, presupuesto restante (`deadlineAtMs`) y degradación parcial en catálogo y grafo:**
   - `DeezerSearchOptions`, `ItunesSearchOptions` y `CatalogResolveOptions` incorporan `signal?: AbortSignal`; además `CatalogResolveOptions` incorpora `deadlineAtMs?: number` (timestamp epoch ms) y `PlaylistGraphRunOptions` incorpora `deadlineAtMs?: number`, propagado a los nodos del grafo mediante `config.configurable.deadlineAtMs` (evitando modificar `PlaylistGraphState` y preservando todas las fixtures de estado existentes).
   - **Nota crítica para tests de tipos (contexto Engram #256):** `src/catalog/concurrency.spec.ts` contiene un bloque `describe('catalog.types')` con aserción exacta `expectTypeOf<CatalogResolveOptions>().toEqualTypeOf<{ ... }>()`. Al añadir `signal?: AbortSignal` y `deadlineAtMs?: number` a `CatalogResolveOptions`, **debe** actualizarse esa aserción en `src/catalog/concurrency.spec.ts` en la misma tarea para no romper `pnpm typecheck`.
   - `ItunesClient.findFallback`: si `options.signal?.aborted` es `true` antes de llamar a `reserveRequest()`, retorna `null` inmediatamente sin consumir cuota de la ventana de 20 req/min. Dentro de `search()`, enlaza `options.signal` con el `AbortController` del timer `timeoutMs` (limpiando listener y timer en `finally`); ante timeout o aborto loguea warning y devuelve `null` (degradación silenciosa).
   - `CatalogService.resolveBatch`:
     - Propaga `options.signal` hacia `deezerOptions` e `itunesOptions` sin mutar el objeto `options` de entrada, y pasa `{ signal: options.signal }` a `mapWithConcurrency`.
     - Si `options.signal?.aborted` ocurre antes o durante las búsquedas de Deezer o antes/durante iTunes, detiene el scheduling de nuevos ítems y lanza `DOMException('Aborted', 'AbortError')` (nunca enmascara el aborto global como `503 CATALOG_UNAVAILABLE`).
     - Antes de iniciar la fase opcional de fallback de iTunes, si `options.deadlineAtMs !== undefined`:
       - Calcula `remainingMs = options.deadlineAtMs - Date.now()`.
       - Si `remainingMs < CATALOG_MIN_ITUNES_BUDGET_MS` (`1000` ms), omite por completo el fallback de iTunes (logueando warning) y devuelve las pistas ya resueltas por Deezer con `previewSource: 'none'` donde falte preview.
       - Si `remainingMs >= CATALOG_MIN_ITUNES_BUDGET_MS`, acota `itunesOptions.timeoutMs` a `Math.min(configuredTimeout, remainingMs)` para que iTunes no sobrepase el deadline global.
     - Si `options.signal` **no** está abortado, un timeout individual de Deezer (`DeezerClientError('TIMEOUT')`) se registra como `{ proposal, reason: 'deezer_error' }` conservando el resto de pistas resueltas, y un timeout individual de iTunes devuelve `null` conservando la pista con `previewUrl: null, previewSource: 'none'`.
   - `createResolveCatalogNode` (`src/agent/nodes/resolve-catalog.node.ts`): recibe `(state, config)` y reenvía `signal: config?.signal` y `deadlineAtMs` (leído de `config?.configurable?.deadlineAtMs` cuando es número finito) en `batchOptions`. Si `config?.signal?.aborted`, deja propagar el error en lugar de absorberlo.
   - `createFillGapsNode` (`src/agent/nodes/fill-gaps.node.ts`): agrega `FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2_000` y opciones `now?: () => number` / `minRemainingBudgetMs?: number` en `FillGapsNodeOptions` (con `now` reenviado desde `compilePlaylistGraph`). Antes de invocar `llmProvider.generateStructured`, lee `deadlineAtMs` de `config?.configurable?.deadlineAtMs`; si `state.validatedTracks.length > 0 && deadlineAtMs !== undefined && deadlineAtMs - now() < minRemainingBudgetMs`, omite la 2.ª llamada al LLM, loguea warning y devuelve `{ retryCount: retryCount + 1, pendingProposals: [] }` (incrementando `retryCount` para cerrar el ciclo condicional sin gastar `llmCallsDelta`), permitiendo que el grafo ensamble HTTP `200` con las pistas de la primera pasada. Mantiene además su degradación ante `LLM_UNAVAILABLE` cuando `!signal?.aborted` y el re-lanzamiento cuando `signal?.aborted` es `true`.

## Contratos e interfaces

- **Módulos / archivos:**
  - `src/config/env.schema.ts`, `src/config/app-config.service.ts`, `.env.example`
  - `src/common/errors.ts`
  - `src/playlists/playlists.controller.ts`, `src/playlists/playlists.service.ts`, `openapi/openapi.json`
  - `src/catalog/concurrency.ts`, `src/catalog/deezer.types.ts`, `src/catalog/deezer.client.ts`, `src/catalog/itunes.types.ts`, `src/catalog/itunes.client.ts`, `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/catalog/index.ts`
  - `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/playlist.graph.ts`

- **Firmas exportadas / DTOs / Zod schemas:**

```ts
// src/config/env.schema.ts (adición en envSchema)
REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(25000),

// src/config/app-config.service.ts (getter adicional)
get requestTimeoutMs(): number;
```

```ts
// src/common/errors.ts (adición en ERROR_CODES)
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'LLM_QUOTA_EXCEEDED',
  'LLM_UNAVAILABLE',
  'CATALOG_UNAVAILABLE',
  'INSUFFICIENT_TRACKS',
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;
```

```ts
// src/catalog/concurrency.ts
export interface MapWithConcurrencyOptions {
  signal?: AbortSignal;
}

export function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  options?: MapWithConcurrencyOptions,
): Promise<R[]>;

export class AsyncSemaphore {
  constructor(limit: number);
  get limit(): number;
  get inFlight(): number;
  get queued(): number;
  acquire(signal?: AbortSignal): Promise<() => void>;
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}
```

Comportamiento contractual de `AsyncSemaphore`:
- `limit` se normaliza con `normalizeConcurrency(limit)` (`1..20`, default `5`).
- `acquire(signal?)`:
  - Si `signal?.aborted` es `true`, rechaza inmediatamente con `new DOMException('Aborted', 'AbortError')` sin modificar `inFlight` ni `queued`.
  - Si `inFlight < limit`, incrementa `inFlight` y resuelve con un `release()` idempotente.
  - Si `inFlight >= limit`, encola la espera en orden FIFO; si `signal` aborta antes de recibir turno, remueve la entrada de la cola, limpia el listener y rechaza con `AbortError`.
- `run(fn, signal?)`: adquiere un slot con `acquire(signal)`, ejecuta `fn()` y llama `release()` en `finally`.

```ts
// src/catalog/deezer.types.ts (campo adicional en DeezerSearchOptions)
export interface DeezerSearchOptions {
  limit?: number;
  timeoutMs?: number;
  /** Señal externa (p. ej. presupuesto global del request) para cancelar espera en cola o fetch. */
  signal?: AbortSignal;
}

// src/catalog/itunes.types.ts (campo adicional en ItunesSearchOptions)
export interface ItunesSearchOptions {
  limit?: number;
  timeoutMs?: number;
  matchOptions?: TrackMatchOptions;
  allowExplicit?: boolean;
  /** Señal externa (p. ej. presupuesto global del request) para abortar sin consumir cuota si ya venció. */
  signal?: AbortSignal;
}

// src/catalog/catalog.types.ts (constante y campos adicionales)
export const CATALOG_MIN_ITUNES_BUDGET_MS = 1_000;

export interface CatalogResolveOptions {
  concurrency?: number;
  deezerOptions?: DeezerSearchOptions;
  itunesOptions?: ItunesSearchOptions;
  matchOptions?: TrackMatchOptions;
  allowExplicit?: boolean;
  /** Señal externa propagada a Deezer, iTunes y al planificador del lote. */
  signal?: AbortSignal;
  /** Timestamp epoch (ms) del deadline global del request para omitir/acotar fallback opcional de iTunes. */
  deadlineAtMs?: number;
}

// src/agent/nodes/fill-gaps.node.ts (constante y opciones adicionales)
export const FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2_000;

export interface FillGapsNodeOptions {
  temperature?: number;
  timeoutMs?: number;
  now?: () => number;
  minRemainingBudgetMs?: number;
}

// src/agent/playlist.graph.ts (campo adicional en PlaylistGraphRunOptions)
export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
  deadlineAtMs?: number;
  callbacks?: RunnableConfig['callbacks'];
  tags?: string[];
  metadata?: Record<string, unknown>;
  runName?: string;
}
```

```ts
// src/playlists/playlists.service.ts
@Injectable()
export class PlaylistsService {
  constructor(
    @Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner,
    @Inject(AppConfigService) private readonly config: AppConfigService,
  ) {}

  async generate(dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto>;
}
```

Comportamiento contractual de `PlaylistsService.generate`:
- Crea un `AbortController` con timer de `this.config.requestTimeoutMs` ms (siempre limpiado en `finally`) y calcula `deadlineAtMs = Date.now() + this.config.requestTimeoutMs`.
- Invoca `this.graphRunner.run(dto.prompt, { signal: controller.signal, deadlineAtMs })`.
- Si el timer vence, aborta el controlador y rechaza con `DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', HttpStatus.GATEWAY_TIMEOUT)`.
- Si `graphRunner.run` falla antes del vencimiento, propaga el error original sin alterarlo.
- Si `finalPlaylist === null`, conserva `DomainException('INTERNAL_ERROR', 'Playlist generation did not produce a playlist', HttpStatus.INTERNAL_SERVER_ERROR)`.

- **Códigos de error:**
  - `REQUEST_TIMEOUT` (`504 Gateway Timeout`): vencimiento del presupuesto global `REQUEST_TIMEOUT_MS` o `AbortError` en `PlaylistGraphRunner.run`.
  - `LLM_UNAVAILABLE` (`504 Gateway Timeout` / `503 Service Unavailable`): preservado cuando falla/expira solo la llamada individual a Gemini antes del timeout global.
  - `CATALOG_UNAVAILABLE` (`503 Service Unavailable`): preservado cuando el 100% de las búsquedas de Deezer fallan por error/timeout individual (sin aborto global).

## Pruebas

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/config/env.schema.spec.ts` (cubre **CA-1**): default `REQUEST_TIMEOUT_MS: 25000`, parseo de override válido, rechazo de valores `< 1000`, `> 120000` o no enteros, y getter `AppConfigService.requestTimeoutMs`.
  - `src/playlists/playlists.controller.spec.ts` (cubre **CA-1**): mantiene verificación de metadata Swagger incluyendo `504` con `ErrorEnvelopeDto` y descripción actualizada.
  - `src/catalog/concurrency.spec.ts` (cubre **CA-1, CA-3, CA-4**):
    - Tests de `AsyncSemaphore`: límite máximo en vuelo con tareas concurrentes, orden FIFO, liberación idempotente de `release()`, liberación en error de `fn`, rechazo inmediato si `signal` ya está abortado, remoción de cola si `signal` aborta mientras espera turno sin fugar slots.
    - Tests de `mapWithConcurrency` con `{ signal }`: detiene scheduling al abortar y rechaza con `AbortError`.
    - Actualización de `expectTypeOf<CatalogResolveOptions>()` al incorporar `signal?: AbortSignal` (en T3).
  - `src/catalog/deezer.client.spec.ts` (cubre **CA-1, CA-3, CA-4**):
    - Límite global de concurrencia: múltiples llamadas concurrentes a `searchTracks` sobre la misma instancia de `DeezerClient` (simulando lotes paralelos) nunca superan `config.catalogConcurrency` peticiones `fetch` en vuelo.
    - Propagación de `options.signal`: aborto mientras espera en cola del semáforo y aborto en medio de `fetch`; limpieza de listeners/timers.
    - Timeout individual (`timeoutMs` / `httpTimeoutMs`) sigue lanzando `DeezerClientError('TIMEOUT')` y libera el slot del semáforo.
  - `src/catalog/itunes.client.spec.ts` (cubre **CA-1, CA-2, CA-4**):
    - `options.signal` ya abortado retorna `null` sin llamar `fetch` ni consumir cuota de la ventana de 20 req/min.
    - `options.signal` abortado durante `fetch` cancela el `fetch` y retorna `null` limpiando timers y listeners.
  - `src/catalog/catalog.service.spec.ts` (cubre **CA-1, CA-2, CA-4**):
    - Reenvío de `options.signal` a `deezerOptions.signal` e `itunesOptions.signal` sin mutar el objeto `options`.
    - Cuando `options.signal` aborta durante Deezer, propaga `AbortError` y **no** lanza `503 CATALOG_UNAVAILABLE` ni llama a iTunes.
    - Cuando solo parte de Deezer expira por `DeezerClientError('TIMEOUT')` o iTunes expira (retorna `null`) con señal no abortada, devuelve tracks válidos con degradación parcial (`previewSource: 'none'`).
    - Cuando `options.deadlineAtMs` deja menos de `CATALOG_MIN_ITUNES_BUDGET_MS` (`1000` ms) antes de la fase de iTunes, omite el fallback de iTunes sin llamar a `itunesClient.findFallback` y conserva las pistas de Deezer con `previewSource: 'none'`.
  - `src/agent/nodes/resolve-catalog.node.spec.ts` (cubre **CA-1, CA-2, CA-4**):
    - Reenvía `config?.signal` y `config?.configurable?.deadlineAtMs` dentro de `CatalogResolveOptions` a `catalogResolver.resolveBatch`.
    - Si `config?.signal?.aborted` es `true`, deja propagar el aborto en lugar de degradar a `unresolvedProposals`.
  - `src/agent/nodes/fill-gaps.node.spec.ts` (cubre **CA-2, CA-4**):
    - Cuando `state.validatedTracks.length > 0` y `config.configurable.deadlineAtMs - now() < FILL_GAPS_MIN_REMAINING_BUDGET_MS`, omite la llamada al LLM y devuelve `{ retryCount: retryCount + 1, pendingProposals: [] }` sin incrementar `llmCallsDelta`.
  - `src/agent/playlist.graph.spec.ts` (cubre **CA-1, CA-4**):
    - Cuando `options.signal` dispara durante `graph.invoke` (simulando `AbortError` de Pregel o aborto en nodo), `PlaylistGraphRunner.run` rechaza con `DomainException('REQUEST_TIMEOUT', ..., 504)`.
    - Propaga `options.deadlineAtMs` hacia `configurable.deadlineAtMs` de `graph.invoke`.
  - `src/playlists/playlists.service.spec.ts` (cubre **CA-1, CA-4**):
    - Inyecta `AppConfigService` (p. ej. `new AppConfigService(parseEnv({ REQUEST_TIMEOUT_MS: '1500' }))`).
    - Verifica que `generate(dto)` pasa `{ signal: expect.any(AbortSignal), deadlineAtMs: expect.any(Number) }` a `PlaylistGraphRunner.run`.
    - Con fake timers, si `graphRunner.run` no resuelve antes de `requestTimeoutMs`, aborta el `signal` y rechaza con `DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', 504)`.
    - Preserva `DomainException` lanzadas antes del timeout (incluyendo `504 LLM_UNAVAILABLE`) y limpia el timer al finalizar.
- **E2E (`test/*.e2e-spec.ts`):**
  - `test/app.e2e-spec.ts` (ajuste en T3): actualizar `expect(runMock).toHaveBeenCalledWith('chill lofi for studying', expect.objectContaining({ signal: expect.any(AbortSignal), deadlineAtMs: expect.any(Number) }))`.
  - `test/resilience.e2e-spec.ts` (cubre **CA-1, CA-2, CA-3, CA-4**):
    - Levanta `AppModule` real (con `PlaylistGraphRunner`, `CatalogService`, `DeezerClient`, `ItunesClient` reales) y sobrescribe solo las fronteras externas: `APP_ENV_TOKEN` (`REQUEST_TIMEOUT_MS`, `HTTP_TIMEOUT_MS`, `CATALOG_CONCURRENCY`, `RATE_LIMIT_MAX: '100'`), `LLM_PROVIDER_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `ITUNES_NOW_TOKEN`.
    - **Escenario CA-1 (timeout global por LLM lento):** Gemini nunca responde → `POST /playlists/generate` responde HTTP `504` con `{ error: { code: 'REQUEST_TIMEOUT', message, requestId } }` + header `x-request-id` y la señal del LLM queda abortada.
    - **Escenario CA-1 (timeout global por Deezer lento):** Gemini responde rápido pero Deezer nunca responde → `POST /playlists/generate` responde HTTP `504` con `code: 'REQUEST_TIMEOUT'` y los `fetch` en vuelo a Deezer quedan abortados.
    - **Escenario CA-2 (degradación parcial por timeouts en Deezer e iTunes):** parte de las búsquedas de Deezer expiran por `HTTP_TIMEOUT_MS` y el fallback de iTunes expira → `POST /playlists/generate` responde HTTP `200` con una playlist válida compuesta por las pistas disponibles y `previewUrl: null`, `previewSource: 'none'` donde expiró iTunes.
    - **Escenario CA-3 (límite global compartido de Deezer bajo requests simultáneos):** con `CATALOG_CONCURRENCY: '3'` y 3 requests `POST /playlists/generate` disparados en paralelo (cada uno proponiendo múltiples canciones), el contador instrumentado de `fetch` simultáneos en vuelo a Deezer alcanza `<= 3` (nunca `> 3`) y los 3 requests completan con HTTP `200`.
- **Mocks / Fakes:**
  - Nunca hacer llamadas reales a Gemini, Deezer o iTunes.
  - En `test/resilience.e2e-spec.ts`, usar timeouts cortos (p. ej. `HTTP_TIMEOUT_MS: '1000'`, `REQUEST_TIMEOUT_MS: '1000'`/`'1500'` según escenario, o `vi.useFakeTimers` en unitarios) respetando los mínimos de `env.schema.ts` (`>= 1000` ms) para mantener la suite rápida y determinista.
  - Recordar el patrón de DI offline de `CatalogModule` (Engram #250): `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN` e `ITUNES_NOW_TOKEN` son `@Optional()` y en `Test.createTestingModule` se pueden sobrescribir con `.overrideProvider(...)` o inyectar mediante un `@Global()` helper module en `test/resilience.e2e-spec.ts`.
