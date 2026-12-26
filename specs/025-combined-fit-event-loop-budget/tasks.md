# Tasks — 025-combined-fit-event-loop-budget

- Issue: #105
- Rama: feat/025-combined-fit-event-loop-budget

## Tareas

- [x] **T1 — (#105) Benchmark offline reproducible de `duration-popularity-fit` (p95, memoria y demora del event loop)**
  - `cubre:` CA-1, CA-5
  - `archivos:` `src/agent/nodes/duration-popularity-fit.bench.ts`, `src/agent/nodes/duration-popularity-fit.bench.cli.ts`, `src/agent/nodes/duration-popularity-fit.bench.spec.ts`, `package.json`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `src/agent/nodes/duration-popularity-fit.bench.spec.ts` cubriendo: (a) determinismo de `createSeededTrackPool` con duraciones y ranks variados; (b) cobertura de `FIT_BENCHMARK_SCENARIOS` para casos típicos y máximos (hasta `150` pistas, `50` pistas objetivo y `14_400 s`); (c) `computePercentile`; (d) ejecución offline de `runFitBenchmark` (con `globalThis.fetch` bloqueado) validando latencia (`minMs`, `p50Ms`, `p95Ms`, `maxMs`), memoria (`heapUsedDeltaBytes`, `peakHeapUsedBytes`, `rssDeltaBytes`, `peakRssBytes`), demora de timer concurrente (`concurrentTimerDelayP95Ms`, `concurrentTimerDelayMaxMs`) y evaluación `withinBudget`; (e) `parseFitBenchCliArgs` (flags válidos e inválidos) y `formatFitBenchmarkReport`.
    - **Implementador:** implementa `src/agent/nodes/duration-popularity-fit.bench.ts` (PRNG Mulberry32 determinista, escenarios típicos y máximos, `DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50`, `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200`, `runFitBenchmark`, `measureConcurrentHealthDelay` y `formatFitBenchmarkReport`), crea `src/agent/nodes/duration-popularity-fit.bench.cli.ts` y añade el script `"bench:fit": "nest build && node dist/agent/nodes/duration-popularity-fit.bench.cli.js"` en `package.json`. Antes de cerrar T1, ejecuta el benchmark sobre la implementación actual para registrar la línea base real (p95, memoria y demora del event loop) en el entorno.

- [x] **T2 — (#105) Oráculo exhaustivo y optimización síncrona acotada de `chooseSubset`**
  - `cubre:` CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/nodes/duration-popularity-fit.ts`, `src/agent/nodes/duration-popularity-fit.oracle.spec.ts`
  - `complejidad:` alta
  - Qué cambia y por qué:
    - **Tester:** crea `src/agent/nodes/duration-popularity-fit.oracle.spec.ts` con un oráculo exhaustivo de fuerza bruta sobre pools pequeños (`n = 4..14`) verificando equivalencia exacta (mismo subconjunto y mismo `gapReport`) en modo solo duración y modo combinado (`hits`, `balanced`, `discovery`, empates de `popularityRank`, bordes `±5%`, déficit, overshoot y empates lexicográficos); añade también pruebas para el caso máximo (`150` pistas con duraciones variadas, `targetTrackCount = 50`, `targetDurationSec = 14_400 s`) verificando `50` pistas exactas, orden original preservado, suma en `[13_680, 15_120]`, selección correcta de bits límite (`31, 63, 95, 127, 149`), inmutabilidad (`deepFreeze`), determinismo y ejecución dentro de `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS`.
    - **Implementador:** optimiza `chooseSubset` en `src/agent/nodes/duration-popularity-fit.ts` mediante buffers planos `TypedArray` (`Int32Array`, `Float64Array`, `Uint32Array` por palabras de 32 bits sin `BigInt` en el bucle interno), seguimiento de rango activo `[rowMin, rowMax]` con `overflow` separado, evaluación directa en la última fila de modo combinado (`k === count`) y escalado determinista de `step` acotado por `COMBINED_DP_WORK_BUDGET` (`4_000_000`) únicamente cuando el espacio 2D combinado excede el presupuesto (manteniendo `step = 1` exacto en todo modo solo duración `<= 72_000 s` y en todos los pools pequeños/típicos combinados). Mantiene 100% síncronas todas las funciones públicas de `duration-popularity-fit.ts` sin alterar firmas ni reglas de la spec `011`.

- [ ] **T3 — (#105) Verificación E2E offline de latencia concurrente de `GET /health` bajo ajuste combinado máximo**
  - `cubre:` CA-1, CA-2, CA-4, CA-5
  - `archivos:` `test/combined-fit-event-loop.e2e-spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** crea `test/combined-fit-event-loop.e2e-spec.ts` 100% offline sobre una instancia NestJS efímera en `127.0.0.1` (sin llamadas reales a proveedores) probando: (a) `measureConcurrentHealthDelay` disparando `GET /health` concurrentemente con `selectTracksByDurationAndPopularity` en el caso máximo (`150` pistas variadas, `targetTrackCount = 50`, `targetDurationSec = 14_400 s`), verificando `statusCode === 200`, `latencyMs <= COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS` y selección válida de `50` pistas en `±5%`; (b) `POST /playlists/generate` de 2 pases en modo combinado (`49 + 75 = 124` pistas resueltas → `50` pistas / `14_400 s`) con peticiones concurrentes `GET /health`, verificando `200 OK` en ambos endpoints y demora de `/health` dentro de la guarda.
    - **Implementador:** asegura que la suite E2E pase de forma estable y determinista, ejecuta `pnpm bench:fit` post-optimización para confirmar el cumplimiento de `DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS` (`50 ms`) en el entorno local y verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` y `pnpm build`.
