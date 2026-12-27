# Design — 025-combined-fit-event-loop-budget

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/011-duration-popularity-fit/` y los tests existentes para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier, Vitest v4 + SWC. Cero dependencias npm nuevas y cero lecturas directas de `process.env` fuera de `src/config/`.
- **Contrato síncrono cerrado por `011-duration-popularity-fit` y tests vigentes:**
  - `src/agent/nodes/duration-popularity-fit.spec.ts` verifica `expect(firstFit).not.toBeInstanceOf(Promise)` y `expect(firstSelect).not.toBeInstanceOf(Promise)`.
  - `src/agent/nodes/validate-and-fit.node.spec.ts` y `src/agent/nodes/validate-and-fit.integration.spec.ts` verifican que `validateAndFit` y `createValidateAndFitNode()` son síncronos (`ValidateAndFitNodeFn = (state) => ValidateAndFitResult`).
  - Por tanto, las firmas públicas existentes en `src/agent/nodes/duration-popularity-fit.ts` **no cambian** ni pasan a devolver `Promise`.
- **Causa raíz del problema en `chooseSubset` (`src/agent/nodes/duration-popularity-fit.ts`):**
  - El algoritmo actual usa `rows: (Candidate | undefined)[][]` donde cada `Candidate` es `{ total: number, score: number, mask: bigint }`.
  - Con `MAX_PROPOSED_TRACKS = 75` por pase (`150` pistas posibles en 2 pases), `MAX_TARGET_TRACK_COUNT = 50` y `MAX_TARGET_DURATION_SEC = 14_400` (`maxDurationSec = 15_120`):
    - `step` solo considera `maxDurationSec / 72000 = 1`, ignorando la dimensión `count = 50` y `tracks.length = 150`.
    - El bucle recorre hasta `150 × 50 × 15_121 ≈ 113,4 millones` de iteraciones síncronas.
    - En cada transición asigna un objeto `Candidate` y un `BigInt` de hasta `150` bits en el heap de V8, generando cientos de MB de basura/GC y congelando el event loop durante varios segundos (bloqueando `GET /health` y los timers HTTP como `requestTimeoutMs`).
- **Patrón de CLIs en el repositorio:** `src/catalog/smoke-catalog.cli.ts` y `src/evals/eval-playlists.cli.ts` se compilan vía `nest build` hacia `dist/.../*.cli.js` y se ejecutan con scripts en `package.json` usando `node:util` (`parseArgs`) y `if (require.main === module)`.

## Decisiones de diseño

### 1. Benchmark offline reproducible (`src/agent/nodes/duration-popularity-fit.bench.ts` + CLI)

- **Generador determinista sin `Math.random()`:**
  - PRNG Mulberry32 con semilla entera fija (`DEFAULT_BENCH_SEED = 20260405`) para generar pools reproducibles de `ResolvedCatalogTrack` con duraciones variadas (`120..420 s`, distribución configurable: estándar realista `150..360 s` y heterogénea amplia `120..420 s`) y `popularityRank` variados (`10_000..990_000`).
- **Escenarios estándar (`FIT_BENCHMARK_SCENARIOS`):**
  1. `typical_duration_only`: `45` pistas, `targetDurationSec = 3_600`, sin `targetTrackCount`, `balanced`.
  2. `typical_combined`: `30` pistas, `targetTrackCount = 15`, `targetDurationSec = 3_600`, `balanced`.
  3. `max_duration_only`: `150` pistas, `targetDurationSec = 14_400`, sin `targetTrackCount`, `balanced`.
  4. `max_combined_balanced`: `150` pistas, `targetTrackCount = 50`, `targetDurationSec = 14_400`, `balanced`, duraciones `150..360 s`.
  5. `max_combined_varied_hits`: `150` pistas, `targetTrackCount = 50`, `targetDurationSec = 14_400`, `hits`, duraciones `120..420 s` (peor caso de dispersión de sumas).
- **Medición de latencia, memoria y event loop delay:**
  - **Warmup + iteraciones medidas:** por defecto `warmup = 1`, `iterations = 5` (configurable vía opciones / CLI `--warmup`, `--iterations`, `--scenario`, `--budget-ms`, `--out`).
  - **Latencia:** `performance.now()` alrededor de `selectTracksByDurationAndPopularity(...)`; cálculo exacto de `minMs`, `p50Ms`, `p95Ms` (percentil por índice `Math.ceil(0.95 * n) - 1` sobre muestras ordenadas) y `maxMs`.
  - **Memoria:** `process.memoryUsage()` antes y después de cada iteración, reportando `heapUsedDeltaBytes` (máximo delta positivo observado entre antes y después de una iteración), `peakHeapUsedBytes`, `rssDeltaBytes` y `peakRssBytes`.
  - **Demora del event loop concurrente:**
    - Para cada iteración, agenda un timer concurrente (`setTimeout(..., probeIntervalMs)` con `probeIntervalMs = 5 ms`) justo antes de ejecutar la carga síncrona en un tick propio (`setImmediate`), midiendo `Math.max(0, actualFiredAt - expectedFiredAt)` para registrar exactamente cuánto tiempo quedó bloqueado el event loop por el cálculo síncrono (`concurrentTimerDelayP95Ms`, `concurrentTimerDelayMaxMs`).
    - Además exporta un helper `measureConcurrentHealthDelay(healthUrl: string, work: () => void): Promise<ConcurrentHealthProbeResult>` (usando `http.get` / `fetch` local sobre una URL loopback provista por el caller o el CLI/test E2E) que dispara una solicitud HTTP real a `GET /health` justo antes de ejecutar `work()` en el mismo proceso y mide su tiempo total de respuesta (`statusCode`, `latencyMs`).
- **Presupuesto explícito:**
  - `DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50` ms: presupuesto objetivo de bloqueo del event loop por escenario en el entorno local.
  - `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200` ms: guarda holgada para aserciones en tests automatizados (Vitest / CI) sin flakiness.
  - Cada escenario en `FitBenchmarkReport` incluye `withinBudget = concurrentTimerDelayMaxMs <= budgetMs && p95Ms <= budgetMs`.

### 2. Optimización síncrona de `chooseSubset` (`src/agent/nodes/duration-popularity-fit.ts`)

La optimización ataca directamente las tres causas del bloqueo (asignaciones de objetos/`BigInt`, recorrido de buckets vacíos y explosión 2D en modo combinado) sin cambiar ninguna firma pública:

1. **Almacenamiento plano con `TypedArray` (cero objetos y cero `BigInt` en el bucle interno):**
   - Sea `wordCount = Math.ceil(tracks.length / 32)` (para `n = 150`, `wordCount = 5` enteros de 32 bits = 20 bytes por celda).
   - Sea `rowCount = count ? count + 1 : 1` y `stride = overflow + 1` (donde `overflow = maxBucket + 1` es el último índice de cada fila, separado del rango `[0..maxBucket]`).
   - Tres buffers planos contiguos para toda la tabla DP:
     - `totals = new Int32Array(rowCount * stride).fill(-1)` (`-1` indica celda vacía; cualquier valor `>= 0` es la suma real en segundos).
     - `scores = new Float64Array(rowCount * stride)` (hasta `~1e8`, exacto en IEEE-754 float64; incluso `a.score * b.total` cabe con holgura en `Number.MAX_SAFE_INTEGER`).
     - `masks = new Uint32Array(rowCount * stride * wordCount)` (bit `i` almacenado en palabra `i >>> 5` con máscara `(1 << (i & 31)) >>> 0`).
   - En cada transición exitosa, las `wordCount` palabras se copian con un bucle simple `for (let w = 0; w < wordCount; w++)` + un único OR en `wordIndex` — **cero asignaciones en heap y cero presión de GC**.
   - **Precaución con bit 31:** al leer o escribir bits en `Uint32Array`, usar `const bitMask = (1 << (i & 31)) >>> 0` y `(masks[offset + word] & bitMask) !== 0` para evitar signos negativos en `index = 31, 63, 95, 127`.

2. **Seguimiento de rango activo `[rowMin[k], rowMax[k]]` + `overflow` separado:**
   - Para cada fila `k`, mantener `rowMin[k]` y `rowMax[k]` (inicializados a `maxBucket + 1` y `-1`, salvo `rowMin[0] = 0, rowMax[0] = 0`).
   - En el bucle interno sobre `source` (`k - 1`, o `0` si `!count`), primero procesar el slot `overflow` (si `totals[srcOverflow] >= 0`) y luego iterar **solo** desde `s = rowMax[srcRow]` hasta `rowMin[srcRow]`, saltando celdas con `totals[srcCell] < 0`.
   - Al escribir en `destRow` en un `bucket <= maxBucket`, actualizar `rowMin[destRow]` y `rowMax[destRow]`. Al escribir en `overflow`, **no** ampliar `rowMax[destRow]` (así `rowMax` permanece acotado a la suma máxima alcanzada `<= maxBucket`).
   - Además, en modo combinado (`count` definido), al construir la fila `k` desde el índice `i`, acotar `k` con `minCount = Math.max(1, count - i)` y `maxCount = Math.min(count, tracks.length - i)` (ya presente) y omitir `source` si `rowMax[srcRow] < rowMin[srcRow]` y `totals[srcOverflow] < 0`.

3. **Escalado determinista de `step` acotado por presupuesto 2D (`COMBINED_DP_WORK_BUDGET`):**
   - Constantes exportadas internamente (o con nombre claro en el módulo):
     - `SINGLE_ROW_MAX_BUCKETS = 72_000` (mantiene exactamente el umbral actual para modo solo duración: `step = 1` para todo `maxDurationSec <= 72_000`, incluyendo `MAX_TARGET_DURATION_SEC = 14_400`).
     - `COMBINED_DP_WORK_BUDGET = 4_000_000` (presupuesto de transiciones 2D `tracks.length * count * buckets` en modo combinado).
   - Cálculo de `step`:
     - Si `!count`: `step = Math.max(1, Math.ceil(bounds.maxDurationSec / SINGLE_ROW_MAX_BUCKETS))`.
     - Si `count`:
       - `const exactWork = tracks.length * count * (bounds.maxDurationSec + 1);`
       - `const combinedStep = exactWork <= COMBINED_DP_WORK_BUDGET ? 1 : Math.ceil(exactWork / COMBINED_DP_WORK_BUDGET);`
       - `const singleRowStep = Math.max(1, Math.ceil(bounds.maxDurationSec / SINGLE_ROW_MAX_BUCKETS));`
       - `step = Math.max(singleRowStep, combinedStep);`
   - **Propiedades verificables de este presupuesto:**
     - **Pools pequeños (`n <= 14`, cualquier `count`, cualquier `targetDurationSec <= 14_400`):** `14 * 14 * 15_121 = 2_963_716 <= 4_000_000` → **`step === 1` siempre**, 100% exacto e idéntico al oráculo exhaustivo.
     - **Caso típico combinado (`n = 30, count = 15, target = 3_600`):** `30 * 15 * 3_781 = 1_701_450 <= 4_000_000` → **`step === 1` exacto**.
     - **Peor caso máximo combinado (`n = 150, count = 50, target = 14_400`, `maxDurationSec = 15_120`):** `exactWork = 113_407_500` → `step = Math.ceil(113_407_500 / 4_000_000) = 29 s` → `maxBucket = 522`, `stride = 524`:
       - Memoria total de los 3 TypedArrays: `51 * 524 * (4 + 8 + 20) = ~855 KB` (< 1 MB!).
       - Operaciones efectivas (con rango activo `[rowMin, rowMax]`): ~`1.5M–2.5M` operaciones simples en TypedArrays → **~5–15 ms** en Node.js 22 / V8!
       - Ventana `±5%` de `14_400 s` (`[13_680, 15_120]`, ancho `1_440 s`) contiene **~50 buckets distintos**, encontrando con alta precisión un subconjunto de exactamente `50` pistas dentro de `±5%` optimizado por `popularityBalance`.
   - **Nota sobre desempate en `step > 1` y `betterFit`:**
     - En la fila final (`rows[count ?? 0]`), al escanear todos los buckets ocupados `[rowMin..rowMax]` más `overflow`, se compara cada candidato no vacío (`hasAnyBit(mask)`) contra `best` usando `betterFit` (misma jerarquía de `011`: `inRange` → `a.score * b.total - b.score * a.total` → menor `|total - target|` → menor `total` → desempate lexicográfico por menor índice diferenciador si `total` y `score` coinciden).
     - En las transiciones intermedias, se conserva la regla existente: si `curTotal >= 0 && (curTotal < total || (curTotal === total && curScore > nextScore))` se descarta; en caso contrario se reemplaza (y como `i` recorre de `n - 1` a `0`, un empate exacto `curTotal === total && curScore === nextScore` favorece al índice menor `i`).
     - En modo combinado con `step > 1`, cuando un bucket cae en la frontera de `[minDurationSec, maxDurationSec]` y `k === count`, para no perder un candidato `inRange` por otro fuera de rango en el mismo bucket, al escribir en la fila final (`count !== undefined && k === count`) podemos usar `betterFit` directamente contra el mejor candidato global `best` (sin depender de colisiones de bucket en la última fila!), aplicando desempate lexicográfico si `total` y `score` son idénticos. Esto mejora aún más la precisión en `step > 1` y elimina la necesidad de asignar la fila `k = count` en los TypedArrays (`rowCount = count` en vez de `count + 1`).

### 3. Oráculo exhaustivo (`src/agent/nodes/duration-popularity-fit.oracle.spec.ts`)

- Función auxiliar local de test `solveExhaustiveOracle(tracks, bounds, balance, count?)`:
  - Calcula los mismos pesos de popularidad vía `orderTrackIndicesByPopularity(tracks, balance)`.
  - Recorre todas las máscaras `mask = 1..(1 << n) - 1` (o solo las de `popcount(mask) === count` cuando `count` está definido; omitiendo pistas de duración `0` cuando `!count`).
  - Evalúa exactamente la misma relación de orden total de la spec `011`:
    1. `inRange(total, bounds)` preferido sobre fuera de rango.
    2. Si ambos `inRange`, mayor promedio ponderado `score / total` (`a.score * b.total > b.score * a.total`).
    3. Menor `|total - targetDurationSec|`.
    4. Menor `total` (prefiere `<= targetDurationSec` en empate simétrico).
    5. Si ambos están fuera de rango y empatan en distancia y `total`, mayor `score`.
    6. Menor conjunto de índices en orden lexicográfico (compara el índice más bajo en que difieren).
  - Compara `selectedTracks` (por identidad/orden exacto) y `gapReport` de `fitTracksToDurationAndPopularity` y `selectTracksByDurationAndPopularity` contra el oráculo sobre:
    - Pools aleatorios deterministas (PRNG con semilla fija) con `n = 4..14` para modo solo duración (`hits`, `balanced`, `discovery`, rangos de duración estrechos y amplios).
    - Pools aleatorios deterministas con `n = 5..14` para modo combinado (`count` entre `2` y `n - 1`, `hits`, `balanced`, `discovery`, casos alcanzables dentro de `±5%`, casos insuficientes y casos overshoot).
    - Casos dirigidos con empates de `popularityRank`, empates exactos de duración/distancia y bordes `minDurationSec` / `maxDurationSec`.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/nodes/duration-popularity-fit.ts` — Optimización interna de `chooseSubset` (firmas públicas existentes **sin cambios**; opcionalmente exportar la constante `COMBINED_DP_WORK_BUDGET` solo si es útil para tests/benchmark, sin romper `expectTypeOf` existentes).
- `src/agent/nodes/duration-popularity-fit.bench.ts` — Nuevo módulo puro/offline de benchmark reproducible y presupuesto de event loop.
- `src/agent/nodes/duration-popularity-fit.bench.cli.ts` — Nuevo CLI reproducible (`pnpm bench:fit`).
- `package.json` — Añade script `"bench:fit": "nest build && node dist/agent/nodes/duration-popularity-fit.bench.cli.js"`.
- `src/agent/nodes/duration-popularity-fit.bench.spec.ts` — Tests unitarios del benchmark y CLI.
- `src/agent/nodes/duration-popularity-fit.oracle.spec.ts` — Tests de equivalencia contra oráculo exhaustivo + verificación de casos máximos (`150 / 50 / 14_400 s`).
- `test/combined-fit-event-loop.e2e-spec.ts` — Test E2E offline de concurrencia `GET /health` + ajuste combinado máximo.

### Contratos de `src/agent/nodes/duration-popularity-fit.bench.ts`

```ts
import type { ResolvedCatalogTrack } from '@/catalog';
import type { ParsedConstraints, PopularityBalance } from '../schemas';

export const DEFAULT_BENCH_SEED = 20260405;
export const DEFAULT_BENCH_ITERATIONS = 5;
export const DEFAULT_BENCH_WARMUP = 1;
export const DEFAULT_EVENT_LOOP_DELAY_BUDGET_MS = 50;
export const COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS = 200;

export interface FitBenchmarkScenario {
  readonly id: string;
  readonly description: string;
  readonly trackCount: number;
  readonly minTrackDurationSec: number;
  readonly maxTrackDurationSec: number;
  readonly constraints: ParsedConstraints;
}

export interface FitBenchmarkScenarioResult {
  readonly scenarioId: string;
  readonly description: string;
  readonly trackCount: number;
  readonly targetTrackCount: number | null;
  readonly targetDurationSec: number | null;
  readonly popularityBalance: PopularityBalance;
  readonly iterations: number;
  readonly selectedTrackCount: number;
  readonly totalDurationSec: number;
  readonly satisfied: boolean;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly heapUsedDeltaBytes: number;
  readonly peakHeapUsedBytes: number;
  readonly rssDeltaBytes: number;
  readonly peakRssBytes: number;
  readonly concurrentTimerDelayP95Ms: number;
  readonly concurrentTimerDelayMaxMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
}

export interface FitBenchmarkReport {
  readonly seed: number;
  readonly nodeVersion: string;
  readonly timestamp: string;
  readonly budgetMs: number;
  readonly allWithinBudget: boolean;
  readonly scenarios: readonly FitBenchmarkScenarioResult[];
}

export interface FitBenchmarkRunOptions {
  readonly seed?: number;
  readonly iterations?: number;
  readonly warmup?: number;
  readonly budgetMs?: number;
  readonly scenarioId?: string;
  readonly scenarios?: readonly FitBenchmarkScenario[];
  readonly probeIntervalMs?: number;
}

export interface ConcurrentHealthProbeResult {
  readonly statusCode: number;
  readonly latencyMs: number;
}

export const FIT_BENCHMARK_SCENARIOS: readonly FitBenchmarkScenario[];

export function createSeededTrackPool(
  count: number,
  options?: {
    seed?: number;
    minDurationSec?: number;
    maxDurationSec?: number;
  },
): ResolvedCatalogTrack[];

export function computePercentile(sortedValues: readonly number[], percentile: number): number;

export function runFitBenchmark(options?: FitBenchmarkRunOptions): Promise<FitBenchmarkReport>;

export function measureConcurrentHealthDelay(
  healthUrl: string,
  work: () => void,
): Promise<ConcurrentHealthProbeResult>;

export function formatFitBenchmarkReport(report: FitBenchmarkReport): string;
```

### Contratos de `src/agent/nodes/duration-popularity-fit.bench.cli.ts`

```ts
export interface FitBenchCliArgs {
  readonly scenarioId?: string;
  readonly iterations: number;
  readonly warmup: number;
  readonly budgetMs: number;
  readonly seed: number;
  readonly outPath?: string;
}

export function parseFitBenchCliArgs(argv: readonly string[]): FitBenchCliArgs;
```

### Códigos de error

No se añaden ni modifican códigos en `ERROR_CODES` ni respuestas HTTP de `POST /playlists/generate`. `openapi/openapi.json` no cambia.

## Pruebas

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/agent/nodes/duration-popularity-fit.bench.spec.ts` (**CA-1, CA-5**): determinismo de `createSeededTrackPool`, cobertura de escenarios típicos y máximos (hasta `150` pistas, `50` objetivo, `14_400 s`), cálculo de `computePercentile`, ejecución offline de `runFitBenchmark` (bloqueando `globalThis.fetch`) verificando presencia y validez de `p95Ms`, métricas de memoria (`heapUsed`/`rss`) y demora de timer concurrente, `parseFitBenchCliArgs` (valores válidos e inválidos) y `formatFitBenchmarkReport`.
  - `src/agent/nodes/duration-popularity-fit.oracle.spec.ts` (**CA-2, CA-3, CA-4, CA-5**): oráculo exhaustivo de fuerza bruta en pools pequeños (`n = 4..14`) para modo solo duración y modo combinado (`hits`, `balanced`, `discovery`, empates de rank, bordes `±5%`, déficit, overshoot, empates lexicográficos); casos máximos (`150` pistas, `50` objetivo, `14_400 s`, duraciones variadas) verificando `selectedTracks.length === 50`, orden original preservado, suma en `[13_680, 15_120]`, inmutabilidad (`deepFreeze`), determinismo, bit 31/63/95/127 en máscaras multi-palabra, y tiempo/demora dentro de `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS`.
  - Suites existentes sin cambios rompientes: `src/agent/nodes/duration-popularity-fit.spec.ts`, `src/agent/nodes/validate-and-fit.node.spec.ts`, `src/agent/nodes/validate-and-fit.integration.spec.ts`.
- **E2E (`test/combined-fit-event-loop.e2e-spec.ts` — CA-1, CA-2, CA-4, CA-5):**
  - Levanta la app NestJS en un puerto efímero de `127.0.0.1` con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes).
  - Escenario 1: ejecuta `measureConcurrentHealthDelay` disparando `GET /health` mientras corre `selectTracksByDurationAndPopularity` con el peor caso máximo (`150` pistas variadas, `targetTrackCount = 50`, `targetDurationSec = 14_400 s`), verificando `statusCode === 200`, `latencyMs <= COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS` y selección exacta de `50` pistas dentro de `±5%`.
  - Escenario 2: ejecuta `POST /playlists/generate` en modo combinado de 2 pases (pase 1 con `49` pistas resueltas → `fill_gaps` añade `75` pistas → pase 2 ajusta `124` pistas a `50` pistas / `14_400 s`) mientras se envían solicitudes concurrentes `GET /health`, verificando `200 OK` en ambos endpoints y que `/health` responde dentro de `COMBINED_FIT_CI_EVENT_LOOP_GUARD_MS`.
- **Mocks / Fakes:** `globalThis.fetch` bloqueado en pruebas unitarias; `LlmProvider` y `DeezerClient`/`ItunesClient` doblados localmente en E2E (reutilizando `PlaylistsE2eHarness` o dobles equivalentes). Nunca llamadas reales a Gemini, Deezer ni iTunes.
