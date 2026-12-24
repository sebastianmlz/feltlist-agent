# Design — 011-duration-popularity-fit

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006-agent-state-schemas/`, `specs/008-plan-and-propose/`, `specs/009-resolve-catalog/`, `specs/010-validate-and-fit/`), `#13`, `#68`, `#69`, `#14`, `#22` y Engram, para que el implementador tenga todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`, `eslint.config.mjs`):** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint `@typescript-eslint/consistent-type-imports: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`. Sin dependencias nuevas ni lecturas directas de `process.env`.
- **Constantes y tipos cerrados (`src/agent/schemas.ts`, `src/agent/state.ts`, `src/catalog/catalog.types.ts`):**
  - `POPULARITY_BALANCES = ['hits', 'balanced', 'discovery'] as const` (`PopularityBalance`).
  - `DEFAULT_MIN_TRACKS = 10`, `DEFAULT_MAX_TRACKS = 15`, `DURATION_TOLERANCE_RATIO = 0.05`, `MAX_LLM_RETRIES = 1`.
  - Límites del esquema: `MIN_TARGET_DURATION_SEC = 180`, `MAX_TARGET_DURATION_SEC = 14_400` (4 h), `MIN_TARGET_TRACK_COUNT = 1`, `MAX_TARGET_TRACK_COUNT = 50`, `MAX_PROPOSED_TRACKS = 75`.
  - `ResolvedCatalogTrack`: incluye `durationSec: number`, `popularityRank: number` (campo `rank` de Deezer: entero no negativo donde mayor valor = canción más popular, ver `effectiveRank` en `src/catalog/track-matcher.ts`), `explicit: boolean`, `previewUrl: string | null`, `previewSource`, `coverUrl`, `isrc`.
  - `PlaylistGapReport`: `{ satisfied: boolean; missingTracks: number; missingDurationSec: number; reason?: string; }`.
- **Nodo `validate_and_fit` ya implementado en `#13` (`src/agent/nodes/validate-and-fit.node.ts`):**
  - Aplica filtros duros puros (`filterEligibleTracks`) sobre `allowExplicit === false` y `excludedArtists`, separando `eligibleTracks` y `rejectedTracks` (solo descartes por filtros duros; los sobrantes del colchón `+40%` nunca entran en `rejectedTracks`).
  - Expone el seam `ValidateAndFitNodeOptions.selectTracks?: TrackSelectorFn`, donde:
    ```ts
    export type TrackSelectorFn = (
      eligibleTracks: readonly ResolvedCatalogTrack[],
      constraints: ParsedConstraints | null,
      filterSummary: FilterRejectionSummary,
    ) => TrackSelectionResult;
    ```
  - En `#13`, `validateAndFit` usaba `selectTracksByCount` como default provisional (que en modo solo `targetDurationSec` devolvía todas las elegibles con `missingDurationSec: 0` hasta `#68`).
- **Frontera con `#69`, `#14` y `#22`:**
  - `#69` compila el grafo lineal llamando `createValidateAndFitNode()` sin argumentos; por tanto, conectar la nueva estrategia como default en `validate_and_fit` deja listo el nodo productivo inmediatamente.
  - `#14` (`fill_gaps`) consumirá `gapReport.satisfied`, `gapReport.missingTracks`, `gapReport.missingDurationSec` y `gapReport.reason` para pedir pistas complementarias cuando `!gapReport.satisfied && retryCount < MAX_LLM_RETRIES`.
  - `#22` (`assemble_response`) es el único nodo que lanza `DomainException('INSUFFICIENT_TRACKS', ...)` si el resultado final queda sin canciones tras agotar reintentos.
- **Convenciones de lint y pruebas en el repo:**
  - Evitar non-null assertions (`!`) y estrechar con variables locales (especialmente con `noUncheckedIndexedAccess: true`).
  - Usar `import type` cuando corresponda (`consistent-type-imports`).
  - Restaurar siempre spies en `afterEach(() => vi.restoreAllMocks())` y verificar tipos públicos con `expectTypeOf`.

## Decisiones de diseño

Las cuatro decisiones siguientes fueron confirmadas por el usuario en grilling (`1A`, `2A`, `3A`, `4A`):

- **1A — `missingDurationSec` exacto respecto a `targetDurationSec` y manejo explícito de overshoot:**
  - Cuando ningún subconjunto cabe dentro de `[minDurationSec, maxDurationSec]` y el subconjunto más cercano queda corto (`totalDurationSec < minDurationSec`), `missingDurationSec = targetDurationSec - totalDurationSec` con `reason: 'insufficient_duration'`. Si el pool elegible está vacío (`0` pistas), `missingDurationSec = targetDurationSec` con el motivo exacto de filtrado (`no_resolved_tracks`, `all_tracks_explicit`, `all_tracks_excluded_artist` o `all_tracks_filtered`) y `missingTracks: 0`.
  - Si el subconjunto más cercano supera `+5%` (`totalDurationSec > maxDurationSec`, p. ej. todas las canciones del pool son más largas que `maxDurationSec`), se devuelve ese subconjunto no vacío más cercano con `satisfied: false`, `missingTracks: 0`, `missingDurationSec: 0` y `reason: 'duration_exceeds_target'`.
  - *Por qué:* Al activar `fill_gaps` (`#14`), indicar el faltante exacto hasta `targetDurationSec` (y no solo hasta el piso `-5%`) da margen real frente a canciones que no resuelvan en Deezer; diferenciar `insufficient_duration` de `duration_exceeds_target` permite a `fill_gaps` saber si necesita más tiempo o canciones más cortas.

- **2A — Modo combinado (`targetTrackCount` + `targetDurationSec`): cantidad exacta prevalece y `satisfied: true` al cumplirla:**
  - Si el pool tiene menos de `targetTrackCount` pistas, devuelve todas con `satisfied: false`, `missingTracks = targetTrackCount - eligibleTracks.length`, `missingDurationSec: 0`, `reason: 'insufficient_tracks'`.
  - Si el pool tiene `>= targetTrackCount` pistas, selecciona exactamente `targetTrackCount` pistas: primero busca subconjuntos de tamaño exacto `k = targetTrackCount` dentro de `±5%` de `targetDurationSec` (eligiendo el mejor alineado con `popularityBalance`); si ninguno de tamaño `k` cabe en `±5%`, elige el subconjunto de tamaño `k` con menor `|totalDurationSec - targetDurationSec|` (desempatando por `<= targetDurationSec`, luego `popularityBalance`, luego índices originales). En ambos casos reporta `satisfied: true`, `missingTracks: 0`, `missingDurationSec: 0`.
  - *Por qué:* Sigue literalmente `docs/architecture.md` ("Si pide ambas → la cantidad es exacta y la duración se acerca lo más posible") y evita gastar el único reintento LLM (`fill_gaps`) por combinaciones inherentemente tensas (p. ej. "5 canciones para 1 hora").

- **3A — Ranking relativo de `popularityBalance` dentro del pool elegible y preservación del orden original en salida:**
  - El `rank` de Deezer varía drásticamente entre géneros (pop global vs jazz/indie), por lo que se evita cualquier umbral absoluto fijo.
  - Si todas las pistas elegibles tienen el mismo `popularityRank` saneado (`minRank === maxRank`), la prioridad es simplemente el orden original `[0, 1, ..., n - 1]` en los tres modos.
  - Cuando existen diferencias de `popularityRank`:
    - `hits`: orden descendente por `popularityRank` (empates por índice original ascendente).
    - `discovery`: orden ascendente por `popularityRank` (empates por índice original ascendente).
    - `balanced`: particiona el orden descendente por `popularityRank` en 3 terciles contiguos — `high` (`ceil(n / 3)`), `mid` (`ceil((n - highSize) / 2)`), `low` (resto) — e intercala en round-robin (`high[0], mid[0], low[0], high[1], mid[1], low[1], ...`), garantizando presencia equilibrada de las 3 franjas en cualquier prefijo de tamaño `>= 3`.
  - Las pistas seleccionadas se ordenan finalmente por su índice original ascendente en `eligibleTracks`, preservando la curaduría y el flujo propuestos por el LLM (y manteniendo compatibilidad directa con `010-validate-and-fit` cuando los ranks son iguales).

- **4A — Módulo puro dedicado sin ciclo de imports + conexión por defecto en `validate_and_fit`:**
  - `src/agent/nodes/duration-popularity-fit.ts` depende únicamente de `@/catalog`, `../schemas` y `../state` (sin importar `validate-and-fit.node.ts`, evitando dependencias circulares).
  - `src/agent/nodes/validate-and-fit.node.ts` amplía `GAP_REASONS` con `'insufficient_duration'` y `'duration_exceeds_target'`, usa `selectTracksByDurationAndPopularity` como default de `validateAndFit` / `createValidateAndFitNode()`, y mantiene exportado `selectTracksByCount` junto al seam `options.selectTracks`.
  - `src/agent/index.ts` re-exporta `./nodes/duration-popularity-fit`.

- **Garantía algorítmica exacta sin explosión combinatoria:**
  - Dado que `MAX_TARGET_DURATION_SEC = 14_400` (`maxDurationSec <= 15_120`) y el pool típico tiene `<= 75` pistas (hasta ~`150` en 2 pases), una programación dinámica 0/1 exacta sobre duraciones enteras (`0..maxDurationSec`) garantiza encontrar un subconjunto dentro de `±5%` **siempre que exista alguno en el pool** (CA-1) en pocos milisegundos, evitando fallos de heurísticas voraces (p. ej. `[350, 300, 300]` para `600 s`).
  - Para ponderar `popularityBalance` dentro del DP sin sesgar hacia más canciones cortas ni romper `±5%`, cada pista `i` con posición `pos_i` en `orderTrackIndicesByPopularity` recibe preferencia normalizada `pref_i = (n - pos_i) / n` (`1` para todas si `minRank === maxRank`) y peso aditivo `pref_i * duration_i`; al comparar sumas alcanzables `s ∈ [minDurationSec, maxDurationSec]`, se normaliza por `s` (`dpScore[s] / s`, equivalente al promedio ponderado por tiempo de escucha en `[0, 1]`), desempatando por `|s - targetDurationSec|`, luego `s <= targetDurationSec`, luego índices originales lexicográficamente menores.
  - En la misma pasada de DP se registra el menor overshoot alcanzable `s > maxDurationSec` (toda suma mínima `> maxDurationSec` se obtiene añadiendo una pista a una suma alcanzable `<= maxDurationSec`), garantizando el resultado más cercano exacto tanto en déficit como en overshoot.
  - Para entradas defensivas fuera de los límites del esquema (p. ej. si una llamada directa a la función pura pasara un `targetDurationSec` muy grande `> 36_000`), se admite una degradación determinista acotada en memoria (p. ej. escalado de cubo de segundos o selección voraz determinista) manteniendo exactitud total dentro de todo el rango del esquema (`<= 14_400 s` y más allá hasta al menos `36_000 s`).

## Contratos e interfaces

### Módulos y archivos

- `src/agent/nodes/duration-popularity-fit.ts` — Nuevo módulo puro y determinista de ajuste por duración `±5%` y balance de popularidad.
- `src/agent/nodes/validate-and-fit.node.ts` — Amplía `GAP_REASONS` y conecta `selectTracksByDurationAndPopularity` como estrategia por defecto de `validateAndFit` / `createValidateAndFitNode()`.
- `src/agent/index.ts` — Re-exporta `./nodes/duration-popularity-fit`.

### Contratos de `src/agent/nodes/duration-popularity-fit.ts`

```ts
import type { ResolvedCatalogTrack } from '@/catalog';
import type { ParsedConstraints, PopularityBalance } from '../schemas';
import type { PlaylistGapReport } from '../state';

export const DURATION_FIT_GAP_REASONS = [
  'insufficient_duration',
  'duration_exceeds_target',
] as const;

export type DurationFitGapReason = (typeof DURATION_FIT_GAP_REASONS)[number];

export interface DurationBounds {
  targetDurationSec: number;
  toleranceRatio: number;
  minDurationSec: number;
  maxDurationSec: number;
}

export interface DurationFitOptions {
  /** Relación de tolerancia alrededor de `targetDurationSec` (default: `DURATION_TOLERANCE_RATIO = 0.05`). */
  toleranceRatio?: number;
}

export interface FitFilterSummary {
  rejectedExplicitCount: number;
  rejectedExcludedArtistCount: number;
}

export interface DurationFitResult {
  selectedTracks: ResolvedCatalogTrack[];
  totalDurationSec: number;
  withinTolerance: boolean;
  missingDurationSec: number;
}

export interface DurationAndPopularitySelectionResult {
  selectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

export function computeDurationBounds(
  targetDurationSec: number,
  toleranceRatio?: number,
): DurationBounds;

export function orderTrackIndicesByPopularity(
  tracks: readonly ResolvedCatalogTrack[],
  popularityBalance: PopularityBalance,
): number[];

export function fitTracksToDurationAndPopularity(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  targetDurationSec: number,
  popularityBalance: PopularityBalance,
  options?: DurationFitOptions,
): DurationFitResult;

export function selectTracksByDurationAndPopularity(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FitFilterSummary,
  options?: DurationFitOptions,
): DurationAndPopularitySelectionResult;
```

### Contratos actualizados en `src/agent/nodes/validate-and-fit.node.ts`

```ts
export const GAP_REASONS = [
  'all_tracks_explicit',
  'all_tracks_excluded_artist',
  'all_tracks_filtered',
  'no_resolved_tracks',
  'insufficient_tracks',
  'insufficient_duration',
  'duration_exceeds_target',
] as const;

export type GapReason = (typeof GAP_REASONS)[number];

export interface ValidateAndFitNodeOptions {
  /** Estrategia pura de selección sobre pistas elegibles (default: `selectTracksByDurationAndPopularity`). */
  selectTracks?: TrackSelectorFn;
}
```

### Contrato de comportamiento

1. **`computeDurationBounds(targetDurationSec, toleranceRatio?)`:**
   - Usa `effectiveTolerance = Number.isFinite(toleranceRatio) && toleranceRatio >= 0 && toleranceRatio < 1 ? toleranceRatio : DURATION_TOLERANCE_RATIO`.
   - Usa `target = Number.isFinite(targetDurationSec) && targetDurationSec > 0 ? Math.round(targetDurationSec) : 0`.
   - Si `target === 0`, devuelve `{ targetDurationSec: 0, toleranceRatio: effectiveTolerance, minDurationSec: 0, maxDurationSec: 0 }`.
   - Si `target > 0`:
     - `delta = target * effectiveTolerance`
     - `minDurationSec = Math.max(1, Math.ceil(target - delta - 1e-9))`
     - `maxDurationSec = Math.max(minDurationSec, Math.floor(target + delta + 1e-9))`
     - Devuelve `{ targetDurationSec: target, toleranceRatio: effectiveTolerance, minDurationSec, maxDurationSec }`.

2. **`orderTrackIndicesByPopularity(tracks, popularityBalance)`:**
   - No muta `tracks`. Sanea cada `popularityRank` a `Number.isFinite(r) && r > 0 ? r : 0`.
   - Si `tracks.length <= 1` o todos los ranks saneados son iguales (`minRank === maxRank`), devuelve `[0, 1, ..., tracks.length - 1]`.
   - Si los ranks difieren:
     - `'hits'`: índices ordenados por `rank` descendente, empates por índice ascendente.
     - `'discovery'`: índices ordenados por `rank` ascendente, empates por índice ascendente.
     - `'balanced'`: parte el orden descendente en 3 terciles (`high = ceil(n / 3)`, `mid = ceil((n - high) / 2)`, `low = resto`) e intercala en round-robin `high[r], mid[r], low[r]`.

3. **`fitTracksToDurationAndPopularity(eligibleTracks, targetDurationSec, popularityBalance, options?)`:**
   - No muta `eligibleTracks`. Sanea cada `durationSec` a `Number.isFinite(d) && d > 0 ? Math.round(d) : 0`.
   - Si `target <= 0`: devuelve `{ selectedTracks: [], totalDurationSec: 0, withinTolerance: false, missingDurationSec: 0 }`.
   - Si `eligibleTracks.length === 0`: devuelve `{ selectedTracks: [], totalDurationSec: 0, withinTolerance: false, missingDurationSec: target }`.
   - Si el total del pool es `<= 0` o `< minDurationSec`: devuelve `{ selectedTracks: [...eligibleTracks], totalDurationSec: poolSum, withinTolerance: false, missingDurationSec: target - poolSum }`.
   - Si existe al menos un subconjunto no vacío en `[minDurationSec, maxDurationSec]`: elige el subconjunto que maximiza la alineación con `popularityBalance` (promedio ponderado por duración usando `orderTrackIndicesByPopularity`), desempatando por menor `|totalDurationSec - target|`, luego `totalDurationSec <= target`, luego índices originales lexicográficamente menores. Devuelve pistas en orden original ascendente con `withinTolerance: true`, `missingDurationSec: 0`.
   - Si ningún subconjunto cae en `[minDurationSec, maxDurationSec]`: elige el subconjunto no vacío que minimiza `|totalDurationSec - target|`, desempatando por `totalDurationSec <= target`, luego mayor alineación con `popularityBalance`, luego índices originales menores. Devuelve pistas en orden original ascendente con `withinTolerance: false` y `missingDurationSec = Math.max(0, target - totalDurationSec)`.

4. **`selectTracksByDurationAndPopularity(eligibleTracks, constraints, filterSummary?, options?)`:**
   - Determina `targetCount` (entero `>= 1` si `constraints?.targetTrackCount` es finito `>= 1`, si no `undefined`), `targetDuration` (entero `>= 1` si `constraints?.targetDurationSec` es finito `> 0`, si no `undefined`) y `balance = constraints?.popularityBalance ?? 'balanced'`.
   - **Solo duración (`targetCount === undefined && targetDuration !== undefined`):**
     - Pool vacío → `{ selectedTracks: [], gapReport: { satisfied: false, missingTracks: 0, missingDurationSec: targetDuration, reason: resolveEmptyPoolReason(filterSummary) } }`.
     - Pool no vacío → delega a `fitTracksToDurationAndPopularity`:
       - `withinTolerance === true` → `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }` (sin `reason`).
       - `totalDurationSec < bounds.minDurationSec` → `{ satisfied: false, missingTracks: 0, missingDurationSec: fit.missingDurationSec, reason: 'insufficient_duration' }`.
       - `totalDurationSec > bounds.maxDurationSec` → `{ satisfied: false, missingTracks: 0, missingDurationSec: 0, reason: 'duration_exceeds_target' }`.
   - **Solo cantidad (`targetCount !== undefined && targetDuration === undefined`):**
     - Si `eligibleTracks.length <= targetCount`, conserva todas en orden original; reporta `satisfied: eligibleTracks.length === targetCount`, `missingTracks = Math.max(0, targetCount - eligibleTracks.length)`, `missingDurationSec: 0` (con `reason` solo si `missingTracks > 0`).
     - Si `eligibleTracks.length > targetCount`, toma los primeros `targetCount` índices de `orderTrackIndicesByPopularity(eligibleTracks, balance)` y los devuelve en orden original ascendente con `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
   - **Combinado (`targetCount !== undefined && targetDuration !== undefined`):**
     - Si `eligibleTracks.length < targetCount`, conserva todas con `satisfied: false`, `missingTracks = targetCount - eligibleTracks.length`, `missingDurationSec: 0` y `reason` correspondiente (`resolveEmptyPoolReason` si `0`, si no `'insufficient_tracks'`).
     - Si `eligibleTracks.length === targetCount`, conserva todas con `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
     - Si `eligibleTracks.length > targetCount`, elige exactamente `targetCount` pistas: entre los subconjuntos de tamaño `targetCount` dentro de `±5%` de `targetDuration` maximiza alineación con `popularityBalance` (desempatando por cercanía a `targetDuration`, `<= targetDuration`, índices originales); si ninguno de tamaño `targetCount` cae en `±5%`, elige el subconjunto de tamaño `targetCount` más cercano a `targetDuration` (desempatando por `<= targetDuration`, `popularityBalance`, índices originales). Devuelve las pistas en orden original ascendente con `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
   - **Por defecto (`targetCount === undefined && targetDuration === undefined`, incluyendo `constraints === null`):**
     - Si `eligibleTracks.length < DEFAULT_MIN_TRACKS`, conserva todas con `satisfied: false`, `missingTracks = DEFAULT_MIN_TRACKS - eligibleTracks.length`, `missingDurationSec: 0` y `reason` correspondiente.
     - Si `DEFAULT_MIN_TRACKS <= eligibleTracks.length <= DEFAULT_MAX_TRACKS`, conserva todas con `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
     - Si `eligibleTracks.length > DEFAULT_MAX_TRACKS`, toma los primeros `DEFAULT_MAX_TRACKS` (`15`) índices de `orderTrackIndicesByPopularity(eligibleTracks, balance)` en orden original ascendente con `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.

### Códigos de error

Este módulo y el nodo `validate_and_fit` son 100% puros y sin I/O; no lanzan `DomainException` ni añaden códigos a `ERROR_CODES`. Toda insuficiencia de duración o cantidad se comunica exclusivamente por `gapReport`.

## Pruebas

Todas las pruebas son 100% offline con fixtures musicales realistas (`Daft Punk`, `Tame Impala`, `Soda Stereo`, `Khruangbin`, `Radiohead`, `Arctic Monkeys`, `Billie Eilish`, `The Weeknd`, `Phoenix`, `Bad Bunny`, `Gustavo Cerati`, `Parcels`, `Men I Trust`, `Crumb`, etc.), con `globalThis.fetch` espiado/bloqueado y restaurado en `afterEach(() => vi.restoreAllMocks())`.

### 1. Pruebas unitarias del algoritmo (`src/agent/nodes/duration-popularity-fit.spec.ts` — CA-1, CA-2, CA-3, CA-4, CA-5)

- **Exportaciones y contratos tipados (`expectTypeOf`):** verifica `DURATION_FIT_GAP_REASONS`, `computeDurationBounds`, `orderTrackIndicesByPopularity`, `fitTracksToDurationAndPopularity`, `selectTracksByDurationAndPopularity` y asignabilidad de `selectTracksByDurationAndPopularity` a `TrackSelectorFn`.
- **`computeDurationBounds` (CA-1, CA-5):**
  - Valores exactos (`1800 → [1710, 1890]`, `3600 → [3420, 3780]`, `180 → [171, 189]`, `14400 → [13680, 15120]`).
  - Valores con fracción (`185 → [176, 194]`) y sensibles a punto flotante (`220 → [209, 231]`).
  - Tolerancia personalizada válida (`0`, `0.1`) y fallback defensivo ante `toleranceRatio` inválido (`-0.1`, `1.5`, `NaN`) o `targetDurationSec <= 0`.
- **Ajuste exacto y ambos límites `±5%` (CA-1, CA-5):**
  - Ajuste exacto (`0 s` de error: p. ej. `targetDurationSec = 1200`, subconjunto suma exactamente `1200 s`) → `withinTolerance: true`, `missingDurationSec: 0`, `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }` sin `reason`.
  - Límite inferior exacto (`-5%`): `target = 1000`, pool cuya única suma en rango es `950` → `satisfied: true, missingDurationSec: 0`; **caso opuesto (`-5% - 1 s`)**: suma `949` → `satisfied: false, missingDurationSec: 51, reason: 'insufficient_duration'`.
  - Límite superior exacto (`+5%`): `target = 1000`, pool cuya única suma en rango es `1050` → `satisfied: true, missingDurationSec: 0`; **caso opuesto (`+5% + 1 s`)**: suma `1051` (sin opción más corta válida) → `satisfied: false, missingDurationSec: 0, reason: 'duration_exceeds_target'`.
  - Trampa voraz (`[350, 300, 300]` para `target = 600`): encuentra exactamente `[300, 300]` (`600 s`) dentro de `±5%`.
  - Pool realista grande (p. ej. `45` canciones con duraciones variadas `150–360 s` para `target = 3600 s` / `7200 s`): resuelve dentro de `±5%` con rapidez y determinismo.
- **Pool insuficiente, brechas intermedias y overshoot (CA-2, CA-5):**
  - Pool cuya suma total es menor que `-5%` (`sum = 2940` vs `target = 3600`) → devuelve todas las pistas, `withinTolerance: false`, `missingDurationSec: 660`, `gapReport: { satisfied: false, missingTracks: 0, missingDurationSec: 660, reason: 'insufficient_duration' }`.
  - Overshoot total (`target = 180`, pool `[240, 320]`) → devuelve la pista más corta (`240`), `withinTolerance: false`, `missingDurationSec: 0`, `reason: 'duration_exceeds_target'`.
  - Brecha intermedia sin solución en `±5%` (`[350, 350]` para `600` elige `700` por menor error `100 < 250`; `[400, 400]` para `600` desempata `200 === 200` a favor de `400` con `missingDurationSec: 200`, `reason: 'insufficient_duration'`).
  - Pool vacío (`[]`) en modo solo duración → `selectedTracks: []`, `missingTracks: 0`, `missingDurationSec: targetDurationSec` y cada uno de los 4 motivos de vacío (`no_resolved_tracks`, `all_tracks_explicit`, `all_tracks_excluded_artist`, `all_tracks_filtered`).
- **Pureza, determinismo e inmutabilidad (CA-3):**
  - Bloquea `globalThis.fetch` (`0` llamadas), congela el pool y `constraints` con `deepFreeze`, ejecuta múltiples llamadas consecutivas y confirma salida profundamente igual, arreglos nuevos (no compartidos con input) y ejecución síncrona.
- **Balance de popularidad sin romper duración ni cantidad (CA-4):**
  - `orderTrackIndicesByPopularity`: verifica `hits` (descendente), `discovery` (ascendente), `balanced` (intercalado de terciles alto/medio/bajo), y preservación exacta `[0..n-1]` cuando todos los ranks son iguales.
  - En modo solo duración con múltiples subconjuntos válidos en `±5%`: `hits` elige los tracks de mayor `popularityRank`, `discovery` los de menor `popularityRank`, `balanced` mezcla las tres franjas (`avgRank(hits) > avgRank(balanced) > avgRank(discovery)`), manteniendo siempre el orden relativo original en `selectedTracks`.
  - **Restricción prevalece sobre popularidad (CA-4):** en modo duración, si solo las pistas de bajo `popularityRank` permiten caer dentro de `±5%`, incluso con `popularityBalance: 'hits'` devuelve el subconjunto válido en `±5%` (y su simétrico: solo pistas populares caben en `±5%` bajo `'discovery'`).
  - En modo cantidad exacta (`targetTrackCount`) y rango default (`10–15`) con excedente `+40%`: `hits`, `balanced` y `discovery` seleccionan los perfiles esperados cumpliendo siempre la cantidad exacta o el tope `15`.
  - En modo combinado (`targetTrackCount` + `targetDurationSec`): respeta exactamente `targetTrackCount`, elige el subconjunto de ese tamaño más cercano a `targetDurationSec` (aplicando `popularityBalance` dentro de `±5%`), y reporta `satisfied: true, missingTracks: 0, missingDurationSec: 0` aunque ningún subconjunto de `k` pistas llegue a `±5%`; si el pool tiene `< targetTrackCount`, reporta `missingTracks` exacto y `reason: 'insufficient_tracks'`.
- **Saneamiento defensivo:** pistas con `durationSec: 0` / `-10` / `NaN` o `popularityRank: -5` / `NaN` no lanzan error ni corrompen `totalDurationSec` ni `missingDurationSec`.

### 2. Pruebas unitarias actualizadas del nodo (`src/agent/nodes/validate-and-fit.node.spec.ts` — CA-1..CA-5)

- Actualiza `GAP_REASONS` y `expectTypeOf<GapReason>()` para incluir `'insufficient_duration'` y `'duration_exceeds_target'`.
- Actualiza las pruebas de modo solo duración en `validateAndFit` para validar el nuevo default (ajuste `±5%`, `missingDurationSec` exacto en pool insuficiente/vacío/all-explicit), manteniendo cobertura explícita de `selectTracksByCount` y del seam `options.selectTracks`.
- Añade escenario compuesto: filtros duros (`allowExplicit: false`, `excludedArtists`) seguidos automáticamente del ajuste `±5%` + `popularityBalance` sobre las pistas elegibles restantes.

### 3. Integración offline con `StateGraph(PlaylistGraphState)` y barrel (`src/agent/nodes/validate-and-fit.integration.spec.ts` — CA-1..CA-5)

- Verifica re-exportación de valores y tipos de `./nodes/duration-popularity-fit` desde `src/agent/index.ts` y actualiza `expectTypeOf<GapReason>()`.
- Escenario 1 pase (0 reintentos) en modo solo duración: `validate_and_fit` filtra pistas explícitas y ajusta el pool restante dentro de `±5%` respetando `popularityBalance: 'discovery'`, saltando `fill_gaps`.
- Escenario 2 pases con `fill_gaps`: pase 1 en modo solo duración resulta insuficiente y reporta `missingDurationSec` exacto con `reason: 'insufficient_duration'`; `fill_gaps` añade pistas complementarias y pase 2 logra `±5%` con `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }` y `retryCount === 1`.
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para verificar ausencia de regresiones.
- **Mocks / Fakes:** cero I/O y cero llamadas externas; `globalThis.fetch` bloqueado en todas las suites.
