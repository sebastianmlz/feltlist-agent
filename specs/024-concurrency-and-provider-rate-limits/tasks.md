# Tasks — 024-concurrency-and-provider-rate-limits

- Issues: #103, #104
- Rama: feat/024-concurrency-and-provider-rate-limits

## Tareas

- [x] **T1 — (#104) Cooldown compartido y acotado en `DeezerClient` con soporte `Retry-After` y distinción de errores aislados**
  - `cubre:` CA-4, CA-6
  - `archivos:` `src/catalog/retry-after.ts`, `src/catalog/deezer.types.ts`, `src/catalog/deezer.client.ts`, `src/catalog/deezer.client.spec.ts`, `src/catalog/itunes.client.ts`, `src/catalog/index.ts`, `test/support/playlists-e2e.harness.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** amplía `src/catalog/deezer.client.spec.ts` usando `DEEZER_NOW_TOKEN` y `DEEZER_RATE_LIMIT_OPTIONS_TOKEN` para cubrir: (a) activación de cooldown ante HTTP `429` (respetando `Retry-After` en segundos o HTTP-date futura, acotado a `[min, max]`, y fallback por defecto si falta o es inválido) y ante payload de cuota Deezer (`code: 4`); (b) no activación de cooldown ante errores aislados (`500`, `502`, `503`, `404`, `API_ERROR` con `code !== 4`, `TIMEOUT`, `NETWORK_ERROR`, `INVALID_RESPONSE`); (c) rechazo inmediato `DeezerClientError('COOLDOWN_ACTIVE')` sin llamar a `fetchFn` tanto para búsquedas nuevas como para búsquedas ya encoladas en el semáforo; (d) reanudación automática al avanzar el reloj más allá del cooldown.
    - **Implementador:** crea `src/catalog/retry-after.ts` (`parseRetryAfterMs`), lo reutiliza en `ItunesClient` y `DeezerClient`, añade `COOLDOWN_ACTIVE`, `DEEZER_NOW_TOKEN`, `DEEZER_RATE_LIMIT_OPTIONS_TOKEN` y constantes de cooldown en `deezer.types.ts`, implementa el cooldown compartido con doble verificación (pre-semáforo y post-semáforo) en `DeezerClient`, re-exporta los nuevos símbolos en `src/catalog/index.ts` y conecta `DEEZER_NOW_TOKEN` al reloj virtual en `test/support/playlists-e2e.harness.ts`.

- [x] **T2 — (#104) Integración del cooldown de Deezer en `CatalogService` preservando éxitos previos entre dos lotes**
  - `cubre:` CA-5, CA-6
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade pruebas en `src/catalog/catalog.service.spec.ts` con reloj falso (`DEEZER_NOW_TOKEN`) y dos lotes (concurrentes y consecutivos) comprobando que: (a) al dispararse HTTP `429` o código de cuota `4` tras éxitos iniciales, no salen nuevas búsquedas a `fetchFn` durante la pausa; (b) el lote 1 conserva y devuelve las pistas ya resueltas previamente; (c) se registran logs estructurados `COOLDOWN_ACTIVE` y métrica de degradación `cooldown_active` sin distorsionar latencias HTTP; (d) un lote que inicia ya en cooldown y no resuelve pistas devuelve `503 CATALOG_UNAVAILABLE`; (e) al avanzar el reloj y vencer la pausa, un nuevo lote vuelve a resolver normalmente.
    - **Implementador:** actualiza `CatalogService.searchDeezer` para mapear `DeezerClientError('COOLDOWN_ACTIVE')` a degradación `cooldown_active` + log estructurado `COOLDOWN_ACTIVE` (sin emitir `recordProviderCall`), preservando el comportamiento de conservación de éxitos previos en `resolveBatch`.

- [x] **T3 — (#103) Configuración por proceso, `Retry-After` en `DomainException` y presupuesto temporal compartido de Gemini en el grafo**
  - `cubre:` CA-1, CA-2, CA-6
  - `archivos:` `src/config/env.schema.ts`, `src/config/app-config.service.ts`, `src/config/env.schema.spec.ts`, `.env.example`, `src/common/errors.ts`, `src/common/http-exception.filter.ts`, `src/common/http-exception.filter.spec.ts`, `src/agent/gemini-budget.service.ts`, `src/agent/gemini-budget.service.spec.ts`, `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/playlist.graph.ts`, `src/agent/playlist.graph.spec.ts`, `src/agent/agent.module.ts`, `src/agent/index.ts`, `test/support/playlists-e2e.harness.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza `env.schema.spec.ts` (nuevas variables y defaults), amplía `http-exception.filter.spec.ts` (emisión de cabecera `Retry-After` desde `DomainException`), crea `src/agent/gemini-budget.service.spec.ts` (ventana deslizante con reloj inyectable, consumo atómico, `retryAfterSec`, expiración) y amplía `src/agent/playlist.graph.spec.ts` (presupuesto compartido entre `plan_and_propose` y `fill_gaps`: rechazo temprano `429 LLM_QUOTA_EXCEEDED` con `retryAfterSec` en pase 1 o pase 2 sin pistas válidas, y degradación limpia `retryOutcome: 'skipped_budget'` conservando pase 1 cuando se agota justo antes de `fill_gaps`).
    - **Implementador:** añade `MAX_CONCURRENT_GENERATIONS`, `GEMINI_BUDGET_WINDOW_MS` y `GEMINI_BUDGET_MAX_CALLS` en `env.schema.ts`, `AppConfigService` y `.env.example`; añade el parámetro opcional `retryAfterSec` en `DomainException` y la cabecera `Retry-After` en `HttpExceptionFilter` (sin alterar aún `ERROR_CODES` ni `openapi/openapi.json` para mantener E2E verde en este commit); implementa `GeminiBudgetService` en `AgentModule`, lo integra en `plan_and_propose`, `fill_gaps` y `PlaylistGraphRunner`, y conecta `GEMINI_BUDGET_NOW_TOKEN` en `test/support/playlists-e2e.harness.ts`.

- [x] **T4 — (#103, #104) Admisión de concurrencia en `PlaylistsService`, contrato OpenAPI (`CAPACITY_EXCEEDED`), documentación multi-réplica y suite E2E offline**
  - `cubre:` CA-1, CA-2, CA-3, CA-5, CA-6
  - `archivos:` `src/common/errors.ts`, `src/common/http-exception.filter.spec.ts`, `src/playlists/generation-limiter.service.ts`, `src/playlists/generation-limiter.service.spec.ts`, `src/playlists/playlists.service.ts`, `src/playlists/playlists.service.spec.ts`, `src/playlists/playlists.controller.ts`, `src/playlists/playlists.module.ts`, `src/playlists/index.ts`, `openapi/openapi.json`, `docs/architecture.md`, `test/concurrency-and-rate-limits.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** añade cobertura de `CAPACITY_EXCEEDED` (`503`) en `http-exception.filter.spec.ts`, crea `src/playlists/generation-limiter.service.spec.ts`, amplía `src/playlists/playlists.service.spec.ts` (límite de concurrencia, rechazo temprano `503 CAPACITY_EXCEEDED`, liberación idempotente tras éxito/error/timeout/aborto, y rechazo temprano `429 LLM_QUOTA_EXCEEDED` con `retryAfterSec` cuando el presupuesto Gemini está agotado) y crea `test/concurrency-and-rate-limits.e2e-spec.ts` verificando E2E offline: concurrencia simultánea con clientes concurrentes, liberación tras error y aborto, `GET /health` disponible bajo saturación y cuota agotada, presupuesto compartido Gemini entre vueltas con reloj controlado, cooldown de Deezer entre dos lotes conservando éxitos previos, y validación contra `openapi/openapi.json`.
    - **Implementador:** añade `CAPACITY_EXCEEDED` a `ERROR_CODES`, implementa `GenerationLimiterService`, integra admisión temprana de concurrencia y disponibilidad de presupuesto Gemini en `PlaylistsService` y `PlaylistsModule`, actualiza decoradores Swagger en `PlaylistsController`, regenera `openapi/openapi.json` ejecutando `pnpm openapi:export`, documenta el alcance por proceso con varias réplicas en `docs/architecture.md`, y verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.

- [x] **T5 — (#103, #104) Ajustes de cierre Gate 2: verificación de aborto previo a `tryConsume`, acote de `defaultCooldownMs` y espera determinista en E2E**
  - `cubre:` CA-1, CA-2, CA-4, CA-6
  - `archivos:` `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/playlist.graph.spec.ts`, `src/catalog/deezer.client.ts`, `src/catalog/deezer.client.spec.ts`, `test/concurrency-and-rate-limits.e2e-spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade un test unitario en `src/agent/playlist.graph.spec.ts` (o en los specs de nodos) verificando que una señal ya abortada (`AbortController.abort()`) en `plan_and_propose` y `fill_gaps` no consume ningún slot de `GeminiBudgetService`; añade un test en `src/catalog/deezer.client.spec.ts` verificando que `defaultCooldownMs` fuera de `[minCooldownMs, maxCooldownMs]` queda acotado a dicho rango, y reemplaza el import dinámico de `parseRetryAfterMs` por un import estático; reemplaza el `setTimeout(25)` fijo tras abortar cliente 2 en `test/concurrency-and-rate-limits.e2e-spec.ts` por una espera determinista sobre el drenaje del `GenerationLimiterService` (`inFlight`).
    - **Implementador:** chequea `config?.signal?.throwIfAborted()` (o `throwIfAborted`) antes de `geminiBudget.tryConsume()` en `plan-and-propose.node.ts` y `fill-gaps.node.ts`; acota `defaultCooldownMs` a `[minCooldownMs, maxCooldownMs]` en el constructor de `DeezerClient`; verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.
