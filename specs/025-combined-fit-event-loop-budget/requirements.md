# Requirements — 025-combined-fit-event-loop-budget

## Objetivo

Medir de forma offline y reproducible el impacto en latencia (`p95`), memoria (`heapUsed` / `rss`) y bloqueo del event loop de `chooseSubset` (`src/agent/nodes/duration-popularity-fit.ts`) en casos típicos y máximos (hasta `150` pistas, `targetTrackCount = 50` y `targetDurationSec = 14_400 s` con duraciones variadas), establecer un presupuesto explícito de event loop respaldado por resultados reales del entorno y optimizar `chooseSubset` de forma síncrona y determinista para que incluso el peor caso combinado respete dicho presupuesto sin romper las reglas de la spec `011-duration-popularity-fit`, el contrato HTTP ni los tests existentes, verificando equivalencia exacta frente a un oráculo exhaustivo en pools pequeños.

## Alcance

- **Incluye:**
  - **Benchmark offline reproducible (`#105`, criterio 1):**
    - Módulo de benchmark (`src/agent/nodes/duration-popularity-fit.bench.ts`) + punto de entrada CLI (`src/agent/nodes/duration-popularity-fit.bench.cli.ts`) + script `pnpm bench:fit` en `package.json`, 100% offline (sin llamadas de red ni proveedores externos) y determinista (PRNG con semilla fija).
    - Escenarios típicos y máximos con duraciones variadas (`120–420 s`) y `popularityRank` variados:
      - Típico solo duración (`45` pistas, `targetDurationSec = 3_600 s`).
      - Típico combinado (`30` pistas, `targetTrackCount = 15`, `targetDurationSec = 3_600 s`).
      - Máximo solo duración (`150` pistas, `targetDurationSec = 14_400 s`).
      - Máximo combinado (`150` pistas, `targetTrackCount = 50`, `targetDurationSec = 14_400 s`, duraciones variadas, perfiles `balanced` y `hits`/`discovery`).
    - Métricas registradas por escenario:
      - Latencia de ejecución: `minMs`, `p50Ms`, `p95Ms`, `maxMs`.
      - Memoria del proceso: `heapUsedDeltaBytes`, `peakHeapUsedBytes`, `rssDeltaBytes`, `peakRssBytes`.
      - Demora del event loop sobre trabajo concurrente: retardo de timer concurrente (`concurrentTimerDelayP95Ms`, `concurrentTimerDelayMaxMs`) y soporte para medir la latencia de una solicitud concurrente `GET /health` sobre un servidor HTTP local offline.
    - Evaluación automática de cumplimiento contra el presupuesto (`withinBudget: boolean`), salida resumida legible en consola y escritura opcional de reporte JSON (`--out <ruta>`).
  - **Presupuesto explícito de event loop y optimización síncrona de `chooseSubset` (`#105`, criterio 2):**
    - Presupuesto explícito exportado y documentado:
      - `DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50` ms como presupuesto objetivo del bloqueo síncrono del event loop en el peor caso (`150` pistas, `50` objetivo, `14_400 s`).
      - `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200` ms como guarda robusta para pruebas automatizadas en entornos con CPU compartida (CI), evitando flakiness y asegurando ausencia de bloqueos multi-segundo.
    - Optimización pura, determinista y **síncrona** de `chooseSubset` en `src/agent/nodes/duration-popularity-fit.ts` (preservando la firma síncrona de `fitTracksToDurationAndPopularity`, `selectTracksByDurationAndPopularity`, `validateAndFit` y `createValidateAndFitNode`, tal como exige `CA-3` de `011-duration-popularity-fit`):
      - Estructuras planas con `TypedArray` (`Int32Array`, `Float64Array`, `Uint32Array` para máscaras de bits por palabras de 32 bits), eliminando las asignaciones masivas de objetos `Candidate` y `BigInt` en el bucle interno.
      - Seguimiento de rango activo de buckets poblados por fila (`rowMin[k]..rowMax[k]`) con `overflow` separado para no recorrer celdas vacías.
      - Presupuesto explícito de trabajo 2D (`COMBINED_DP_WORK_BUDGET`) para el escalado adaptativo de granularidad `step` en modo combinado:
        - `step = 1` (100% exacto) en **todo** modo solo duración dentro del rango del esquema (`<= 72_000 s`) y en todos los pools pequeños/típicos combinados cuyo trabajo `n * count * (maxDurationSec + 1) <= COMBINED_DP_WORK_BUDGET`.
        - Escalado determinista de `step > 1` únicamente cuando el espacio 2D combinado supera `COMBINED_DP_WORK_BUDGET` (p. ej. `150` pistas × `50` pistas objetivo × `14_400 s`), acotando tiempo y memoria al presupuesto de event loop sin perder la cantidad exacta ni la alineación con `±5%` y `popularityBalance`.
  - **Verificación de equivalencia contra oráculo exhaustivo:**
    - Suite unitaria (`src/agent/nodes/duration-popularity-fit.oracle.spec.ts`) con oráculo exhaustivo (fuerza bruta sobre todos los subconjuntos no vacíos / `C(n, k)`) que valida equivalencia exacta en pools pequeños (`n = 4..14`) para modo solo duración y modo combinado, los tres `popularityBalance`, empates de `popularityRank`, bordes `±5%`, déficit, overshoot y empates lexicográficos.
  - **Verificación E2E offline de concurrencia con `GET /health`:**
    - Suite E2E offline (`test/combined-fit-event-loop.e2e-spec.ts`) que valida que `GET /health` responde `200 OK` dentro de `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS` mientras se ejecuta el caso combinado máximo (`150` pistas, `50` objetivo, `14_400 s`) y un flujo completo de `POST /playlists/generate` de 2 pases en modo combinado.
  - **Registro de medición antes y después:**
    - Ejecutar `pnpm bench:fit` antes de optimizar (línea base) y después de optimizar, verificando la mejora real en `p95Ms`, memoria y demora del event loop.
- **No incluye (para después):**
  - Convertir `validate_and_fit` o `duration-popularity-fit.ts` en APIs asíncronas o usar `worker_threads` (rompería `CA-3` de la spec `011` y las pruebas síncronas existentes; la optimización síncrona resuelve el problema dentro del presupuesto).
  - Cambios en el contrato HTTP (`POST /playlists/generate`), DTOs, códigos de error o `openapi/openapi.json`.
  - Nuevas variables de entorno en `src/config/` o nuevas dependencias npm.
  - Política para pistas con `durationSec === 0` (`#113`, PR 8).

## Criterios de aceptación

- **CA-1 (Benchmark offline reproducible para casos típicos y máximos):** Dado el módulo `duration-popularity-fit.bench.ts` y su CLI (`pnpm bench:fit`), cuando se ejecuta 100% offline (con `globalThis.fetch` bloqueado en tests), entonces genera pools deterministas con duraciones variadas cubriendo casos típicos y máximos (hasta `150` pistas, `targetTrackCount = 50` y `targetDurationSec = 14_400 s`), registra `minMs`/`p50Ms`/`p95Ms`/`maxMs`, uso de memoria (`heapUsed` y `rss`) y demora del event loop de trabajo concurrente (timer concurrente y soporte para `GET /health`), y reporta explícitamente si cada escenario cumple el presupuesto.
- **CA-2 (Presupuesto explícito y event loop acotado en el peor caso síncrono):** Dado el presupuesto explícito (`DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50` ms; guarda de CI `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200` ms) y la implementación optimizada de `chooseSubset`, cuando se ejecuta el peor caso combinado (`150` pistas con duraciones variadas, `targetTrackCount = 50`, `targetDurationSec = 14_400 s`), entonces el cálculo síncrono completa dentro del presupuesto de latencia y memoria sin asignaciones `BigInt` en el bucle interno, y una solicitud concurrente `GET /health` (y timer concurrente) responde `200 OK` dentro de la guarda sin bloqueo prolongado del event loop.
- **CA-3 (Equivalencia verificada contra oráculo exhaustivo en pools pequeños):** Dado un oráculo exhaustivo de fuerza bruta que evalúa todos los subconjuntos posibles sobre pools pequeños (`n = 4..14`), cuando se compara contra `fitTracksToDurationAndPopularity` y `selectTracksByDurationAndPopularity` en casos deterministas variados (modo solo duración y modo combinado, `hits`/`balanced`/`discovery`, empates de `popularityRank`, límites exactos de `±5%`, déficit, overshoot y empates lexicográficos), entonces el algoritmo optimizado produce exactamente el mismo subconjunto seleccionado y el mismo `gapReport` en el 100% de los casos.
- **CA-4 (Preservación estricta de la spec 011 y calidad en casos máximos):** Dadas todas las reglas de `specs/011-duration-popularity-fit` (ejecución síncrona sin `Promise`, cero I/O, inmutabilidad de entradas congeladas, determinismo, preservación del orden relativo original, ajuste `±5%`, cantidad exacta en modo combinado y saneamiento de valores no positivos/`NaN`), cuando se ejecutan los casos existentes y los nuevos casos máximos (`150` pistas, `50` objetivo, `14_400 s`), entonces todas las reglas se mantienen intactas y, cuando existen combinaciones válidas en el pool máximo combinado, devuelve exactamente `50` pistas en orden original dentro de `[13_680, 15_120]`.
- **CA-5 (No regresión y validación completa offline):** Cuando se ejecutan `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` y `pnpm build`, entonces todos pasan en verde sin llamadas reales a Gemini, Deezer ni iTunes y sin alterar `openapi/openapi.json`.

## Casos límite y errores

- **Pool con `n > 64` y hasta `n = 150` pistas (máscara multi-palabra):** Con `Uint32Array`, `150` pistas requieren `Math.ceil(150 / 32) = 5` palabras de 32 bits (`word = index >>> 5`, `bit = 1 << (index & 31)` — usando desplazamiento sin signo `>>> 0` al leer/comparar bits). Debe reconstruir correctamente cualquier pista en los índices `0..149`, incluyendo el bit 31 de cada palabra (`index = 31, 63, 95, 127`) donde JavaScript trata `1 << 31` como entero con signo negativo si no se normaliza con `>>> 0`.
- **Escenario combinado sin solución dentro de `±5%` (p. ej. todas las pistas muy cortas o muy largas):** Incluso cuando `step > 1`, el slot separado de `overflow` y la evaluación final `betterFit` deben devolver exactamente `targetTrackCount` pistas cuya duración total sea lo más cercana posible a `targetDurationSec` con `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
- **Empate lexicográfico exacto entre dos subconjuntos con igual `total` y `score`:** El recorrido inverso (`i = n - 1` hasta `0`) con reemplazo en `curScore <= nextScore` (o desempate lexicográfico explícito por menor índice diferenciador en `betterFit`) garantiza que el subconjunto con índices originales menores siempre gane, igual que el oráculo exhaustivo.
- **Pistas con `durationSec === 0` en modo combinado vs solo duración:** En modo solo duración (`!count`), las pistas saneadas a `0 s` se omiten del DP (regla vigente de `011`, probada en `duration-popularity-fit.spec.ts`); en modo combinado (`count` definido), pueden participar para cumplir `targetTrackCount` exactamente sin provocar índices negativos ni bucles infinitos.
- **Argumentos inválidos en el CLI `pnpm bench:fit`:** `--iterations` o `--warmup` no enteros o `< 1`, `--budget-ms <= 0` o `--out` vacío deben lanzar un error claro con código de salida distinto de `0` sin ejecutar el benchmark.
- **Entradas defensivas fuera del esquema (`targetDurationSec > 14_400`, `n > 150`, `toleranceRatio = 0`):** El cálculo del `step` y de las palabras de máscara (`Math.ceil(tracks.length / 32)`) funciona para cualquier `n >= 1` y cualquier `maxDurationSec >= 1` sin desbordar memoria ni lanzar `RangeError`.
