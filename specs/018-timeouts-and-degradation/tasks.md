# Tasks — 018-timeouts-and-degradation

- Issue: #71
- Rama: feat/018-timeouts-and-degradation

## Tareas

- [x] **T1 — Configurar `REQUEST_TIMEOUT_MS` y código de error `REQUEST_TIMEOUT` (504)**
  - `cubre:` CA-1
  - `archivos:` `src/config/env.schema.ts`, `src/config/app-config.service.ts`, `.env.example`, `src/common/errors.ts`, `src/playlists/playlists.controller.ts`, `openapi/openapi.json`, `src/config/env.schema.spec.ts`, `src/playlists/playlists.controller.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** actualiza `src/config/env.schema.spec.ts` para cubrir `REQUEST_TIMEOUT_MS` (default `25000`, override válido, rechazo de valores fuera de `1000..120000` o no enteros, y `AppConfigService.requestTimeoutMs`), y verifica en `src/playlists/playlists.controller.spec.ts` que `ERROR_CODES` incluye `REQUEST_TIMEOUT` y que el response `504` mantiene `ErrorEnvelopeDto`.
    - **Implementador:** agrega `REQUEST_TIMEOUT_MS` en `src/config/env.schema.ts` + getter `requestTimeoutMs` en `src/config/app-config.service.ts` + entrada documentada en `.env.example`; agrega `'REQUEST_TIMEOUT'` a `ERROR_CODES` en `src/common/errors.ts`; actualiza la descripción de `@ApiGatewayTimeoutResponse` en `src/playlists/playlists.controller.ts` y regenera `openapi/openapi.json` ejecutando `pnpm openapi:export`.

- [x] **T2 — Semáforo global de Deezer (`AsyncSemaphore`) y soporte de `AbortSignal` en clientes de catálogo**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/concurrency.ts`, `src/catalog/deezer.types.ts`, `src/catalog/deezer.client.ts`, `src/catalog/itunes.types.ts`, `src/catalog/itunes.client.ts`, `src/catalog/index.ts`, `src/catalog/concurrency.spec.ts`, `src/catalog/deezer.client.spec.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** agrega unitarios en `src/catalog/concurrency.spec.ts` (`AsyncSemaphore` FIFO, límite en vuelo, liberación idempotente, cancelación en cola por `AbortSignal`, `mapWithConcurrency` con `{ signal }`), en `src/catalog/deezer.client.spec.ts` (límite compartido entre llamadas concurrentes sobre la misma instancia de `DeezerClient`, aborto en cola y en `fetch`, preservación de `DeezerClientError('TIMEOUT')` en timeout individual) y en `src/catalog/itunes.client.spec.ts` (aborto previo sin consumir cuota de 20 req/min y aborto durante `fetch` devolviendo `null`).
    - **Implementador:** implementa `AsyncSemaphore` y `options?: MapWithConcurrencyOptions` en `src/catalog/concurrency.ts` (re-exportado en `src/catalog/index.ts`), añade `signal?: AbortSignal` a `DeezerSearchOptions` e `ItunesSearchOptions`, integra `AsyncSemaphore(this.config.catalogConcurrency)` y señal combinada en `DeezerClient.searchTracks`, y propaga `options.signal` en `ItunesClient.findFallback`/`search`.

- [x] **T3 — Propagar presupuesto global (`AbortSignal` + `deadlineAtMs`) en `CatalogService`, grafo y `PlaylistsService`**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/playlist.graph.ts`, `src/playlists/playlists.service.ts`, `src/catalog/concurrency.spec.ts`, `src/catalog/catalog.service.spec.ts`, `src/agent/nodes/resolve-catalog.node.spec.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`, `src/agent/playlist.graph.spec.ts`, `src/playlists/playlists.service.spec.ts`, `test/app.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza el `expectTypeOf<CatalogResolveOptions>()` exacto en `src/catalog/concurrency.spec.ts` (añadiendo `signal?: AbortSignal` y `deadlineAtMs?: number`); agrega tests en `src/catalog/catalog.service.spec.ts` (propagación de `signal` sin mutar `options`, aborto global propagado como `AbortError` sin enmascarar como `503`, degradación parcial ante timeouts individuales, y omisión del fallback de iTunes cuando `deadlineAtMs` deja menos de `1000` ms), `src/agent/nodes/resolve-catalog.node.spec.ts` (reenvío de `config?.signal` y `config?.configurable?.deadlineAtMs`, y propagación ante aborto), `src/agent/nodes/fill-gaps.node.spec.ts` (omisión del retry LLM cuando `validatedTracks.length > 0` y `config.configurable.deadlineAtMs - now() < 2000` ms devolviendo `{ retryCount: retryCount + 1, pendingProposals: [] }`), `src/agent/playlist.graph.spec.ts` (mapeo de `AbortError` en `graph.invoke` a `DomainException('REQUEST_TIMEOUT', 504)` y paso de `deadlineAtMs` en `configurable`), `src/playlists/playlists.service.spec.ts` (inyección de `AppConfigService`, paso de `{ signal, deadlineAtMs }`, vencimiento de `requestTimeoutMs` → `504 REQUEST_TIMEOUT`, preservación de errores previos al timeout y limpieza de timer), y actualiza la aserción de `runMock` en `test/app.e2e-spec.ts`.
    - **Implementador:** agrega `CATALOG_MIN_ITUNES_BUDGET_MS`, `signal?: AbortSignal` y `deadlineAtMs?: number` a `CatalogResolveOptions`; agrega `deadlineAtMs?: number` a `PlaylistGraphRunOptions` (propagado vía `configurable.deadlineAtMs` a `graph.invoke`); propaga y respeta `signal`/`deadlineAtMs` en `CatalogService.resolveBatch`, `createResolveCatalogNode` y `createFillGapsNode` (`FILL_GAPS_MIN_REMAINING_BUDGET_MS = 2_000`); mapea `AbortError` a `504 REQUEST_TIMEOUT` en `PlaylistGraphRunner.run`; e implementa el presupuesto total `config.requestTimeoutMs` con `AbortController` + `deadlineAtMs` + limpieza de timer en `PlaylistsService.generate`.

- [x] **T4 — Suite E2E offline de timeouts globales, degradación parcial y concurrencia compartida en Deezer**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `test/resilience.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `test/resilience.e2e-spec.ts` levantando `AppModule` con mocks offline inyectados en las fronteras externas (`LLM_PROVIDER_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `ITUNES_NOW_TOKEN`) y verificando: (1) timeout global por Gemini lento → `504 REQUEST_TIMEOUT` + aborto de señal; (2) timeout global por Deezer lento → `504 REQUEST_TIMEOUT` + aborto de `fetch`; (3) degradación parcial con timeouts en parte de Deezer y en iTunes → `200 OK` con playlist válida y `previewSource: 'none'`; (4) 3 requests simultáneos a `POST /playlists/generate` con `CATALOG_CONCURRENCY=3` nunca superan 3 llamadas concurrentes a Deezer y completan `200 OK`.
    - **Implementador:** verifica que toda la suite E2E pase en verde sin llamadas reales a red y corrige cualquier integración faltante en DI o propagación de señales si algún escenario de `test/resilience.e2e-spec.ts` falla.

- [x] **T5 — Cierre Gate 2: timer de Deezer post-semáforo, acote de timeout Deezer por `deadlineAtMs` y fast-path de `createRequestTimeout`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/concurrency.ts`, `src/catalog/deezer.client.ts`, `src/catalog/catalog.service.ts`, `src/catalog/concurrency.spec.ts`, `src/catalog/deezer.client.spec.ts`, `src/catalog/catalog.service.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Hallazgo Auditor #1 (`src/catalog/deezer.client.ts`):** pasar solo `options.signal` a `this.semaphore.run(..., options.signal)` y crear `createRequestTimeout(timeoutMs, options.signal)` **dentro** del callback de `semaphore.run` (tras adquirir el permiso), evitando `TIMEOUT` espurios por tiempo de espera en cola bajo carga concurrente. Mantener que si `options.signal` aborta mientras espera en cola se propaga `AbortError` sin consumir slot.
    - **Hallazgo Auditor #2 (`src/catalog/catalog.service.ts`):** cuando `options.deadlineAtMs !== undefined`, acotar `deezerOptions.timeoutMs` al presupuesto restante (`Math.min(configuredDeezerTimeout, Math.max(1, remainingMs))`, usando `options.deezerOptions?.timeoutMs ?? this.config.httpTimeoutMs` como base) para que una búsqueda individual de Deezer no sobrepase innecesariamente el deadline global.
    - **Observación Evaluador T2 (`src/catalog/concurrency.ts`):** en `createRequestTimeout`, si `external?.aborted` es `true`, abortar el `controller` inmediatamente y devolver `cleanup: () => {}` sin llamar a `setTimeout`.
    - **Tester:** añade/ajusta unitarios en `src/catalog/concurrency.spec.ts` (verifica que `createRequestTimeout` no registra `setTimeout` cuando `external` ya está abortada), `src/catalog/deezer.client.spec.ts` (verifica que el tiempo en cola del semáforo no dispara `TIMEOUT` local antes de iniciar `fetch`, y que el aborto por `options.signal` en cola sigue cancelando sin fugar slots), y `src/catalog/catalog.service.spec.ts` (verifica que `deezerOptions.timeoutMs` se acota al presupuesto restante cuando `deadlineAtMs` es menor que el timeout configurado).
    - **Implementador:** aplica los 3 cambios en `concurrency.ts`, `deezer.client.ts` y `catalog.service.ts` dejando `lint`, `typecheck`, `test` y `test:e2e` en verde.
