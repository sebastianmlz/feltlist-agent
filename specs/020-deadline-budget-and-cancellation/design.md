# Design — 020-deadline-budget-and-cancellation

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/003-itunes-fallback/`, `specs/004-catalog-service/`, `specs/013-fill-gaps-loop/`, `specs/014-assemble-response/`, `specs/018-timeouts-and-degradation/` y Engram para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`. Sin nuevas dependencias npm ni lecturas directas de `process.env` fuera de `src/config/`.
- **Arquitectura de timeouts vigente (`018-timeouts-and-degradation`):**
  - `PlaylistsService.generate` crea un `AbortController` con timer `this.config.requestTimeoutMs` (default `25000` ms, mínimo validado `1000` ms), calcula `deadlineAtMs = Date.now() + requestTimeoutMs` y llama `graphRunner.run(dto.prompt, { signal: controller.signal, deadlineAtMs })`.
  - `PlaylistGraphRunner.run` reenvía `signal` y `configurable: { deadlineAtMs }` a `graph.invoke`, y traduce `AbortError` / `options.signal.aborted` a `DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', 504)`.
  - `DeezerClient` usa `AsyncSemaphore(this.config.catalogConcurrency)` y crea `createRequestTimeout(delay, options.signal)` **después** de adquirir el permiso del semáforo; abortar `options.signal` mientras espera en cola remueve al waiter sin consumir ni fugar permisos, y abortar en vuelo cancela el `fetch` y libera el permiso en `finally`.
  - `ItunesClient.findFallback` retorna `null` sin consumir cuota de 20 req/min si `options.signal?.aborted`, y usa `createRequestTimeout(delay, options.signal)` en `search()`, degradando siempre a `null` ante timeout/aborto.
  - `CatalogService.resolveBatch` ya acota `deezerOptions.timeoutMs` por búsqueda a `Math.max(1, deadlineAtMs - Date.now())`, pero para iTunes calculaba `remainingMs` una sola vez antes del lote sin reservar margen para ensamblar.
  - `createFillGapsNode` ya verifica `deadlineAtMs - now() < FILL_GAPS_MIN_REMAINING_BUDGET_MS` (`2000` ms) cuando `state.validatedTracks.length > 0`, pero si pasa ese umbral (p. ej. `2100` ms) invocaba a Gemini sin acotar `timeoutMs` (usando el default `HTTP_TIMEOUT_MS = 8000` ms) ni acotar el pase 2 de `resolve_catalog`.
- **Contratos públicos inalterados:** Esta feature **no** agrega campos a los DTOs HTTP, **no** añade códigos a `ERROR_CODES` y **no** modifica `openapi/openapi.json` (el test `CA-3` de `test/app.e2e-spec.ts` verifica igualdad exacta entre `buildOpenApiDocument(app)` y `openapi/openapi.json`).
- **Aserciones exactas de tipos a mantener sincronizadas en tests:**
  - `src/catalog/concurrency.spec.ts` tiene `expectTypeOf<CatalogResolveOptions>().toEqualTypeOf<...>()` (no cambia `CatalogResolveOptions` en esta feature, pero sí conviene verificar la nueva constante `CATALOG_ITUNES_RESERVE_MS`).
  - `src/agent/nodes/fill-gaps.node.spec.ts` tiene `expectTypeOf<FillGapsNodeOptions>().toEqualTypeOf<...>()` — actualizar al añadir `retryReserveMs?: number`.
  - `src/agent/nodes/resolve-catalog.node.spec.ts` tiene `expectTypeOf<ResolveCatalogNodeOptions>().toEqualTypeOf<...>()` — actualizar al añadir `now?: () => number` y `retryReserveMs?: number`.
  - `src/playlists/playlists.controller.spec.ts` llama `controller.generate(dto)` con 1 argumento y verifica `paramTypes?.[0] === GeneratePlaylistRequestDto` y `generateMock` llamado con `dto` — mantener `res?: Response` como segundo parámetro opcional para no romper llamadas directas sin respuesta HTTP.
  - `src/common/http-exception.filter.spec.ts` mockea `res` como `{ setHeader, status }` sin propiedades booleanas (`destroyed`, `writableEnded`, `headersSent` son `undefined`, falsy).

## Decisiones de diseño

### 1. Enriquecimiento opcional de iTunes con reserva y recálculo por búsqueda (`#98`)

- **Reserva de ensamblado (`CATALOG_ITUNES_RESERVE_MS = 500` ms):**
  - En `src/catalog/catalog.types.ts` se añade `export const CATALOG_ITUNES_RESERVE_MS = 500;` junto a `CATALOG_MIN_ITUNES_BUDGET_MS = 1_000`.
  - Cuando `CatalogService.resolveBatch` recibe `deadlineAtMs` finito y existen pistas candidatas a iTunes (`missing.length > 0`), calcula:
    ```ts
    const enrichmentDeadlineAtMs = deadlineAtMs - CATALOG_ITUNES_RESERVE_MS;
    const initialRemainingMs = enrichmentDeadlineAtMs - Date.now();
    ```
  - Si `initialRemainingMs < CATALOG_MIN_ITUNES_BUDGET_MS`, omite por completo la fase de iTunes (logueando `Logger.warn`) y devuelve las pistas de Deezer (`previewSource: 'none'` donde falte).
- **Cancelación aislada de la fase de enriquecimiento (`createRequestTimeout`):**
  - Al iniciar Fase 2 con `deadlineAtMs`, crea `const enrichmentTimeout = createRequestTimeout(initialRemainingMs, signal)` (reutilizando `src/catalog/concurrency.ts` y ejecutando `enrichmentTimeout.dispose()` en `finally`).
  - `enrichmentTimeout.signal` se aborta cuando: (a) se agota `enrichmentDeadlineAtMs`, **o** (b) se aborta la señal externa `signal`.
  - Antes de **cada** búsqueda en `completeTrack`, recalcula `const remainingMs = enrichmentDeadlineAtMs - Date.now()`. Si `enrichmentSignal.aborted || remainingMs < CATALOG_MIN_ITUNES_BUDGET_MS`, omite la búsqueda sin invocar `this.itunesClient.findFallback` y retorna `false`.
  - Si hay margen, construye opciones locales sin mutar `options`:
    ```ts
    const perCallItunesOptions: ItunesSearchOptions = {
      ...batchOptions.itunesOptions,
      timeoutMs: Math.min(options.itunesOptions?.timeoutMs ?? this.config.httpTimeoutMs, remainingMs),
      signal: enrichmentSignal,
    };
    ```
  - Dentro de `completeTrack`, la promesa de `itunesClient.findFallback(...)` corre en carrera contra el aborto de `enrichmentSignal` (neutralizando cualquier rechazo tardío si el doble/cliente ignora la señal) para que el corte sea inmediato al vencer `enrichmentDeadlineAtMs`.
  - **Contabilidad exacta ante corte parcial:** En lugar de depender del array devuelto por `mapWithConcurrency` (que lanza `AbortError` si `enrichmentSignal` dispara a mitad de la lista), se lleva un contador `let fallbackUsedCount = 0;` incrementado solo cuando `completeTrack` aplica efectivamente un aporte antes del corte.
  - Al atrapar el `AbortError` de `mapWithConcurrency`: primero ejecuta `throwIfAborted(signal)` (si abortó la señal **externa**, propaga `AbortError` → `504 REQUEST_TIMEOUT` o desconexión); si solo abortó `enrichmentSignal`, registra `Logger.warn` y devuelve `buildResult(proposals.length, unresolved, tracks, fallbackUsedCount)` → HTTP `200` con todas las pistas de Deezer y los enriquecimientos ya completados.
  - Cuando `deadlineAtMs === undefined`, Fase 2 mantiene el comportamiento exacto anterior sin reserva ni timer local.

### 2. Presupuesto compartido para el reintento completo con pistas válidas (`#99`)

- **Reserva del reintento (`RETRY_DEADLINE_RESERVE_MS = 1_000` ms) y helper compartido (`src/agent/nodes/retry-budget.ts`):**
  - `deadlineAtMs` es un timestamp fijo de epoch para toda la solicitud; por lo tanto, `retryDeadlineAtMs = deadlineAtMs - retryReserveMs` define el **mismo** instante de corte compartido tanto para `fill_gaps` (LLM #2) como para la segunda vuelta de `resolve_catalog` (Deezer + iTunes), sin necesidad de alterar `PlaylistGraphState` ni las fixtures existentes de estado.
  - El helper `runWithRetryBudget<T>(fn, budgetMs, externalSignal?)` encapsula la cancelación local segura:
    - Si `externalSignal?.aborted` es `true`, rechaza inmediatamente con `DOMException('Aborted', 'AbortError')` sin invocar `fn`.
    - Si `budgetMs <= 0`, retorna `{ timedOut: true }` sin invocar `fn`.
    - Crea un `AbortController` local enlazado a `externalSignal` y a un `setTimeout(..., budgetMs)` (ambos limpiados en `finally`).
    - Ejecuta `fn(localController.signal)` en carrera contra el vencimiento local:
      - Si `fn` resuelve antes del corte → `{ timedOut: false, value }`.
      - Si `fn` rechaza antes del corte (y `!localTimedOut` y `!externalSignal?.aborted`) → re-lanza el error original intacto para preservar la lógica de manejo de errores de cada nodo.
      - Si `externalSignal` aborta → aborta `localController`, rechaza con `AbortError` y neutraliza rechazos tardíos de `fn`.
      - Si vence el timer local (`localTimedOut === true && !externalSignal?.aborted`) → aborta `localController` (cancelando Gemini o Deezer/semáforo/iTunes en vuelo), neutraliza rechazos tardíos de `fn` y retorna `{ timedOut: true }`.
- **Integración en `fill_gaps` (`src/agent/nodes/fill-gaps.node.ts`):**
  - `FillGapsNodeOptions` añade `retryReserveMs?: number` (default `RETRY_DEADLINE_RESERVE_MS = 1_000`).
  - Cuando `state.validatedTracks.length > 0` y `deadlineAtMs` es un número finito:
    - Calcula `remainingMs = deadlineAtMs - now()`, `retryDeadlineAtMs = computeRetryDeadline(deadlineAtMs, retryReserveMs)` y `retryRemainingMs = retryDeadlineAtMs - now()`.
    - Si `remainingMs < minRemainingBudgetMs || retryRemainingMs <= 0`: omite el reintento con `Logger.warn` y devuelve `{ retryCount: retryCount + 1, pendingProposals: [] }` (0 llamadas LLM adicionales).
    - En otro caso, invoca `llmProvider.generateStructured(...)` dentro de `runWithRetryBudget(..., retryRemainingMs, signal)` pasando `signal: retrySignal` y `timeoutMs: timeoutMs !== undefined ? Math.min(timeoutMs, retryRemainingMs) : retryRemainingMs`.
    - Con 2100 ms restantes (caso reportado en `#99`), `retryRemainingMs` es `1100` ms (nunca `8000` ms). Si Gemini supera esos `1100` ms, `runWithRetryBudget` aborta `retrySignal` y devuelve `{ timedOut: true }` (o `GeminiLlmProvider` lanza `LLM_UNAVAILABLE` antes), `fill_gaps` loguea warning y devuelve `{ retryCount: retryCount + 1, pendingProposals: [], metrics: { llmCallsDelta: 1 } }`. El grafo pasa por `resolve_catalog` (0 llamadas por `pendingProposals: []`) → `validate_and_fit` → `assemble_response` → HTTP `200` con la primera selección y `llmCalls === 2`.
    - Si `state.validatedTracks.length === 0` o `deadlineAtMs` no es finito, mantiene el comportamiento previo sin recorte de reserva.
- **Integración en `resolve_catalog` pase 2 (`src/agent/nodes/resolve-catalog.node.ts` y `src/agent/playlist.graph.ts`):**
  - `ResolveCatalogNodeOptions` añade `now?: () => number` y `retryReserveMs?: number` (default `RETRY_DEADLINE_RESERVE_MS = 1_000`). `compilePlaylistGraph` reenvía `options.now` a `createResolveCatalogNode` con la misma precedencia que el resto de nodos (`{ now: options.now, ...options.resolveCatalog }`).
  - Considera el pase protegido cuando `state.retryCount > 0 && state.validatedTracks.length > 0` y `deadlineAtMs` es finito.
  - Calcula `retryDeadlineAtMs = computeRetryDeadline(deadlineAtMs, retryReserveMs)` y `retryRemainingMs = retryDeadlineAtMs - now()`.
  - Si `retryRemainingMs <= 0`: omite `catalogResolver.resolveBatch`, loguea `Logger.warn` y devuelve `{ pendingProposals: [] }` (preservando la primera selección).
  - Si `retryRemainingMs > 0`: ejecuta `catalogResolver.resolveBatch(proposals, { ...batchOptions, signal: retrySignal, deadlineAtMs: retryDeadlineAtMs })` dentro de `runWithRetryBudget(..., retryRemainingMs, config?.signal)`.
    - Al pasar `deadlineAtMs: retryDeadlineAtMs`, las búsquedas individuales de Deezer y el fallback opcional de iTunes en pase 2 también quedan acotados dentro del plazo del reintento.
    - Si vence `retryRemainingMs` (`timedOut: true`, con `!config?.signal?.aborted`), `retrySignal` aborta todos los `fetch` en vuelo y libera permisos del semáforo de Deezer, `resolve_catalog` loguea `Logger.warn` y devuelve `{ pendingProposals: [] }`. Luego `validate_and_fit` conserva la primera selección y `assemble_response` devuelve HTTP `200` antes del vencimiento global.
    - Si `config?.signal?.aborted` es `true`, deja propagar el error sin degradar.
    - En pase 1 (`state.retryCount === 0`) o cuando `state.validatedTracks.length === 0`, mantiene intacto el `deadlineAtMs` global y `config?.signal`.

### 3. Cancelación al desconectarse el cliente HTTP (`#109`)

- **Detección fiable en Node.js 22 + Express (`PlaylistsController`):**
  - En solicitudes `POST` con cuerpo JSON, `req` emite `'close'` tan pronto como `body-parser` termina de leer el body, mucho antes de enviar la respuesta. Por ello **no** debe escucharse `req.on('close')`.
  - Se inyecta `@Res({ passthrough: true }) res?: Response` (de `express`, `import type { Response } from 'express'`) como segundo parámetro opcional de `PlaylistsController.generate(@Body() dto: GeneratePlaylistRequestDto, @Res({ passthrough: true }) res?: Response)`.
    - `@Res({ passthrough: true })` preserva completamente `@HttpCode(HttpStatus.OK)`, la serialización JSON automática de NestJS, el `HttpExceptionFilter` global y el documento OpenAPI/Swagger sin cambios.
    - Cuando `res` está definido:
      - Crea `disconnectController = new AbortController()`.
      - Si `res.destroyed && !res.writableEnded`, llama `disconnectController.abort()` de inmediato sin registrar listener.
      - En caso contrario registra `onClose = () => { if (!res.writableEnded) disconnectController.abort(); }` en `res.on('close', onClose)`.
      - En `try`, ejecuta `const playlist = await this.playlistsService.generate(dto, { signal: disconnectController.signal });`. Si `disconnectController.signal.aborted` se volvió `true` justo al resolver, lanza `new DOMException('Client disconnected', 'AbortError')` para evitar que NestJS intente serializar sobre un socket cerrado.
      - En `finally`, elimina el listener (`res.off('close', onClose)` o `res.removeListener('close', onClose)`).
    - Cuando `res` es `undefined` (invocaciones directas en tests unitarios): delega `this.playlistsService.generate(dto)`.
- **Enlace de señal externa con el presupuesto global (`PlaylistsService`):**
  - Exporta `export interface GeneratePlaylistOptions { signal?: AbortSignal; }` desde `src/playlists/playlists.service.ts` (re-exportado por `src/playlists/index.ts`).
  - `PlaylistsService.generate(dto, options?)`:
    - Si `options?.signal?.aborted` ya es `true`, lanza `new DOMException('Client disconnected', 'AbortError')` inmediatamente (0 timers, 0 llamadas al grafo).
    - Crea el `AbortController` interno del request y el timer de `requestTimeoutMs` (como en `018`), y registra un listener `'abort'` sobre `options?.signal` (limpiando ambos — `clearTimeout(timer)` y `options?.signal?.removeEventListener('abort', onExternalAbort)` — en `finally`).
    - Compite en `Promise.race` entre `this.graphRunner.run(dto.prompt, { signal: controller.signal, deadlineAtMs })`, la promesa de timeout (`504 REQUEST_TIMEOUT`) y la promesa de aborto externo (`DOMException('Client disconnected', 'AbortError')`).
    - Si `options?.signal` aborta antes del timer: rechaza primero con `DOMException('Client disconnected', 'AbortError')` y llama `controller.abort()` para cancelar inmediatamente el grafo (Gemini, Deezer/semáforo, iTunes y cualquier reintento).
    - Si en el bloque `catch` `options?.signal?.aborted && !timedOut`, normaliza el error a `new DOMException('Client disconnected', 'AbortError')` para que nunca se confunda una desconexión del cliente con `504 REQUEST_TIMEOUT`.
- **Protección contra escrituras tardías (`HttpExceptionFilter`):**
  - Al inicio de `HttpExceptionFilter.catch(exception, host)`, tras obtener `res = ctx.getResponse<Response>()`:
    ```ts
    if (res.destroyed || res.writableEnded || res.headersSent) {
      return;
    }
    ```
  - Evita intentos de `res.setHeader` / `res.status(...).json(...)` sobre respuestas cerradas/destruidas (sin `ERR_HTTP_HEADERS_SENT`, sin escrituras tardías) y evita registrar `AbortError` por desconexión como error `500 INTERNAL_ERROR`.

## Contratos e interfaces

### Módulos y archivos

- **#98 (Catálogo / iTunes):**
  - `src/catalog/catalog.types.ts`
  - `src/catalog/catalog.service.ts`
- **#99 (Agente / Reintento):**
  - `src/agent/nodes/retry-budget.ts` (nuevo)
  - `src/agent/nodes/fill-gaps.node.ts`
  - `src/agent/nodes/resolve-catalog.node.ts`
  - `src/agent/playlist.graph.ts`
  - `src/agent/index.ts`
- **#109 (HTTP / Desconexión):**
  - `src/playlists/playlists.service.ts`
  - `src/playlists/playlists.controller.ts`
  - `src/common/http-exception.filter.ts`

### Firmas exportadas y constantes

```ts
// src/catalog/catalog.types.ts (constante adicional)
export const CATALOG_MIN_ITUNES_BUDGET_MS = 1_000;
export const CATALOG_ITUNES_RESERVE_MS = 500;
```

```ts
// src/agent/nodes/retry-budget.ts (nuevo módulo, re-exportado en src/agent/index.ts)
export const RETRY_DEADLINE_RESERVE_MS = 1_000;

export type RetryBudgetResult<T> =
  | { timedOut: false; value: T }
  | { timedOut: true };

export function resolveFiniteDeadline(deadlineAtMs: unknown): number | undefined;

export function computeRetryDeadline(
  deadlineAtMs: number,
  reserveMs?: number,
): number;

export function runWithRetryBudget<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
  externalSignal?: AbortSignal,
): Promise<RetryBudgetResult<T>>;
```

```ts
// src/agent/nodes/fill-gaps.node.ts (opción adicional)
export interface FillGapsNodeOptions {
  temperature?: number;
  timeoutMs?: number;
  now?: () => number;
  minRemainingBudgetMs?: number;
  retryReserveMs?: number;
}
```

```ts
// src/agent/nodes/resolve-catalog.node.ts (opciones adicionales)
export interface ResolveCatalogNodeOptions {
  /** Opciones base opcionales reenviadas a CatalogService.resolveBatch; `allowExplicit` siempre se deriva de `state.constraints`. */
  resolveOptions?: Omit<CatalogResolveOptions, 'allowExplicit'>;
  now?: () => number;
  retryReserveMs?: number;
}
```

```ts
// src/playlists/playlists.service.ts (interfaz adicional y firma actualizada)
export interface GeneratePlaylistOptions {
  signal?: AbortSignal;
}

@Injectable()
export class PlaylistsService {
  constructor(
    @Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner,
    @Inject(AppConfigService) private readonly config: AppConfigService,
  ) {}

  async generate(
    dto: GeneratePlaylistRequestDto,
    options?: GeneratePlaylistOptions,
  ): Promise<GeneratePlaylistResponseDto>;
}
```

```ts
// src/playlists/playlists.controller.ts (firma actualizada con passthrough)
@Post('generate')
@HttpCode(HttpStatus.OK)
// Decoradores @Api* sin cambios (mismo contrato OpenAPI)
async generate(
  @Body() dto: GeneratePlaylistRequestDto,
  @Res({ passthrough: true }) res?: Response,
): Promise<GeneratePlaylistResponseDto>;
```

### Códigos de error

- No se agregan ni modifican códigos en `ERROR_CODES` ni en `openapi/openapi.json`.
- `REQUEST_TIMEOUT` (`504 Gateway Timeout`) se mantiene exclusivamente para el vencimiento real del presupuesto global `REQUEST_TIMEOUT_MS`.
- Ante desconexión del cliente HTTP (`#109`), `PlaylistsService.generate` rechaza con `DOMException('Client disconnected', 'AbortError')` y `HttpExceptionFilter` retorna sin escribir en `res` ni loguear `500`.

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes) y deben restaurar spies/timers en `afterEach`.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/catalog/concurrency.spec.ts` (cubre **CA-1**): verifica exportación y valor de `CATALOG_ITUNES_RESERVE_MS === 500`.
  - `src/catalog/catalog.service.spec.ts` (cubre **CA-1, CA-2**):
    - Actualiza el caso `deadlineAtMs: fixedNow + 1500` verificando que `itunesOptions.timeoutMs` se acota a `1000` (reservando `500` ms) y recibe un `AbortSignal` de enriquecimiento sin mutar `options`.
    - Caso margen insuficiente considerando reserva (`deadlineAtMs: fixedNow + 1499`): omite iTunes por completo y devuelve pistas de Deezer con `previewSource: 'none'`.
    - Recálculo por búsqueda: con `concurrency: 1`, 2 pistas sin preview y `Date.now` avanzando `600` ms durante el 1.er fallback, la 2.ª llamada recibe el remanente recalculado (no el timeout heredado de la 1.ª).
    - Concurrencia `1` y 2 fallbacks lentos donde el 1.º reduce el margen por debajo de `CATALOG_MIN_ITUNES_BUDGET_MS` o agota el margen de enriquecimiento: se omite la 2.ª llamada (`findFallback` llamado solo 1 vez), se conservan las pistas resueltas de Deezer y cualquier dato enriquecido antes del corte (`fallbackUsedCount` y `attribution` consistentes) sin lanzar error.
    - Interrupción en vuelo al vencer `enrichmentDeadlineAtMs` (con fake timers y un `findFallback` colgado que escucha `signal`): aborta el `signal` de iTunes, conserva pistas de Deezer con `previewSource: 'none'` y resuelve sin error mientras `options.signal` siga activo.
    - Vencimiento global real (`options.signal.abort()` durante Fase 2): sigue propagando `AbortError` (no enmascarado como éxito parcial).
  - `src/agent/nodes/fill-gaps.node.spec.ts` (cubre **CA-3, CA-4**):
    - Actualiza `expectTypeOf<FillGapsNodeOptions>()` incluyendo `retryReserveMs?: number`.
    - Con `2100` ms restantes hasta `deadlineAtMs` y `validatedTracks.length > 0`: `generateStructured` recibe `timeoutMs: 1100` (y `Math.min(options.timeoutMs, 1100)` si `options.timeoutMs` es menor) y un `AbortSignal` local (no `8000` ms).
    - Con fake timers y Gemini colgado en `fill_gaps` con `validatedTracks.length > 0`: al vencer `retryRemainingMs`, aborta la señal pasada a `generateStructured`, devuelve `{ retryCount: 1, pendingProposals: [], metrics: { llmCallsDelta: 1 } }`, limpia timers y no lanza error.
    - Si `config.signal` aborta antes del corte local, propaga el error sin degradar.
    - Si `validatedTracks.length === 0`, conserva el presupuesto completo sin recorte por reserva.
  - `src/agent/nodes/resolve-catalog.node.spec.ts` (cubre **CA-3, CA-4**):
    - Actualiza `expectTypeOf<ResolveCatalogNodeOptions>()` incluyendo `now?: () => number` y `retryReserveMs?: number`.
    - En pase 2 (`retryCount: 1`, `validatedTracks.length > 0`) con `deadlineAtMs`: reenvía `deadlineAtMs - retryReserveMs` y un `AbortSignal` local a `catalogResolver.resolveBatch`.
    - Con fake timers y catálogo colgado en pase 2: al vencer el plazo de reintento, aborta la señal pasada a `resolveBatch`, loguea warning y devuelve `{ pendingProposals: [] }` preservando las pistas del pase 1.
    - Si al entrar a pase 2 el presupuesto restante de reintento es `<= 0`, omite `resolveBatch` (0 llamadas) y devuelve `{ pendingProposals: [] }`.
    - En pase 1 (`retryCount: 0`) o con `validatedTracks: []`, mantiene `deadlineAtMs` global y `config.signal` sin recorte.
    - Si `config.signal` aborta en pase 2, propaga el error sin degradar.
  - `src/agent/playlist.graph.spec.ts` (cubre **CA-3, CA-4**):
    - Simula por separado (1) Gemini lento en `fill_gaps` y (2) catálogo lento en pase 2 de `resolve_catalog` cuando el pase 1 produjo pistas válidas insuficientes: verifica en ambos casos que la señal del trabajo lento de la 2.ª vuelta queda abortada, `finalPlaylist` se ensambla con la primera selección, `metrics.llmCalls === 2` y `metrics.retryCount === 1`.
  - `src/playlists/playlists.service.spec.ts` (cubre **CA-5, CA-6**):
    - `options.signal` ya abortada → 0 llamadas a `graphRunner.run`, 0 timers y rechazo con `AbortError`.
    - `options.signal` abortada mientras `graphRunner.run` espera → aborta la señal propagada al runner, rechaza con `AbortError` (no `504 REQUEST_TIMEOUT`), limpia timer y listener, y tolera rechazos tardíos del runner sin `UnhandledPromiseRejection`.
    - Finalización exitosa y error de dominio previo → limpian tanto el timer como el listener `'abort'` de `options.signal`.
    - Vencimiento real de `requestTimeoutMs` con `options.signal` activa → sigue lanzando `504 REQUEST_TIMEOUT`.
  - `src/playlists/playlists.controller.spec.ts` (cubre **CA-5**):
    - Con respuesta simulada (`EventEmitter` con `writableEnded`/`destroyed`): emitir `'close'` con `writableEnded: false` aborta la señal pasada a `PlaylistsService.generate` y elimina el listener en `finally`.
    - Cierre normal (`writableEnded: true` antes de `'close'`): **no** aborta la señal y elimina el listener al terminar.
    - Respuesta ya destruida (`destroyed: true, writableEnded: false`) al entrar: pasa señal ya abortada y no deja listener colgado.
    - Carrera de desconexión justo al resolver el servicio: rechaza con `AbortError` para impedir escritura tardía.
    - Mantiene intacta la validación de metadata Swagger y compatibilidad de `controller.generate(dto)` sin `res`.
  - `src/common/http-exception.filter.spec.ts` (cubre **CA-5, CA-6**):
    - Cuando `res.destroyed === true`, `res.writableEnded === true` o `res.headersSent === true`, `catch()` no invoca `res.setHeader`, `res.status`, `res.json` ni `Logger.error`.
- **E2E (`test/resilience.e2e-spec.ts` — cubre CA-1, CA-2, CA-3, CA-4, CA-5, CA-6):**
  - **Escenario #98:** `CATALOG_CONCURRENCY: '1'`, `REQUEST_TIMEOUT_MS: '2500'`, `HTTP_TIMEOUT_MS: '2000'`, 2 pistas resueltas en Deezer sin preview y 2 fallbacks lentos de iTunes → devuelve `200 OK` conservando las pistas resueltas y los datos disponibles, omitiendo la 2.ª llamada a iTunes (`itunesFetch` llamado 1 vez); y mantiene `504 REQUEST_TIMEOUT` ante vencimiento global real.
  - **Escenario #99 (Gemini lento en pase 2):** pase 1 resuelve pistas válidas insuficientes; `fill_gaps` cuelga simulando Gemini lento con `REQUEST_TIMEOUT_MS: '2600'`, `HTTP_TIMEOUT_MS: '5000'` → vence presupuesto de reintento antes del timeout global, la señal de Gemini en pase 2 queda abortada, responde `200 OK` con la selección de pase 1, `metrics.llmCalls === 2` y `metrics.retryCount === 1`.
  - **Escenario #99 (catálogo lento en pase 2):** pase 1 resuelve pistas válidas insuficientes; `fill_gaps` responde rápido; Deezer en pase 2 cuelga con `REQUEST_TIMEOUT_MS: '2600'`, `HTTP_TIMEOUT_MS: '5000'` → vence presupuesto de reintento, los `fetch` de Deezer en pase 2 quedan abortados, responde `200 OK` con la selección de pase 1, `metrics.llmCalls === 2` y `metrics.retryCount === 1`.
  - **Escenario #109 (desconexión de cliente HTTP local):** levanta la app en `127.0.0.1:0` (`CATALOG_CONCURRENCY: '1'`); un cliente `node:http` abre `POST /playlists/generate` y destruye la conexión (`req.destroy()`) mientras Deezer espera → verifica señal de Deezer abortada, `0` llamadas adicionales a LLM/iTunes (sin reintentos), `0` errores logueados ni escrituras tardías, y que una 2.ª petición inmediata a `POST /playlists/generate` adquiere el permiso liberado de Deezer y responde `200 OK`.
- **Mocks / Fakes:** Nunca realizar llamadas reales a Gemini, Deezer ni iTunes. Mantener `test/app.e2e-spec.ts` en verde (verificando igualdad exacta de `openapi/openapi.json`).
