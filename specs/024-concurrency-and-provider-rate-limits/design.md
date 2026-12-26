# Design — 024-concurrency-and-provider-rate-limits

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/005-itunes-fallback/`, `specs/018-timeouts-and-degradation/`, `specs/020-deadline-budget-and-cancellation/`, `specs/022-api-contract-and-openapi/` y `specs/023-production-logging-and-stage-metrics/` para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier, Vitest v4 + SWC. Cero dependencias npm nuevas y cero lecturas directas de `process.env` fuera de `src/config/`.
- **Patrón de cooldown y ventana deslizante ya probado (`ItunesClient`):** `src/catalog/itunes.client.ts` ya implementa ventana deslizante con `timestamps: number[]`, `cooldownUntil: number`, reloj inyectable (`ITUNES_NOW_TOKEN`), opciones inyectables (`ITUNES_RATE_LIMIT_OPTIONS_TOKEN`) y parseo estricto de `Retry-After` (entero en segundos o HTTP-date IMF-fixdate). Reutilizamos la misma disciplina en `DeezerClient` y `GeminiBudgetService`, extrayendo el parseo de `Retry-After` a un helper puro compartido `src/catalog/retry-after.ts`.
- **Pipeline de errores y OpenAPI:** `DomainException` extiende `HttpException` y es serializado por `HttpExceptionFilter` con `ErrorEnvelope`. `ErrorDetailDto` deriva su enum directamente de `ERROR_CODES` (`src/common/errors.ts`). Cualquier cambio en `ERROR_CODES` o decoradores Swagger de `PlaylistsController` exige regenerar `openapi/openapi.json` con `pnpm openapi:export`, verificado por `test/app.e2e-spec.ts` y `test/openapi-contract.e2e-spec.ts`.
- **Observabilidad existente (`specs/023`):** `DEGRADATION_REASONS` en `src/common/pipeline-metrics.ts` **ya incluye** `'quota'`, `'rate_limited'` y `'cooldown_active'`. `formatStructuredLog` en `src/common/structured-log.ts` serializa solo campos permitidos y adjunta `requestId` automáticamente desde `AsyncLocalStorage`.
- **Tests existentes que deben actualizarse de forma consciente:**
  - `src/config/env.schema.spec.ts`: el test `applies safe defaults when optional variables are omitted` usa `expect(env).toEqual(...)`; debe añadir los tres nuevos defaults (`MAX_CONCURRENT_GENERATIONS: 3`, `GEMINI_BUDGET_WINDOW_MS: 60000`, `GEMINI_BUDGET_MAX_CALLS: 5`).
  - `src/catalog/deezer.client.spec.ts`: si valida el listado exacto de `DEEZER_ERROR_REASONS`, debe incluir `'COOLDOWN_ACTIVE'`.
  - `test/support/playlists-e2e.harness.ts`: reutiliza un único `AppModule` para toda la suite `test/playlists.e2e-spec.ts` avanzando `virtualNowMs` en `reset()`. Debe proveer `DEEZER_NOW_TOKEN` y `GEMINI_BUDGET_NOW_TOKEN` con ese mismo `virtualNow` (y `ITUNES_RESET_ADVANCE_MS = 120_000` ya supera tanto los `60_000 ms` de cooldown máximo de Deezer como los `60_000 ms` de ventana por defecto de Gemini).

## Decisiones de diseño

### 1. Helper compartido de `Retry-After` (`src/catalog/retry-after.ts`)

- Extrae `parseRetryAfterMs(rawHeader: string | null | undefined, options: RetryAfterParseOptions): number`:
  - Acepta enteros no negativos (`/^\d+$/`) convertidos a ms (`Number(header) * 1_000`).
  - Acepta HTTP-date válida (`/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun).*\d{2}:\d{2}:\d{2}/i` con `Date.parse(header) - now > 0`).
  - Si falta, es vacía, negativa, no numérica o fecha pasada/inválida, usa `fallbackMs`.
  - Siempre acota el resultado a `[minMs, maxMs]` (`Math.min(maxMs, Math.max(minMs, delay))`).
- `ItunesClient` y `DeezerClient` delegan en `parseRetryAfterMs`, garantizando consistencia y cero duplicación.

### 2. Cooldown compartido y acotado en `DeezerClient` (`#104`)

- **Constantes y tokens en `src/catalog/deezer.types.ts`:**
  - `DEEZER_DEFAULT_COOLDOWN_MS = 5_000`
  - `DEEZER_MIN_COOLDOWN_MS = 1_000`
  - `DEEZER_MAX_COOLDOWN_MS = 60_000`
  - `DEEZER_NOW_TOKEN = Symbol('DEEZER_NOW_TOKEN')`
  - `DEEZER_RATE_LIMIT_OPTIONS_TOKEN = Symbol('DEEZER_RATE_LIMIT_OPTIONS_TOKEN')`
  - `DEEZER_ERROR_REASONS`: añade `'COOLDOWN_ACTIVE'`.
- **Estado y activación en `DeezerClient`:**
  - Mantiene `private cooldownUntil = 0` por instancia singleton (compartido entre todos los lotes concurrentes o consecutivos del proceso).
  - Expone `isCooldownActive(): boolean` (`this.nowFn() < this.cooldownUntil`) y `getCooldownRemainingMs(): number` (`Math.max(0, this.cooldownUntil - this.nowFn())`).
  - **Doble verificación (pre-semáforo y post-semáforo):**
    1. Al inicio de `searchTracks()` (tras `throwIfAborted`), si `this.isCooldownActive()`, lanza inmediatamente `new DeezerClientError('COOLDOWN_ACTIVE', 'Deezer search skipped during active rate-limit cooldown')` sin entrar al semáforo ni tocar `fetchFn`.
    2. Dentro de `this.semaphore.run(async () => { ... })`, **antes** de `createRequestTimeout` / `fetchTracks`, vuelve a verificar `if (this.isCooldownActive()) throw new DeezerClientError('COOLDOWN_ACTIVE', ...)`. Esto garantiza que las búsquedas que ya estaban encoladas esperando turno en el semáforo cuando una petición en vuelo recibió `429` o código `4` se detengan inmediatamente sin despachar nuevas peticiones HTTP.
  - **Activación selectiva (solo cuota):**
    - HTTP `429` → calcula `cooldownMs = parseRetryAfterMs(response.headers.get('Retry-After'), { now, fallbackMs, minMs, maxMs })`, actualiza `this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldownMs)` y lanza `DeezerClientError('RATE_LIMITED', ..., { statusCode: 429 })`.
    - Payload JSON con `error.code === DEEZER_QUOTA_ERROR_CODE` (`4`) → `parseDeezerSearchResponse` lanza `DeezerClientError('RATE_LIMITED', message, { deezerCode: 4 })`; `fetchTracks` captura ese `RATE_LIMITED`, aplica el mismo `parseRetryAfterMs(response.headers.get('Retry-After'), ...)` y actualiza `this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldownMs)` antes de relanzarlo.
    - Errores aislados (`HTTP_ERROR` 500/502/503/404, `API_ERROR` con `code !== 4`, `TIMEOUT`, `NETWORK_ERROR`, `INVALID_RESPONSE`) **nunca** modifican `this.cooldownUntil`.
- **Integración en `CatalogService` (`src/catalog/catalog.service.ts`):**
  - En `searchDeezer`, al capturar `DeezerClientError`:
    - Si `error.reason === 'COOLDOWN_ACTIVE'`: no hubo llamada HTTP, por lo que registra `this.metrics?.recordDegradation({ stage: 'resolve_catalog', provider: 'deezer', reason: 'cooldown_active' })` y `this.logDegradation('deezer', 'COOLDOWN_ACTIVE')` (sin emitir `recordProviderCall` con 0 ms para no distorsionar latencias HTTP), y devuelve `{ proposal, reason: 'deezer_error' }`.
    - Para cualquier otra razón (`RATE_LIMITED`, `TIMEOUT`, etc.), mantiene el comportamiento actual (`recordProviderResult` + `logDegradation` + `{ proposal, reason: 'deezer_error' }`).
  - En `resolveBatch`, las propuestas ya resueltas antes del cooldown permanecen en `matches` y se devuelven normalmente (`failedCount < valid.length`), evitando `CATALOG_UNAVAILABLE` cuando existen éxitos previos. Si todas las propuestas del lote fallaron (`failedCount === valid.length`), se preserva `503 CATALOG_UNAVAILABLE` (y en vuelta 2, `resolve_catalog` conserva las pistas válidas de la vuelta 1).

### 3. Límites configurables por proceso y `Retry-After` en `DomainException` (`#103`)

- **Configuración (`src/config/env.schema.ts`, `AppConfigService`, `.env.example`):**
  - `MAX_CONCURRENT_GENERATIONS`: `z.coerce.number().int().min(1).max(50).default(3)` → getter `config.maxConcurrentGenerations`.
  - `GEMINI_BUDGET_WINDOW_MS`: `z.coerce.number().int().min(1000).default(60000)` → getter `config.geminiBudgetWindowMs`.
  - `GEMINI_BUDGET_MAX_CALLS`: `z.coerce.number().int().min(1).default(5)` → getter `config.geminiBudgetMaxCalls`.
- **Errores y cabecera `Retry-After` (`src/common/errors.ts`, `src/common/http-exception.filter.ts`):**
  - Añadir `'CAPACITY_EXCEEDED'` a `ERROR_CODES`.
  - Extender `DomainException` de forma retrocompatible con un 5to parámetro opcional `retryAfterSec?: number` (`readonly retryAfterSec?: number`).
  - En `HttpExceptionFilter.catch()`, si `exception instanceof DomainException` y `exception.retryAfterSec` es un entero finito `>= 1`, establecer `res.setHeader('Retry-After', String(Math.trunc(exception.retryAfterSec)))`.

### 4. Presupuesto temporal compartido de Gemini (`src/agent/gemini-budget.service.ts`) (`#103`)

- Servicio `@Injectable()` en `AgentModule` (y exportado por `AgentModule` para que `PlaylistsModule` pueda inyectarlo).
- Inyecta `AppConfigService` y `@Optional() @Inject(GEMINI_BUDGET_NOW_TOKEN) nowFn: NowLike = Date.now`.
- Mantiene `private timestamps: number[] = []` (ventana deslizante estricta por proceso).
- **Operaciones síncronas (atómicas en el event loop de Node.js, sin carreras entre `await`):**
  - `checkAvailability(): GeminiBudgetCheckResult`: depura `timestamps <= now - windowMs`; si `timestamps.length < maxCalls`, devuelve `{ available: true }`; si no, calcula `retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1_000))` y devuelve `{ available: false, retryAfterSec }`.
  - `tryConsume(): GeminiBudgetConsumeResult`: depura `timestamps <= now - windowMs`; si `timestamps.length >= maxCalls`, devuelve `{ allowed: false, retryAfterSec }`; si hay cupo, hace `timestamps.push(now)` y devuelve `{ allowed: true }`.
  - `reset(): void`: limpia `timestamps` (útil en tests).
- **Integración en el grafo (`plan_and_propose` y `fill_gaps`):**
  - `PlanAndProposeNodeOptions`, `FillGapsNodeOptions` y `PlaylistGraphOptions` aceptan `geminiBudget?: GeminiBudgetConsumer` (inyectado opcionalmente en `PlaylistGraphRunner` vía `@Optional() @Inject(GeminiBudgetService)` para mantener retrocompatibilidad con tests unitarios que construyen nodos directamente).
  - **`plan_and_propose` (vuelta 1):** justo después de validar el prompt y **antes** de invocar `llmProvider.generateStructured(...)`, llama `geminiBudget?.tryConsume()`. Si `!allowed`:
    - Registra degradación en `metrics` (`stage: 'plan_and_propose', provider: 'gemini', reason: 'quota'`).
    - Lanza `new DomainException('LLM_QUOTA_EXCEEDED', 'Shared Gemini call budget exceeded', HttpStatus.TOO_MANY_REQUESTS, undefined, retryAfterSec)`.
  - **`fill_gaps` (vuelta 2):** después de validar guardas (`retryCount`, `gapReport`, `minRemainingBudgetMs` / `retryRemainingMs`) y **antes** de invocar `llmProvider.generateStructured(...)`, llama `geminiBudget?.tryConsume()`. Si `!allowed`:
    - Registra degradación en `metrics` (`stage: 'fill_gaps', provider: 'gemini', reason: 'quota'`).
    - Si `state.validatedTracks.length > 0`: registra log estructurado `logDegradation('SKIPPED_QUOTA_BUDGET')`, marca `outcome = 'skipped'` y devuelve `{ retryOutcome: 'skipped_budget', pendingProposals: [] }` (preservando la vuelta 1 sin gastar llamada LLM ni incrementar `llmCallsDelta` ni `retryCount`).
    - Si `state.validatedTracks.length === 0`: lanza `new DomainException('LLM_QUOTA_EXCEEDED', 'Shared Gemini call budget exceeded', HttpStatus.TOO_MANY_REQUESTS, undefined, retryAfterSec)`.

### 5. Límite de generaciones simultáneas y admisión temprana (`src/playlists/generation-limiter.service.ts` y `PlaylistsService`) (`#103`)

- **`GenerationLimiterService` (`@Injectable()` en `PlaylistsModule`):**
  - Lee `maxConcurrentGenerations` de `AppConfigService`.
  - Mantiene `private active = 0`.
  - `get inFlight(): number` y `get maxConcurrent(): number`.
  - `tryAcquire(): (() => void) | null`:
    - Si `this.active >= this.maxConcurrent`, devuelve `null` (rechazo temprano, sin cola).
    - Incrementa `this.active++` y devuelve una función `release()` **idempotente** (protegida por flag booleano `released` para que múltiples llamadas nunca decrementen dos veces).
- **Flujo en `PlaylistsService.generate()`:**
  1. Si `signal?.aborted`, lanza `clientDisconnected()` inmediatamente (no adquiere permiso).
  2. `const release = this.generationLimiter.tryAcquire();`
     - Si `!release`, lanza `new DomainException('CAPACITY_EXCEEDED', 'Too many concurrent playlist generations in progress', HttpStatus.SERVICE_UNAVAILABLE)` inmediatamente.
  3. Dentro de `try { ... } finally { release(); }`:
     - Verifica `const budgetCheck = this.geminiBudget?.checkAvailability();`
     - Si `budgetCheck && !budgetCheck.available`, lanza `new DomainException('LLM_QUOTA_EXCEEDED', 'Shared Gemini call budget exceeded', HttpStatus.TOO_MANY_REQUESTS, undefined, budgetCheck.retryAfterSec)` antes de iniciar el grafo o crear timers.
     - Ejecuta `this.graphRunner.run(...)` con el manejo existente de timeout y cancelación.
     - En cualquier salida (éxito, `DomainException`, error inesperado, `REQUEST_TIMEOUT`, `AbortError`), `finally` libera el permiso de concurrencia.
- **Disponibilidad de `/health`:**
  - `HealthController` tiene `@SkipThrottle()` y no depende de `PlaylistsService`, `GenerationLimiterService` ni `GeminiBudgetService`, por lo que `GET /health` responde `200 OK` bajo saturación de concurrencia o agotamiento del presupuesto Gemini.
- **Documentación de contrato OpenAPI y alcance multi-réplica:**
  - `PlaylistsController`:
    - `@ApiServiceUnavailableResponse`: añade ejemplo `capacityExceeded` (`code: 'CAPACITY_EXCEEDED'`, `message: 'Too many concurrent playlist generations in progress'`).
    - `@ApiTooManyRequestsResponse`: actualiza descripción y añade ejemplo `sharedGeminiBudgetExceeded` (`code: 'LLM_QUOTA_EXCEEDED'`, con `Retry-After` presente cuando proviene del presupuesto compartido local y ausente cuando proviene de cuota upstream de Gemini).
  - Regenerar `openapi/openapi.json` ejecutando `pnpm openapi:export`.
  - `docs/architecture.md`: añadir subsección explícita de **Límites por proceso y despliegue multi-réplica** documentando `MAX_CONCURRENT_GENERATIONS`, `GEMINI_BUDGET_MAX_CALLS` / `GEMINI_BUDGET_WINDOW_MS` y el cooldown compartido de Deezer, aclarando que el estado es en memoria por proceso y que con `N` réplicas detrás de un balanceador la capacidad agregada es `N × límite` (por lo que cada réplica debe configurarse con `cuota_total / N` o migrar a coordinación distribuida en una fase posterior).

## Contratos e interfaces

### Módulos y archivos

- **Catálogo (`src/catalog/`):**
  - `src/catalog/retry-after.ts` (nuevo)
  - `src/catalog/deezer.types.ts`
  - `src/catalog/deezer.client.ts`
  - `src/catalog/itunes.client.ts`
  - `src/catalog/catalog.service.ts`
  - `src/catalog/index.ts`
- **Configuración y errores comunes (`src/config/`, `src/common/`):**
  - `src/config/env.schema.ts`
  - `src/config/app-config.service.ts`
  - `.env.example`
  - `src/common/errors.ts`
  - `src/common/http-exception.filter.ts`
- **Grafo agéntico (`src/agent/`):**
  - `src/agent/gemini-budget.service.ts` (nuevo)
  - `src/agent/nodes/plan-and-propose.node.ts`
  - `src/agent/nodes/fill-gaps.node.ts`
  - `src/agent/playlist.graph.ts`
  - `src/agent/agent.module.ts`
  - `src/agent/index.ts`
- **Playlists y OpenAPI (`src/playlists/`, `openapi/`, `docs/`):**
  - `src/playlists/generation-limiter.service.ts` (nuevo)
  - `src/playlists/playlists.service.ts`
  - `src/playlists/playlists.controller.ts`
  - `src/playlists/playlists.module.ts`
  - `src/playlists/index.ts`
  - `openapi/openapi.json` (regenerado con `pnpm openapi:export`)
  - `docs/architecture.md`
- **Pruebas E2E (`test/`):**
  - `test/support/playlists-e2e.harness.ts`
  - `test/concurrency-and-rate-limits.e2e-spec.ts` (nuevo)

### Firmas exportadas

```ts
// src/catalog/retry-after.ts
export interface RetryAfterParseOptions {
  now: number;
  fallbackMs: number;
  minMs: number;
  maxMs: number;
}

export function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  options: RetryAfterParseOptions,
): number;
```

```ts
// src/catalog/deezer.types.ts (adiciones)
export const DEEZER_DEFAULT_COOLDOWN_MS = 5_000;
export const DEEZER_MIN_COOLDOWN_MS = 1_000;
export const DEEZER_MAX_COOLDOWN_MS = 60_000;

export const DEEZER_NOW_TOKEN = Symbol('DEEZER_NOW_TOKEN');
export const DEEZER_RATE_LIMIT_OPTIONS_TOKEN = Symbol('DEEZER_RATE_LIMIT_OPTIONS_TOKEN');

export interface DeezerRateLimitOptions {
  /** Cooldown por defecto ante 429 o código de cuota 4 si falta o es inválido Retry-After (> 0; default: 5_000). */
  defaultCooldownMs?: number;
  /** Cota inferior del cooldown (> 0; default: 1_000). */
  minCooldownMs?: number;
  /** Cota superior del cooldown (>= minCooldownMs; default: 60_000). */
  maxCooldownMs?: number;
}

export const DEEZER_ERROR_REASONS = [
  'TIMEOUT',
  'RATE_LIMITED',
  'COOLDOWN_ACTIVE',
  'HTTP_ERROR',
  'API_ERROR',
  'NETWORK_ERROR',
  'INVALID_RESPONSE',
] as const;
```

```ts
// src/common/errors.ts (adiciones)
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'LLM_QUOTA_EXCEEDED',
  'LLM_UNAVAILABLE',
  'CATALOG_UNAVAILABLE',
  'CAPACITY_EXCEEDED',
  'INSUFFICIENT_TRACKS',
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;

export class DomainException extends HttpException {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly retryAfterSec?: number;

  constructor(
    code: ErrorCode,
    message: string,
    status: HttpStatus = HttpStatus.INTERNAL_SERVER_ERROR,
    details?: unknown,
    retryAfterSec?: number,
  );
}
```

```ts
// src/agent/gemini-budget.service.ts
export const GEMINI_BUDGET_NOW_TOKEN = Symbol('GEMINI_BUDGET_NOW_TOKEN');

export type GeminiBudgetCheckResult =
  | { readonly available: true }
  | { readonly available: false; readonly retryAfterSec: number };

export type GeminiBudgetConsumeResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSec: number };

export interface GeminiBudgetConsumer {
  checkAvailability(): GeminiBudgetCheckResult;
  tryConsume(): GeminiBudgetConsumeResult;
}

@Injectable()
export class GeminiBudgetService implements GeminiBudgetConsumer {
  constructor(
    @Inject(AppConfigService) config: AppConfigService,
    @Optional() @Inject(GEMINI_BUDGET_NOW_TOKEN) nowFn?: () => number,
  );
  get windowMs(): number;
  get maxCalls(): number;
  checkAvailability(): GeminiBudgetCheckResult;
  tryConsume(): GeminiBudgetConsumeResult;
  reset(): void;
}
```

```ts
// src/playlists/generation-limiter.service.ts
@Injectable()
export class GenerationLimiterService {
  constructor(@Inject(AppConfigService) config: AppConfigService);
  get inFlight(): number;
  get maxConcurrent(): number;
  tryAcquire(): (() => void) | null;
}
```

### Códigos de error y contrato HTTP

| Condición | HTTP Status | `error.code` | Cabecera `Retry-After` |
| --- | :-: | --- | --- |
| Concurrencia global de generaciones saturada (`MAX_CONCURRENT_GENERATIONS`) | `503` | `CAPACITY_EXCEEDED` | No requerida |
| Presupuesto temporal compartido de Gemini agotado (`GEMINI_BUDGET_*`) | `429` | `LLM_QUOTA_EXCEEDED` | Sí (entero `>= 1` en segundos) |
| Cuota upstream de Gemini (`429` / `RESOURCE_EXHAUSTED`) | `429` | `LLM_QUOTA_EXCEEDED` | Omitida (sin cambios) |
| Límite por IP (`ThrottlerGuard`) | `429` | `RATE_LIMITED` | Sí (sin cambios) |

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes) y restauran spies/timers en `afterEach`.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/catalog/deezer.client.spec.ts` (**CA-4**):
    - Verifica `parseRetryAfterMs` y cooldown en `DeezerClient` con reloj inyectable (`DEEZER_NOW_TOKEN`): HTTP `429` con `Retry-After` en segundos válidos, HTTP-date futura válida, `Retry-After` inválido/faltante (usa default), valores extremos acotados a `[min, max]`, y payload JSON de cuota (`code: 4`).
    - Verifica que errores aislados (`500`, `502`, `503`, `404`, `API_ERROR` con `code: 100`, `TIMEOUT`, `NETWORK_ERROR`, `INVALID_RESPONSE`) **no** activan cooldown.
    - Verifica que las búsquedas nuevas **y** las ya encoladas en el semáforo fallan inmediatamente con `COOLDOWN_ACTIVE` sin invocar `fetchFn`, y que al avanzar el reloj hasta vencer el cooldown las búsquedas se reanudan.
  - `src/catalog/catalog.service.spec.ts` (**CA-5**):
    - Con reloj falso y dos lotes (concurrentes y consecutivos), verifica que tras éxitos iniciales seguidos de `429` o código de cuota `4`, no salen nuevas llamadas a `fetchFn` durante la pausa, el lote 1 conserva y devuelve sus éxitos previos, se registra degradación `cooldown_active` (métricas y log estructurado), y tras vencer la pausa el siguiente lote vuelve a resolver normalmente.
  - `src/config/env.schema.spec.ts` (**CA-1**):
    - Actualiza los defaults esperados y valida rangos válidos e inválidos para `MAX_CONCURRENT_GENERATIONS`, `GEMINI_BUDGET_WINDOW_MS` y `GEMINI_BUDGET_MAX_CALLS`, así como getters de `AppConfigService`.
  - `src/common/http-exception.filter.spec.ts` (**CA-2, CA-3**):
    - Verifica que `DomainException` con `retryAfterSec` emite cabecera `Retry-After` y que `CAPACITY_EXCEEDED` (`503`) se serializa con `ErrorEnvelope`.
  - `src/agent/gemini-budget.service.spec.ts` (**CA-2**):
    - Verifica ventana deslizante con reloj inyectable, consumo atómico, cálculo de `retryAfterSec`, `checkAvailability()` no destructivo y recuperación al vencer la ventana.
  - `src/agent/playlist.graph.spec.ts` (**CA-2**):
    - Verifica que `plan_and_propose` y `fill_gaps` comparten el mismo `GeminiBudgetService`: cuando se agota en pase 1 lanza `429 LLM_QUOTA_EXCEEDED` con `retryAfterSec` sin llamar al LLM; cuando se agota antes de `fill_gaps` con pistas válidas en pase 1, omite el reintento (`retryOutcome: 'skipped_budget'`, `llmCalls: 1`) y conserva la selección válida; cuando se agota antes de `fill_gaps` con 0 pistas válidas, lanza `429 LLM_QUOTA_EXCEEDED`.
  - `src/playlists/generation-limiter.service.spec.ts` y `src/playlists/playlists.service.spec.ts` (**CA-1, CA-2**):
    - Verifican máximo de generaciones simultáneas, rechazo temprano `503 CAPACITY_EXCEEDED`, liberación idempotente tras éxito, error, timeout y `AbortError`, y rechazo temprano `429 LLM_QUOTA_EXCEEDED` con `Retry-After` cuando el presupuesto Gemini está agotado (liberando el permiso de concurrencia).
- **E2E (`test/concurrency-and-rate-limits.e2e-spec.ts` — CA-1..CA-6):**
  - Levanta `AppModule` 100% offline con dobles locales (`LLM_PROVIDER_TOKEN`, `DEEZER_FETCH_TOKEN`, `DEEZER_NOW_TOKEN`, `ITUNES_FETCH_TOKEN`, `GEMINI_BUDGET_NOW_TOKEN`) y límites configurados bajos para pruebas deterministas (p. ej. `MAX_CONCURRENT_GENERATIONS=2`, `GEMINI_BUDGET_MAX_CALLS=3`, `GEMINI_BUDGET_WINDOW_MS=60000`, `RATE_LIMIT_MAX=100`).
  - **Concurrencia y liberación (#103):** dispara 3 peticiones concurrentes desde clientes distintos (distinto `X-Forwarded-For` / IP o throttling amplio): 2 entran en vuelo, la 3ra recibe inmediatamente `503 CAPACITY_EXCEEDED` sin invocar al LLM; mientras las 2 siguen activas, `GET /health` responde `200 OK`; tras completar una con error y otra con aborto/desconexión, una nueva petición vuelve a admitirse y completa `200 OK`.
  - **Presupuesto temporal compartido de Gemini (#103):** consume el presupuesto entre clientes y ambas vueltas (`plan_and_propose` + `fill_gaps`); verifica degradación a `200` parcial (`retryOutcome: 'skipped_budget'`) cuando se agota justo antes de `fill_gaps`, rechazo temprano `429 LLM_QUOTA_EXCEEDED` con cabecera `Retry-After` al llegar una nueva petición (manteniendo `GET /health` en `200 OK`), y recuperación al avanzar `GEMINI_BUDGET_NOW_TOKEN`.
  - **Cooldown de Deezer entre dos lotes (#104):** con reloj falso (`DEEZER_NOW_TOKEN`), verifica que tras un `429` con `Retry-After` en medio de una generación se conservan las pistas ya resueltas, no salen nuevas consultas a Deezer durante la pausa ni en una segunda solicitud concurrente/consecutiva, y las búsquedas se reanudan al avanzar el reloj.
  - **Conformidad OpenAPI:** valida las respuestas `503 CAPACITY_EXCEEDED` y `429 LLM_QUOTA_EXCEEDED` contra `openapi/openapi.json` usando `assertMatchesOpenApiResponse`.
