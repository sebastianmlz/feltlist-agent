# Requirements — 024-concurrency-and-provider-rate-limits

## Objetivo

Controlar la saturación global del proceso y la cuota compartida de proveedores externos en `feltlist-agent`, cubriendo los issues **#103** y **#104** (PR 5 del plan post-MVP): acotar el máximo de generaciones de playlists simultáneas y el presupuesto temporal compartido de llamadas a Gemini entre todos los clientes y ambas vueltas del grafo (`plan_and_propose` y `fill_gaps`), e introducir una pausa (cooldown) compartida y acotada en `DeezerClient` ante HTTP `429` o código de cuota de Deezer (`code: 4`) para frenar búsquedas en cola sin perder éxitos previos.

## Alcance

- **Incluye:**
  - **#103 (Acotar generaciones simultáneas y uso compartido de Gemini entre clientes):**
    - Añadir variables de entorno configurables y validadas con Zod en `src/config/`:
      - `MAX_CONCURRENT_GENERATIONS` (entero `1..50`, default `3`): máximo de generaciones de playlists en vuelo simultáneamente en el proceso.
      - `GEMINI_BUDGET_WINDOW_MS` (entero `>= 1000`, default `60000`): duración de la ventana deslizante del presupuesto compartido de Gemini en milisegundos.
      - `GEMINI_BUDGET_MAX_CALLS` (entero `>= 1`, default `5`): máximo de llamadas a Gemini permitidas por ventana deslizante compartida entre todos los clientes y entre ambas vueltas (`plan_and_propose` y `fill_gaps`).
    - Documentar estas variables en `.env.example` y el alcance por proceso (multi-réplica) en `docs/architecture.md`.
    - Implementar admisión no bloqueante (rechazo temprano, fail-fast) de generaciones simultáneas mediante `GenerationLimiterService`, garantizando liberación idempotente del permiso tras éxito, error (`DomainException` o error inesperado), timeout (`REQUEST_TIMEOUT`) o desconexión/aborto del cliente (`AbortError`).
    - Implementar presupuesto temporal compartido de Gemini mediante `GeminiBudgetService` (ventana deslizante en memoria con reloj inyectable para pruebas), consumido atómicamente antes de invocar al LLM tanto en `plan_and_propose` (vuelta 1) como en `fill_gaps` (vuelta 2), y verificado tempranamente en admisión (`PlaylistsService.generate`) antes de iniciar el grafo.
    - En `fill_gaps` (vuelta 2), si el presupuesto compartido de Gemini está agotado y ya existen pistas válidas de la vuelta 1 (`state.validatedTracks.length > 0`), omitir la segunda llamada LLM sin lanzar error global (`retryOutcome: 'skipped_budget'`, `llmCallsDelta` sin incrementar) y preservar la selección válida de la primera vuelta; si no hay pistas válidas, rechazar con `429 LLM_QUOTA_EXCEEDED` y `Retry-After`.
    - Documentar los rechazos tempranos en el contrato HTTP y regenerar `openapi/openapi.json` con `pnpm openapi:export`:
      - Concurrencia global saturada → HTTP `503 Service Unavailable`, código `CAPACITY_EXCEEDED` (nuevo valor en `ERROR_CODES` y `ErrorDetailDto`, ejemplo en `@ApiServiceUnavailableResponse` de `PlaylistsController`).
      - Presupuesto temporal compartido de Gemini agotado → HTTP `429 Too Many Requests`, código `LLM_QUOTA_EXCEEDED` con cabecera `Retry-After` en segundos (actualizando descripción y ejemplo de `@ApiTooManyRequestsResponse` en `PlaylistsController`).
    - Mantener `GET /health` disponible (`200 OK`) en todo momento incluso cuando la concurrencia de generaciones está saturada o el presupuesto compartido de Gemini está agotado.
  - **#104 (Detener búsquedas encoladas de Deezer durante límites de cuota del proveedor):**
    - Implementar una pausa (cooldown) compartida por instancia de `DeezerClient` (y por tanto entre todos los lotes concurrentes o consecutivos del proceso) activada únicamente ante HTTP `429` o código de error de cuota de Deezer (`DEEZER_QUOTA_ERROR_CODE = 4`).
    - Respetar cabecera `Retry-After` válida (segundos enteros no negativos o HTTP-date futura válida), acotando siempre la duración al rango `[DEEZER_MIN_COOLDOWN_MS, DEEZER_MAX_COOLDOWN_MS]` (`1_000..60_000` ms) y usando `DEEZER_DEFAULT_COOLDOWN_MS` (`5_000` ms) cuando falte o sea inválida.
    - Distinguir cuota (`429` y código Deezer `4`) de errores aislados (`HTTP_ERROR` 500/502/503/404, `API_ERROR` con `code !== 4`, `TIMEOUT`, `NETWORK_ERROR`, `INVALID_RESPONSE`), que **nunca** deben activar ni extender el cooldown.
    - Evitar el despacho de búsquedas nuevas a `fetchFn` mientras el cooldown esté activo, verificando tanto antes de entrar al semáforo como dentro del semáforo justo antes de ejecutar la petición HTTP (cortando también búsquedas que ya esperaban turno en la cola del semáforo).
    - Conservar las pistas ya resueltas con éxito antes de que se dispare el cooldown dentro del mismo lote (`CatalogService.resolveBatch`), registrar la degradación estructurada `COOLDOWN_ACTIVE` / `cooldown_active` sin distorsionar métricas de latencia HTTP, y reanudar automáticamente las búsquedas en cuanto venza el cooldown.
  - Todas las pruebas 100% offline con dobles locales y reloj controlado; cero dependencias npm nuevas.
- **No incluye (para después):**
  - Coordinación distribuida entre múltiples réplicas (Redis u otro store compartido externo); se documenta explícitamente el alcance por proceso y cómo dimensionar con `N` réplicas.
  - Cola de espera con backpressure para generaciones excedentes (se exige rechazo temprano con código documentado).
  - Cambios en `src/catalog/itunes.client.ts` más allá de reutilizar el helper puro de parseo de `Retry-After` sin alterar su comportamiento existente.
  - Drenaje de generaciones durante apagado del proceso (`#122`).

## Criterios de aceptación

- **CA-1 (#103 — Configuración validada y límite de generaciones simultáneas con liberación garantizada):** Dadas las variables `MAX_CONCURRENT_GENERATIONS`, `GEMINI_BUDGET_WINDOW_MS` y `GEMINI_BUDGET_MAX_CALLS` validadas por `parseEnv`:
  - con clientes simulados concurrentes superando `MAX_CONCURRENT_GENERATIONS`, solo se ejecutan en paralelo como máximo `MAX_CONCURRENT_GENERATIONS` generaciones y las excedentes reciben rechazo temprano HTTP `503` con `error.code === 'CAPACITY_EXCEEDED'` sin invocar el grafo ni a Gemini;
  - al finalizar una generación con éxito, con error (`DomainException` o excepción inesperada), con timeout (`504 REQUEST_TIMEOUT`) o con aborto/desconexión del cliente (`AbortError`), el permiso se libera inmediatamente y la siguiente solicitud vuelve a ser admitida;
  - `GET /health` responde `200 OK` incluso mientras todas las plazas de generación están ocupadas.
- **CA-2 (#103 — Presupuesto temporal compartido de Gemini entre clientes y ambas vueltas):** Dado un límite configurado de `GEMINI_BUDGET_MAX_CALLS` por ventana `GEMINI_BUDGET_WINDOW_MS` con reloj controlado:
  - las llamadas de `plan_and_propose` (vuelta 1) y `fill_gaps` (vuelta 2) de distintos clientes consumen del mismo presupuesto compartido por proceso;
  - cuando el presupuesto se agota antes de iniciar una nueva generación (o en `plan_and_propose`), se rechaza tempranamente con HTTP `429`, `error.code === 'LLM_QUOTA_EXCEEDED'` y cabecera `Retry-After` en segundos (`>= 1`), sin invocar al proveedor LLM y liberando el permiso de concurrencia;
  - cuando el presupuesto se agota justo antes de `fill_gaps` y ya existen pistas válidas de la vuelta 1, no se llama a Gemini, se devuelve `200 OK` conservando la selección válida del pase 1 con `metrics.retryOutcome === 'skipped_budget'` y `metrics.llmCalls === 1`;
  - cuando avanza el reloj y expira la ventana deslizante, el presupuesto se recupera y las nuevas solicitudes vuelven a admitirse;
  - `GET /health` permanece `200 OK` con el presupuesto de Gemini agotado.
- **CA-3 (#103 — Contrato HTTP, OpenAPI y documentación multi-réplica):**
  - `ERROR_CODES`, `ErrorDetailDto`, `PlaylistsController` (`@ApiServiceUnavailableResponse` y `@ApiTooManyRequestsResponse`) y `openapi/openapi.json` (regenerado con `pnpm openapi:export`) documentan `CAPACITY_EXCEEDED` (`503`) y `LLM_QUOTA_EXCEEDED` (`429`, indicando cuándo incluye `Retry-After`);
  - `test/app.e2e-spec.ts` y `test/openapi-contract.e2e-spec.ts` pasan validando paridad exacta con `openapi/openapi.json`;
  - `docs/architecture.md` y `.env.example` documentan explícitamente las variables y que los límites de concurrencia, presupuesto Gemini y cooldown de Deezer son por proceso (en `N` réplicas, la capacidad agregada es `N × límite` y requiere dividir cuotas por réplica o migrar a un store compartido).
- **CA-4 (#104 — Pausa compartida y acotada en `DeezerClient` respetando `Retry-After` y distinguiendo errores aislados):** Dado `DeezerClient` con reloj inyectable (`DEEZER_NOW_TOKEN`):
  - ante HTTP `429` (con `Retry-After` en segundos válidos o HTTP-date futura válida) o respuesta JSON de cuota de Deezer (`error.code === 4`), activa una pausa compartida acotada a `[DEEZER_MIN_COOLDOWN_MS, DEEZER_MAX_COOLDOWN_MS]`, usando `DEEZER_DEFAULT_COOLDOWN_MS` si `Retry-After` falta o es inválido;
  - ante errores aislados (`500`/`502`/`503`/`404`, `API_ERROR` con `code !== 4`, `TIMEOUT`, `NETWORK_ERROR`, `INVALID_RESPONSE`), **no** activa ni extiende el cooldown y las búsquedas posteriores continúan normalmente;
  - durante la pausa activa (`now < cooldownUntil`), cualquier búsqueda nueva o ya encolada en el semáforo falla inmediatamente con `DeezerClientError('COOLDOWN_ACTIVE', ...)` sin invocar `fetchFn`.
- **CA-5 (#104 — Dos lotes con reloj falso: sin búsquedas nuevas en pausa, éxitos previos conservados y reanudación al vencer):** Dado `CatalogService` + `DeezerClient` con reloj falso y dos lotes (concurrentes o consecutivos):
  - cuando el lote 1 resuelve pistas con éxito y luego recibe HTTP `429` o código de cuota `4`, las propuestas restantes del lote 1 y todas las del lote 2 no disparan ninguna llamada nueva a `fetchFn` durante la pausa;
  - el lote 1 conserva y devuelve las pistas ya resueltas previamente (sin lanzar `CATALOG_UNAVAILABLE`), registrando degradación `cooldown_active` en métricas y logs estructurados;
  - al avanzar el reloj hasta vencer el cooldown (`now >= cooldownUntil`), un nuevo lote reanuda las búsquedas contra Deezer normalmente.
- **CA-6 (Calidad, no regresión y pruebas 100% offline):**
  - `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e` pasan en verde sin llamadas reales a Gemini, Deezer ni iTunes.

## Casos límite y errores

- **Desconexión o timeout antes/durante la ejecución en `PlaylistsService`:** si `options.signal` ya llega abortada, lanza `AbortError` sin adquirir permiso ni consumir presupuesto; si se aborta en vuelo o vence `requestTimeoutMs`, el `finally` libera el permiso de concurrencia exactamente una vez.
- **Llamadas concurrentes en el último slot del presupuesto Gemini:** `tryConsume()` es síncrono (sin `await` antes de registrar el timestamp), por lo que dos peticiones simultáneas no pueden sobrepasar `GEMINI_BUDGET_MAX_CALLS` por condición de carrera.
- **`Retry-After` extremo o malformado en Deezer:** `Retry-After: 0` se acota al mínimo (`1_000 ms`); `Retry-After: 999999` se acota al máximo (`60_000 ms`); `Retry-After: -5`, `abc` o fecha pasada usan `DEEZER_DEFAULT_COOLDOWN_MS` (`5_000 ms`).
- **Múltiples 429 en vuelo simultáneo en Deezer:** si dos peticiones que ya estaban en vuelo reciben `429` con distintos `Retry-After`, `cooldownUntil = Math.max(cooldownUntil, now + cooldownMs)` conserva siempre la ventana más conservadora sin acortar una pausa ya activa.
- **Lote entero bloqueado por cooldown de Deezer:** si un lote comienza cuando el cooldown ya está activo y todas sus propuestas fallan por `COOLDOWN_ACTIVE` (`failedCount === valid.length`), `CatalogService.resolveBatch` lanza `503 CATALOG_UNAVAILABLE` (y en vuelta 2, `resolve_catalog` conserva las pistas válidas de la vuelta 1).
- **Aislamiento entre tests en `playlists-e2e.harness.ts`:** el harness compartido entre tests de `test/playlists.e2e-spec.ts` provee `DEEZER_NOW_TOKEN` y `GEMINI_BUDGET_NOW_TOKEN` conectados al reloj virtual y avanza el reloj en `reset()` más allá de las ventanas máximas para evitar contaminación entre casos.
