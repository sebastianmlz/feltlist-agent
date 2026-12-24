# Design — 010-validate-and-fit

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006-agent-state-schemas/`, `specs/008-plan-and-propose/`, `specs/009-resolve-catalog/`), `#13`, `#68`, `#69`, `#14`, `#22` y Engram, y debe respetarse en la implementación (el implementador no tiene acceso a Engram):

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`):** Node.js 22+, NestJS v11 CommonJS (`module: "commonjs"`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`. Nunca leer `process.env` fuera de `src/config/`. No se añaden dependencias nuevas en esta feature.
- **Convención de nodos LangGraph de Fase 2 (`specs/008-plan-and-propose/design.md`, `specs/009-resolve-catalog/design.md`):**
  - Cada nodo se implementa como **factory funcional pura** sin wrapper `@Injectable()` (`createPlanAndProposeNode`, `createResolveCatalogNode`), exportando constante de nombre (`*_NODE_NAME`), tipos de opciones/función y la factory.
  - En `@langchain/langgraph ^1.8.2`, `StateGraph(PlaylistGraphState).addNode(name, fn)` acepta directamente funciones síncronas `(state: PlaylistGraphStateType) => PlaylistGraphUpdateType` (verificado en `src/agent/agent-state.integration.spec.ts`).
  - `#69` (`src/agent/playlist.graph.ts`) cableará el grafo lineal `plan_and_propose → resolve_catalog → validate_and_fit` llamando `createValidateAndFitNode()`.
- **Constantes y tipos ya cerrados (`src/agent/schemas.ts`, `src/agent/state.ts`):**
  - `DEFAULT_MIN_TRACKS = 10`, `DEFAULT_MAX_TRACKS = 15`, `DURATION_TOLERANCE_RATIO = 0.05`, `MAX_LLM_RETRIES = 1`, `MIN_TARGET_TRACK_COUNT = 1`, `MAX_TARGET_TRACK_COUNT = 50`.
  - `ParsedConstraints`: `{ targetDurationSec?: number; targetTrackCount?: number; allowExplicit: boolean; popularityBalance: PopularityBalance; moodTags: string[]; seedArtists?: string[]; excludedArtists?: string[]; }`. Nota: `parsePlanAndProposeOutput` normaliza `null` y arreglos vacíos en opcionales a `undefined`, y **no** recorta `excludedArtists` (`// Recortar esta lista ignoraría en silencio una exclusión que pidió el usuario`).
  - `PlaylistGapReport`: `{ satisfied: boolean; missingTracks: number; missingDurationSec: number; reason?: string; }`.
  - En `PlaylistGraphState` (`src/agent/state.ts`):
    - `resolvedTracks` ya viene deduplicado entre pases por `mergeResolvedTracks` (`deduplicateTracks(..., { preferClean: true })`).
    - `validatedTracks` tiene reducer de sobrescritura `(_left, right) => [...right]`.
    - `rejectedTracks` tiene reducer de sobrescritura `(_left, right) => [...right]`.
    - `gapReport` tiene reducer de sobrescritura `(_left, right) => right`.
- **Utilidades de normalización de artistas reutilizables (`src/catalog/track-normalizer.ts`, re-exportadas en `@/catalog`):**
  - `normalizeArtist(artist)`: quita créditos `(feat. ...)`, `(with ...)` y `feat./ft./featuring ...`, normaliza texto latino/griego (minúsculas, sin tildes, ligaduras, `&` → `and`) y quita prefijo `the `.
  - `splitArtistMembers(artist)`: quita créditos con `stripCredits` y divide por `[&+,]|\s(?:and|x)\s`, aplicando `normalizeArtist` a cada integrante.
  - **Detalle crítico de `stripCredits`:** al quitar `feat./ft./featuring/with`, `normalizeArtist` y `splitArtistMembers` descartan el artista invitado en créditos como `"Future feat. Drake"` o `"Future (ft. Drake)"`. Por tanto, el matcher de `excludedArtists` debe inspeccionar también los invitados acreditados en `track.artist` para no dejar escapar a un artista excluido cuando aparece como `feat.`.
- **Frontera con `#68`, `#14` y `#22`:**
  - `#68` implementará la selección de subconjuntos por `targetDurationSec` (`±5%`), cálculo de `missingDurationSec` y ordenación/balanceo por `popularityBalance` usando el pool filtrado por `#13`.
  - `#14` leerá `gapReport.satisfied`, `gapReport.missingTracks`, `gapReport.missingDurationSec`, `gapReport.reason`, `validatedTracks`, `rejectedTracks` y `retryCount` para decidir si enruta a `fill_gaps` (`!gapReport.satisfied && retryCount < MAX_LLM_RETRIES`).
  - `#22` (`assemble_response`) es el único nodo responsable de lanzar `DomainException('INSUFFICIENT_TRACKS', ...)` si al terminar el grafo siguen quedando `0` pistas válidas.
- **Convenciones de lint en tests (`specs/008` y `specs/009`):**
  - Evitar non-null assertions (`!`) y usar estrechamiento con variables locales.
  - Restaurar siempre spies/mocks en `afterEach(() => vi.restoreAllMocks())`.
  - Usar `expectTypeOf` de Vitest para verificar exportaciones de tipos y asignabilidad.

## Decisiones de diseño

Las cuatro decisiones siguientes fueron confirmadas por el usuario en grilling (`1A`, `2A`, `3A`, `4A`):

- **1A — Filtro determinista de `excludedArtists` incluido en `#13` junto al filtro de `explicit`:**
  - `filterEligibleTracks` aplica en un único paso puro ambos filtros duros del pool (`allowExplicit === false` y `excludedArtists`), dejando el pool listo para que `#68` se enfoque exclusivamente en duración y popularidad.
  - *Por qué:* `#13` es el nodo de filtros duros, `#68` solo cubre duración y popularidad, y `schemas.ts` preserva `excludedArtists` íntegro específicamente para no ignorar exclusiones pedidas por el usuario.
  - Cada entrada de `excludedArtists` se normaliza con `normalizeArtist(entry)` (con fallback `entry.trim().toLowerCase()` si es solo símbolos; cadenas vacías se ignoran) **sin dividirla** (evitando que `"Tyler, the Creator"` se parta en `"tyler"`). Contra cada pista, se comparan por igualdad exacta los candidatos extraídos de `track.artist`: `normalizeArtist(track.artist)`, `splitArtistMembers(track.artist)` y los invitados dentro de créditos `feat./ft./featuring/with` presentes en `track.artist` (divididos por `[&+,]|\s(?:and|x)\s` y normalizados). Nunca se usa coincidencia por subcadena (`includes`), evitando falsos positivos como `"Nick Drake"` al excluir `"Drake"`.
- **2A — `state.rejectedTracks` contiene solo descartes por filtros duros (no sobrantes del recorte por cantidad):**
  - Cuando el pool elegible supera `targetTrackCount` o `DEFAULT_MAX_TRACKS` (`15`) debido al colchón `+40%`, los sobrantes elegibles simplemente no se incluyen en `validatedTracks` y **no** se colocan en `rejectedTracks`.
  - *Por qué:* Esos tracks son válidos musicalmente y no violaron ninguna restricción; mantener `rejectedTracks` limitado a rechazos por filtros duros da semántica limpia a `fill_gaps` (`#14`) y separa con claridad la etapa de filtrado (`filterEligibleTracks`) de la de selección (`selectTracksByCount` / `#68`).
- **3A — Modo solo `targetDurationSec` (sin `targetTrackCount`) en `#13` conserva todas las elegibles y expone seam para `#68`:**
  - Si `targetDurationSec` está definido y `targetTrackCount` está ausente, `#13` **no** aplica el tope default `10–15` (que truncaría playlists de 1–2 h). Devuelve todas las `eligibleTracks` en orden determinista con `missingDurationSec: 0` (diferido a `#68`), `satisfied: eligibleTracks.length > 0`, y solo marca `satisfied: false, missingTracks: 1` si `eligibleTracks.length === 0`.
  - `createValidateAndFitNode(options?)` y `validateAndFit(state, options?)` aceptan `options?.selectTracks?: TrackSelectorFn` (por defecto `selectTracksByCount`) para que `#68` enchufe su algoritmo de duración `±5%` y popularidad sin reescribir el filtrado ni romper el contrato con `#69`.
  - *Por qué:* Evita fijar prematuramente en `#13` la fórmula exacta de `missingDurationSec` que pertenece a `#68`, a la vez que permite compilar y probar el grafo lineal en `#69` sin truncar playlists por duración.
- **4A — Fallback determinista seguro cuando `state.constraints === null`:**
  - Si `state.constraints` es `null`, el nodo no lanza excepción: aplica el comportamiento por defecto (`allowExplicit: true`, sin `excludedArtists`, rango `10–15` canciones).
  - *Por qué:* Mantiene consistencia con `resolve_catalog` (`009`) y el carácter 100% puro sin excepciones del nodo.
- **Función síncrona pura + factory consistente (`validateAndFit` + `createValidateAndFitNode`):**
  - Se exportan tanto la función pura directa `validateAndFit(state, options?)` como la factory `createValidateAndFitNode(options?)`, ambas síncronas, sin I/O y directamente compatibles con `StateGraph(PlaylistGraphState).addNode(...)`.
  - `gapReport.reason` utiliza una unión cerrada `GAP_REASONS` (`all_tracks_explicit`, `all_tracks_excluded_artist`, `all_tracks_filtered`, `no_resolved_tracks`, `insufficient_tracks`) únicamente cuando `satisfied === false`, omitiendo la propiedad `reason` cuando `satisfied === true`.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/nodes/validate-and-fit.node.ts` — Constantes (`VALIDATE_AND_FIT_NODE_NAME`, `GAP_REASONS`), tipos (`GapReason`, `FilterTracksResult`, `TrackSelectionResult`, `TrackSelectorFn`, `ValidateAndFitNodeOptions`, `ValidateAndFitResult`, `ValidateAndFitNodeFn`), funciones puras (`filterEligibleTracks`, `selectTracksByCount`, `validateAndFit`) y factory (`createValidateAndFitNode`).
- `src/agent/index.ts` — Barrel actualizado re-exportando `./nodes/validate-and-fit.node`.

### Contratos del nodo (`src/agent/nodes/validate-and-fit.node.ts`)

```ts
import type { ResolvedCatalogTrack } from '@/catalog';
import type { ParsedConstraints } from '../schemas';
import type { PlaylistGapReport, PlaylistGraphStateType } from '../state';

export const VALIDATE_AND_FIT_NODE_NAME = 'validate_and_fit';

export const GAP_REASONS = [
  'all_tracks_explicit',
  'all_tracks_excluded_artist',
  'all_tracks_filtered',
  'no_resolved_tracks',
  'insufficient_tracks',
] as const;

export type GapReason = (typeof GAP_REASONS)[number];

export interface FilterTracksResult {
  eligibleTracks: ResolvedCatalogTrack[];
  rejectedTracks: ResolvedCatalogTrack[];
  rejectedExplicitCount: number;
  rejectedExcludedArtistCount: number;
}

export type FilterRejectionSummary = Pick<
  FilterTracksResult,
  'rejectedExplicitCount' | 'rejectedExcludedArtistCount'
>;

export interface TrackSelectionResult {
  selectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

export type TrackSelectorFn = (
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary: FilterRejectionSummary,
) => TrackSelectionResult;

export interface ValidateAndFitNodeOptions {
  /** Estrategia pura de selección sobre pistas elegibles (default: `selectTracksByCount`; seam para `#68`). */
  selectTracks?: TrackSelectorFn;
}

export interface ValidateAndFitResult {
  validatedTracks: ResolvedCatalogTrack[];
  rejectedTracks: ResolvedCatalogTrack[];
  gapReport: PlaylistGapReport;
}

export type ValidateAndFitNodeFn = (
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
) => ValidateAndFitResult;

export function filterEligibleTracks(
  resolvedTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
): FilterTracksResult;

export function selectTracksByCount(
  eligibleTracks: readonly ResolvedCatalogTrack[],
  constraints: ParsedConstraints | null,
  filterSummary?: FilterRejectionSummary,
): TrackSelectionResult;

export function validateAndFit(
  state: Pick<PlaylistGraphStateType, 'resolvedTracks' | 'constraints'>,
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitResult;

export function createValidateAndFitNode(
  options?: ValidateAndFitNodeOptions,
): ValidateAndFitNodeFn;
```

### Contrato de comportamiento

1. **`filterEligibleTracks(resolvedTracks, constraints)`:**
   - No muta `resolvedTracks`, `constraints` ni ningún track.
   - Determina `disallowExplicit = constraints?.allowExplicit === false`.
   - Construye `excludedSet: Set<string>` a partir de `constraints?.excludedArtists ?? []`: para cada nombre, calcula `normalizeArtist(name) || name.trim().toLowerCase()`; si resulta no vacío, lo agrega al `Set`.
   - Recorre `resolvedTracks` en orden:
     - `isExplicitRejected = disallowExplicit && track.explicit === true`.
     - `isExcludedArtistRejected = excludedSet.size > 0 && extractArtistCandidates(track.artist).some((candidate) => excludedSet.has(candidate))`.
     - Si `isExplicitRejected`, incrementa `rejectedExplicitCount`.
     - Si `isExcludedArtistRejected`, incrementa `rejectedExcludedArtistCount`.
     - Si `isExplicitRejected || isExcludedArtistRejected`, agrega `track` (una sola vez) a `rejectedTracks`; si no, lo agrega a `eligibleTracks`.
   - **`extractArtistCandidates(artist)` (helper interno puro):**
     - Incluye `normalizeArtist(artist) || artist.trim().toLowerCase()` (si no vacío).
     - Incluye cada elemento de `splitArtistMembers(artist)`.
     - Extrae invitados de créditos en `artist`: bloques delimitados `(...)`/`[...]` que comiencen con `feat`/`featuring`/`ft`/`with` y colas `\s+(?:feat(?:uring)?|ft)\.?\s+...`, los divide por `[&+,]|\s(?:and|x)\s` y agrega `normalizeArtist(part) || part.trim().toLowerCase()` de cada parte no vacía.
     - Devuelve los candidatos únicos no vacíos.
   - **Nunca** filtra por `previewUrl`, `coverUrl` ni `isrc`.

2. **`selectTracksByCount(eligibleTracks, constraints, filterSummary)`:**
   - Extrae `targetTrackCount` entero positivo si `constraints?.targetTrackCount` es un número finito `> 0` (`Math.trunc`); de lo contrario `undefined`.
   - Extrae `hasTargetDuration = constraints?.targetDurationSec !== undefined && Number.isFinite(constraints.targetDurationSec) && constraints.targetDurationSec > 0`.
   - **Caso A (`targetTrackCount !== undefined`, con o sin `targetDurationSec`):**
     - `selectedTracks = eligibleTracks.slice(0, targetTrackCount)`.
     - `missingTracks = Math.max(0, targetTrackCount - selectedTracks.length)`.
   - **Caso B (`targetTrackCount === undefined && !hasTargetDuration`, incluyendo `constraints === null`):**
     - `selectedTracks = eligibleTracks.slice(0, DEFAULT_MAX_TRACKS)` (`15`).
     - `missingTracks = Math.max(0, DEFAULT_MIN_TRACKS - selectedTracks.length)` (`10`).
   - **Caso C (`targetTrackCount === undefined && hasTargetDuration`):**
     - `selectedTracks = [...eligibleTracks]`.
     - `missingTracks = selectedTracks.length === 0 ? 1 : 0`.
   - Construye `gapReport`:
     - Si `missingTracks === 0`: `{ satisfied: true, missingTracks: 0, missingDurationSec: 0 }` (sin propiedad `reason`).
     - Si `missingTracks > 0`: `{ satisfied: false, missingTracks, missingDurationSec: 0, reason: resolveGapReason(selectedTracks.length, filterSummary) }`.
   - **`resolveGapReason(selectedCount, filterSummary)`:**
     - Si `selectedCount > 0`: `'insufficient_tracks'`.
     - Si `selectedCount === 0`:
       - `explicit > 0 && excluded === 0` → `'all_tracks_explicit'`
       - `excluded > 0 && explicit === 0` → `'all_tracks_excluded_artist'`
       - `explicit > 0 && excluded > 0` → `'all_tracks_filtered'`
       - en caso contrario (`explicit === 0 && excluded === 0`) → `'no_resolved_tracks'`.

3. **`validateAndFit(state, options?)` y `createValidateAndFitNode(options?)`:**
   - `validateAndFit` ejecuta `filterEligibleTracks(state.resolvedTracks, state.constraints)` y delega la selección a `options?.selectTracks ?? selectTracksByCount`, devolviendo `{ validatedTracks: selectedTracks, rejectedTracks, gapReport }`.
   - `createValidateAndFitNode(options?)` devuelve `(state) => validateAndFit(state, options)`.
   - `ValidateAndFitResult` es asignable a `PlaylistGraphUpdateType` y `ValidateAndFitNodeFn` es asignable al callback de `StateGraph(PlaylistGraphState).addNode(VALIDATE_AND_FIT_NODE_NAME, fn)`.

### Códigos de error

Este nodo es 100% puro, determinista y sin I/O; no lanza `DomainException` ni modifica `ERROR_CODES` ni `HttpExceptionFilter`. Los escenarios con `0` tracks válidos se reportan mediante `gapReport` (`satisfied: false`) para que `fill_gaps` (`#14`) intente completar el pool y `assemble_response` (`#22`) lance `INSUFFICIENT_TRACKS` solo si tras agotar reintentos siguen quedando `0` pistas.

## Pruebas

Todas las pruebas son 100% offline con fixtures musicales realistas (`Daft Punk - Instant Crush`, `Tame Impala - Let It Happen`, `Soda Stereo - De Música Ligera`, `Kendrick Lamar - HUMBLE.` explícita y limpia, `Dr. Dre - Still D.R.E.` explícita, `Drake - God's Plan`, `Future & Drake - Wait For U`, `Future feat. Drake - Life Is Good`, `Nick Drake - Pink Moon`, `The Weeknd - Blinding Lights`, `Khruangbin - Time (You and I)` con `previewUrl: null`), cubriendo explícitamente **pares positivos y negativos/opuestos**. Se espía `globalThis.fetch` para blindar cero I/O y se restauran spies en `afterEach(() => vi.restoreAllMocks())`.

### 1. Pruebas unitarias del nodo y helpers (`src/agent/nodes/validate-and-fit.node.spec.ts` — CA-1, CA-2, CA-3, CA-4, CA-5)

- **Exportaciones y contratos de tipos (CA-1, CA-5):**
  - Verifica `VALIDATE_AND_FIT_NODE_NAME === 'validate_and_fit'` y `GAP_REASONS`.
  - Verifica con `expectTypeOf` que `ValidateAndFitResult` extiende `PlaylistGraphUpdateType`, que `ValidateAndFitNodeFn` acepta `PlaylistGraphStateType`, y las firmas de `filterEligibleTracks`, `selectTracksByCount`, `validateAndFit` y `createValidateAndFitNode`.
- **Pureza, determinismo e inmutabilidad (CA-1):**
  - Espía `globalThis.fetch` y confirma `0` llamadas.
  - Invoca `validateAndFit` múltiples veces sobre el mismo input congelado (`Object.freeze` en arrays y objetos): retorna siempre resultados profundamente iguales, sin lanzar por mutación y devolviendo arreglos nuevos independientes del input.
- **Filtro estricto de explicitud — pares positivos y opuestos (CA-2, CA-5):**
  - `allowExplicit: false` con mezcla de pistas explícitas y limpias → `validatedTracks` contiene cero pistas con `explicit === true`; todas las explícitas quedan en `rejectedTracks` preservando orden.
  - **Caso all-explicit (CA-5):** 100% de pistas con `explicit: true` y `allowExplicit: false` (tanto con `targetTrackCount: 5` como en modo default `10–15`) → `validatedTracks: []`, `rejectedTracks` con todas las pistas, `gapReport: { satisfied: false, missingTracks: 5 | 10, missingDurationSec: 0, reason: 'all_tracks_explicit' }`, sin lanzar excepción.
  - **Caso opuesto:** `allowExplicit: true` con las mismas pistas explícitas → todas se conservan como elegibles, `rejectedTracks: []`.
- **Filtro de `excludedArtists` — pares positivos y opuestos (CA-2):**
  - Excluye artista exacto con distinto casing/tildes (`"Soda Stéreo"` vs `"soda stereo"`), prefijo `"The "` (`"The Weeknd"` vs `"Weeknd"`), colaboración (`"Future & Drake"`), invitado acreditado (`"Future feat. Drake"`, `"Future (ft. Drake)"`, `"Future (with Drake)"`), y nombre compuesto (`"Tyler, The Creator"`).
  - **Caso opuesto (no falsos positivos):** excluir `"Drake"` **no** excluye a `"Nick Drake"`; excluir `"Tyler, The Creator"` **no** excluye a `"Tyler"`; entradas vacías/espacios en `excludedArtists` se ignoran.
  - **Doble infracción:** pista con `explicit: true` y artista en `excludedArtists` cuando `allowExplicit: false` aparece **una sola vez** en `rejectedTracks`, incrementando ambos contadores en `filterEligibleTracks`.
  - **Rechazo total por artista excluido y combinado:** `100%` excluidos → `reason: 'all_tracks_excluded_artist'`; mezcla explícito + artista excluido dejando `0` elegibles → `reason: 'all_tracks_filtered'`.
- **Preservación de pistas sin preview/portada/ISRC:**
  - Pistas limpias con `previewUrl: null, previewSource: 'none', coverUrl: null, isrc: null` pasan a `validatedTracks` intactas y no entran en `rejectedTracks`.
- **Reglas de cantidad solicitada, rango default `10–15`, solo duración y `constraints: null` (CA-3, CA-4, CA-5):**
  - **`targetTrackCount` exacto:**
    - Pool mayor (`14` elegibles para `targetTrackCount: 10`) → `validatedTracks.length === 10` (orden preservado), `rejectedTracks: []` (sobrantes no se marcan como rechazados), `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }` y `'reason' in gapReport === false`.
    - Pool exacto (`10` para `10`, límite inferior `1` para `1`, límite superior `50` para `50`) → `satisfied: true, missingTracks: 0`.
    - **Pool insuficiente (CA-4, CA-5):** `7` elegibles para `targetTrackCount: 10` → `validatedTracks.length === 7`, `gapReport: { satisfied: false, missingTracks: 3, missingDurationSec: 0, reason: 'insufficient_tracks' }`.
    - Coexistencia `targetTrackCount` + `targetDurationSec` (`targetTrackCount: 8, targetDurationSec: 1800`): respeta `targetTrackCount` exacto (`8`).
  - **Rango por defecto `10–15` (sin `targetTrackCount` ni `targetDurationSec`):**
    - `9` elegibles → `validatedTracks.length === 9`, `gapReport: { satisfied: false, missingTracks: 1, missingDurationSec: 0, reason: 'insufficient_tracks' }`.
    - `10` elegibles → `validatedTracks.length === 10`, `satisfied: true, missingTracks: 0`.
    - `12` elegibles → `validatedTracks.length === 12`, `satisfied: true, missingTracks: 0`.
    - `15` elegibles → `validatedTracks.length === 15`, `satisfied: true, missingTracks: 0`.
    - `21` elegibles (colchón `+40%`) → `validatedTracks.length === 15`, `rejectedTracks: []`, `satisfied: true, missingTracks: 0`.
  - **Solo `targetDurationSec` (sin `targetTrackCount`, decisión 3A):**
    - `22` elegibles con `targetDurationSec: 5400` → conserva las `22` pistas sin truncar a `15`, `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
    - `0` elegibles con `targetDurationSec: 2700` (por `resolvedTracks: []` o all-explicit) → `validatedTracks: []`, `gapReport: { satisfied: false, missingTracks: 1, missingDurationSec: 0, reason: 'no_resolved_tracks' | 'all_tracks_explicit' }`.
  - **`resolvedTracks: []`:** `validatedTracks: []`, `rejectedTracks: []`, `gapReport.reason === 'no_resolved_tracks'` con `missingTracks` exacto (`targetTrackCount` o `10` o `1`).
  - **`state.constraints === null`:** fallback determinista a `allowExplicit: true` + default `10–15` sin lanzar error.
- **Seam `options.selectTracks` para `#68`:**
  - Pasar un `selectTracks` personalizado a `createValidateAndFitNode({ selectTracks })` recibe únicamente `eligibleTracks` (ya filtrados), `constraints` y `filterSummary` con los conteos reales de rechazo, y su resultado puebla `validatedTracks` y `gapReport`.

### 2. Integración offline con `StateGraph(PlaylistGraphState)` y barrel (`src/agent/nodes/validate-and-fit.integration.spec.ts` — CA-1, CA-2, CA-3, CA-4, CA-5)

- Bloquea `globalThis.fetch` en `beforeEach` y restaura en `afterEach`.
- Compila un `StateGraph(PlaylistGraphState)` real en memoria conectando `createValidateAndFitNode()` bajo `VALIDATE_AND_FIT_NODE_NAME`:
  1. **Pase único satisfecho (0 reintentos):** 12 pistas elegibles en modo default (`10–15`) + 2 pistas explícitas con `allowExplicit: false` → `validate_and_fit` filtra las 2 explícitas a `rejectedTracks`, valida las 12 limpias, marca `gapReport.satisfied === true` y salta `fill_gaps` (`retryCount === 0`).
  2. **Ciclo de 2 pases con `fill_gaps` (recuperación de brecha exacta):** `targetTrackCount: 3`, `allowExplicit: false`, `excludedArtists: ['Drake']`. Pase 1 trae 1 limpia, 1 explícita y 1 de `Future & Drake` → `validate_and_fit` reporta `validatedTracks` (1), `rejectedTracks` (2) y `gapReport: { satisfied: false, missingTracks: 2, missingDurationSec: 0, reason: 'insufficient_tracks' }`, enrutando a `fill_gaps`; pase 2 añade 2 limpias (y una versión limpia de la pista explícita del pase 1, que `mergeResolvedTracks` promueve con `preferClean: true`) → `validate_and_fit` sobrescribe `validatedTracks` (3), `rejectedTracks` (1, solo `Future & Drake`) y `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
  3. **Escenario all-explicit con tope de reintento (`MAX_LLM_RETRIES = 1`):** pase 1 y pase 2 solo aportan pistas explícitas con `allowExplicit: false` → `validate_and_fit` no lanza excepción, mantiene `validatedTracks: []`, `rejectedTracks` con todas las explícitas y `gapReport.reason === 'all_tracks_explicit'`, y el grafo respeta el límite `retryCount === 1` terminando limpiamente hacia `assemble_response`.
  4. **Barrel `src/agent/index.ts` (CA-5):** verifica re-exportación de valores (`VALIDATE_AND_FIT_NODE_NAME`, `GAP_REASONS`, `filterEligibleTracks`, `selectTracksByCount`, `validateAndFit`, `createValidateAndFitNode`) y tipos (`GapReason`, `FilterTracksResult`, `FilterRejectionSummary`, `TrackSelectionResult`, `TrackSelectorFn`, `ValidateAndFitNodeOptions`, `ValidateAndFitResult`, `ValidateAndFitNodeFn`) con `expectTypeOf`.

### Distribución de tests

- **Unitarios (`src/agent/nodes/validate-and-fit.node.spec.ts`):** cubre CA-1, CA-2, CA-3, CA-4 y CA-5.
- **Integración offline (`src/agent/nodes/validate-and-fit.integration.spec.ts`):** cubre CA-1, CA-2, CA-3, CA-4 y CA-5 (`StateGraph(PlaylistGraphState)` real en memoria + barrel `src/agent/index.ts`).
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para confirmar ausencia de regresiones; no se añaden endpoints HTTP en esta feature (llegan en `#15`).
- **Mocks / Fakes:** no existe I/O ni llamadas externas en esta feature; los nodos vecinos en `validate-and-fit.integration.spec.ts` son funciones puras en memoria con fixtures estáticos y `globalThis.fetch` bloqueado. **Nunca** realizar llamadas reales a Gemini, Deezer ni iTunes.
