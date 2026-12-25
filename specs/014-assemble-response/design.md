# Design — 014-assemble-response

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006`–`013`), `#69`, `#14`, `#22`, `#15` y Engram, para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS (`declaration: true`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`. Sin dependencias nuevas ni lecturas directas de `process.env`.
- **Contratos ya existentes que se reutilizan sin modificar:**
  - `src/common/errors.ts`: ya define `'INSUFFICIENT_TRACKS'` en `ERROR_CODES` y `DomainException(code, message, status, details?)`, mapeado automáticamente por `HttpExceptionFilter` al sobre `{ error: { code, message, requestId, details? } }`.
  - `src/catalog/catalog.types.ts`: ya exporta `CATALOG_PROVIDERS = ['deezer', 'itunes']`, `DEEZER_ATTRIBUTION = { name: 'Deezer', url: 'https://www.deezer.com' }`, `ITUNES_ATTRIBUTION = { name: 'iTunes', notice: 'provided courtesy of iTunes', url: 'https://www.apple.com/itunes/' }`, `CatalogAttribution`, `CatalogProvider`, `ResolvedCatalogTrack`.
  - `src/agent/state.ts`: ya define exactamente el contrato de salida de `assemble_response` en `AssembledPlaylist` y `PlaylistResponseMetrics`, y el canal `finalPlaylist: Annotation<AssembledPlaylist | null>` en `PlaylistGraphState`:
    ```ts
    export interface PlaylistResponseMetrics {
      llmCalls: number;
      retryCount: number;
      resolvedCount: number;
      fallbackUsedCount: number;
      latencyMs: number;
    }

    export interface AssembledPlaylist {
      title: string;
      moodSummary: string;
      coverCollageUrls: string[];
      totalDurationSec: number;
      trackCount: number;
      constraintsApplied: ParsedConstraints;
      attribution: CatalogAttribution;
      metrics: PlaylistResponseMetrics;
      tracks: ResolvedCatalogTrack[];
    }
    ```
  - `src/agent/playlist.graph.ts`: ya exporta `PLAYLIST_GRAPH_OPTIONS_TOKEN`, `PostValidationRoute`, `PlaylistGraphDeps`, `PlaylistGraphOptions`, `PlaylistGraphRunOptions`, `CompiledPlaylistGraph`, `routeAfterValidateAndFit`, `compilePlaylistGraph` y `@Injectable() PlaylistGraphRunner`. `PlaylistGraphRunner.run` ya fija `metrics: { startedAtMs: this.now() }` en la entrada del grafo y `plan_and_propose` preserva ese timestamp si es `> 0`.
  - `src/agent/agent.module.ts`: no requiere cambios; `PlaylistGraphRunner` ya compila el grafo vía `compilePlaylistGraph`.
- **Impacto sobre pruebas existentes (`src/agent/playlist.graph.spec.ts` y `src/agent/agent.module.spec.ts`):**
  - En `#14` (`specs/013-fill-gaps-loop`), `routeAfterValidateAndFit` devolvía `END` como destino terminal temporal. Al conectar `assemble_response`, `PostValidationRoute` pasa a `typeof FILL_GAPS_NODE_NAME | typeof ASSEMBLE_RESPONSE_NODE_NAME`, los tests de `routeAfterValidateAndFit` actualizan `END` → `ASSEMBLE_RESPONSE_NODE_NAME`, los tests que verificaban `finalPlaylist: null` en caminos con pistas válidas pasan a verificar `finalPlaylist` poblado, y el test de 100% `not_found` (que termina el reintento con `validatedTracks: []`) pasa a verificar que el grafo ejecuta 2 llamadas al LLM (`retryCount: 1`) y luego rechaza en `assemble_response` con `DomainException('INSUFFICIENT_TRACKS', ..., 422)`.
- **Frontera con `#15` (`POST /playlists/generate`):**
  - `PlaylistsService` inyectará `PlaylistGraphRunner`, ejecutará `runner.run(prompt)` y retornará `state.finalPlaylist` (siempre no nulo en una corrida exitosa porque `assemble_response` garantiza un `AssembledPlaylist` o lanza `DomainException('INSUFFICIENT_TRACKS')`).
- **Convenciones de lint y pruebas del repo:**
  - Evitar non-null assertions (`!`) en tests y estrechar con variables locales.
  - Usar `import type` para tipos puros (`@typescript-eslint/consistent-type-imports`).
  - Bloquear `globalThis.fetch` en tests offline y restaurar spies en `afterEach(() => vi.restoreAllMocks())`.
  - Verificar exportaciones de tipos con `expectTypeOf` de Vitest.

## Decisiones de diseño

Las tres decisiones clave fueron confirmadas por el usuario en grilling (`1A`, `2A`, `3A`):

- **1A — `DomainException('INSUFFICIENT_TRACKS')` con HTTP `422 Unprocessable Entity` y `details` diagnósticos seguros:**
  - Cuando `state.validatedTracks.length === 0`, `assemble_response` lanza `new DomainException('INSUFFICIENT_TRACKS', 'Could not assemble a playlist with any valid tracks', HttpStatus.UNPROCESSABLE_ENTITY, details)`.
  - `details` (`InsufficientTracksDetails`) contiene únicamente `{ reason, resolvedCount, rejectedCount, unresolvedCount, retryCount }`, donde `reason` toma `state.gapReport?.reason ?? 'no_resolved_tracks'`.
  - *Por qué:* `422` expresa con precisión semántica que la petición fue válida pero no pudo producir ninguna pista válida tras los filtros/catálogo; `details` ayuda a depuración y feedback en frontend sin exponer información interna ni stack traces.
- **2A — Atribución ToS combinada (`state.attribution` + inspección defensiva de `validatedTracks`):**
  - `resolveFinalAttribution(state.attribution, tracks)` garantiza siempre `'deezer'` en `providers` (orden canónico `CATALOG_PROVIDERS`) y `deezer: DEEZER_ATTRIBUTION` porque existen pistas ensambladas del catálogo principal.
  - Incluye `'itunes'` en `providers` y `itunes: state.attribution.itunes ?? ITUNES_ATTRIBUTION` cuando **cualquiera** de estas condiciones se cumple: `state.attribution.providers.includes('itunes')`, `state.attribution.itunes !== undefined`, o alguna pista de `tracks` tiene `previewSource === 'itunes'`. Si ninguna se cumple, omite la clave `itunes`.
  - *Por qué:* Cuando iTunes aporta únicamente `coverUrl` (y Deezer ya tenía `previewUrl`), `track.previewSource` sigue siendo `'deezer'`; conservar la atribución acumulada en `state.attribution` evita perder el crédito ToS obligatorio (*"provided courtesy of iTunes"*), mientras que revisar `previewSource` hace que el nodo también sea correcto si se invoca de forma aislada en tests unitarios.
- **3A — `metrics.resolvedCount` como total de pistas únicas resueltas en catálogo:**
  - `metrics.resolvedCount = Math.max(state.resolvedTracks.length, tracks.length)`.
  - *Por qué:* Diferencia cuántas pistas resolvió el catálogo (`resolvedCount`) de cuántas entraron a la playlist final (`trackCount = tracks.length`) tras filtros de explícito, artistas excluidos y ajuste de duración/popularidad, dando observabilidad real en la respuesta y en `#70` (evals), y protegiendo además invocaciones unitarias donde solo se pase `validatedTracks`.
- **4 — Nodo síncrono puro con reloj inyectable `now` propagado desde `PlaylistGraphOptions`:**
  - `createAssembleResponseNode(options?: AssembleResponseNodeOptions)` acepta `{ now?: () => number }` (default `Date.now`), y `compilePlaylistGraph` hereda `options.now` con la misma precedencia que `plan_and_propose` (`options.assembleResponse?.now` sobre `options.now`).
  - *Por qué:* Permite pruebas deterministas de `latencyMs` sin `vi.useFakeTimers()` frágiles y mantiene consistente el patrón de opciones del grafo.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/nodes/assemble-response.node.ts` — Constantes, tipos, helpers puros (`extractCoverCollageUrls`, `resolveFinalAttribution`, `computeLatencyMs`), función `assembleResponse` y fábrica `createAssembleResponseNode`.
- `src/agent/playlist.graph.ts` — Actualiza `PostValidationRoute`, `PlaylistGraphOptions`, `routeAfterValidateAndFit` y `compilePlaylistGraph` para conectar `assemble_response` como 5.º nodo conectado a `END`.
- `src/agent/index.ts` — Re-exporta `./nodes/assemble-response.node`.

### 1. Contratos de `src/agent/nodes/assemble-response.node.ts`

```ts
import { HttpStatus } from '@nestjs/common';
import {
  CATALOG_PROVIDERS,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
} from '@/catalog';
import { DomainException } from '@/common/errors';
import type { ParsedConstraints } from '../schemas';
import type {
  AssembledPlaylist,
  PlaylistGraphStateType,
  PlaylistResponseMetrics,
} from '../state';

export const ASSEMBLE_RESPONSE_NODE_NAME = 'assemble_response';
export const MAX_COVER_COLLAGE_URLS = 4;

export interface AssembleResponseNodeOptions {
  now?: () => number;
}

export interface InsufficientTracksDetails {
  reason: string;
  resolvedCount: number;
  rejectedCount: number;
  unresolvedCount: number;
  retryCount: number;
}

export interface AssembleResponseResult {
  finalPlaylist: AssembledPlaylist;
}

export type AssembleResponseNodeFn = (
  state: PlaylistGraphStateType,
) => AssembleResponseResult;

export function extractCoverCollageUrls(
  tracks: readonly ResolvedCatalogTrack[],
  maxCount?: number,
): string[];

export function resolveFinalAttribution(
  attribution: CatalogAttribution,
  tracks: readonly ResolvedCatalogTrack[],
): CatalogAttribution;

export function computeLatencyMs(startedAtMs: number, nowMs: number): number;

export function assembleResponse(
  state: PlaylistGraphStateType,
  options?: AssembleResponseNodeOptions,
): AssembleResponseResult;

export function createAssembleResponseNode(
  options?: AssembleResponseNodeOptions,
): AssembleResponseNodeFn;
```

Reglas de comportamiento de `assemble-response.node.ts`:
1. **`extractCoverCollageUrls(tracks, maxCount = MAX_COVER_COLLAGE_URLS)`:**
   - Sanitiza `limit`: si `!Number.isFinite(maxCount) || maxCount <= 0` retorna `[]`; en otro caso `Math.trunc(maxCount)`.
   - Recorre `tracks` en orden; descarta `coverUrl` `null`/vacío/solo espacios; recorta con `trim()`; deduplica conservando primera aparición; corta al alcanzar `limit`.
2. **`resolveFinalAttribution(attribution, tracks)`:**
   - Determina `usedItunes = attribution.providers.includes('itunes') || attribution.itunes !== undefined || tracks.some((track) => track.previewSource === 'itunes')`.
   - Construye `providers` en el orden de `CATALOG_PROVIDERS`: `['deezer', 'itunes']` si `usedItunes`, o `['deezer']` si no.
   - Retorna `{ providers, deezer: DEEZER_ATTRIBUTION, ...(usedItunes ? { itunes: attribution.itunes ?? ITUNES_ATTRIBUTION } : {}) }`.
3. **`computeLatencyMs(startedAtMs, nowMs)`:**
   - Si `!Number.isFinite(startedAtMs) || startedAtMs <= 0 || !Number.isFinite(nowMs)` retorna `0`.
   - Retorna `Math.max(0, Math.round(nowMs - startedAtMs))`.
4. **`assembleResponse(state, options?)`:**
   - Si `state.validatedTracks.length === 0`:
     - Construye `details: InsufficientTracksDetails = { reason: state.gapReport?.reason ?? 'no_resolved_tracks', resolvedCount: state.resolvedTracks.length, rejectedCount: state.rejectedTracks.length, unresolvedCount: state.unresolvedProposals.length, retryCount: state.retryCount }`.
     - Lanza `new DomainException('INSUFFICIENT_TRACKS', 'Could not assemble a playlist with any valid tracks', HttpStatus.UNPROCESSABLE_ENTITY, details)`.
   - Copia superficialmente las pistas (`tracks = state.validatedTracks.map((track) => ({ ...track }))`) preservando íntegramente `previewUrl: null`, `previewSource: 'none'`, `coverUrl: null`, `reason`, etc.
   - Calcula `totalDurationSec` sumando `durationSec` sanitizado (entero no negativo finito; ignora valores `<= 0` o no finitos).
   - Calcula `trackCount = tracks.length`.
   - Construye `constraintsApplied` copiando `state.constraints` (incluyendo copias de `moodTags`, `seedArtists`, `excludedArtists` cuando existan) o usando `{ allowExplicit: true, popularityBalance: 'balanced', moodTags: [] }` si `state.constraints === null`.
   - Construye `metrics: PlaylistResponseMetrics`:
     - `llmCalls`: entero no negativo (`state.metrics.llmCalls`)
     - `retryCount`: entero no negativo (`state.retryCount`)
     - `resolvedCount`: `Math.max(state.resolvedTracks.length, tracks.length)`
     - `fallbackUsedCount`: entero no negativo (`state.metrics.fallbackUsedCount`)
     - `latencyMs`: `computeLatencyMs(state.metrics.startedAtMs, (options?.now ?? Date.now)())`
   - Retorna `{ finalPlaylist: { title: state.title.trim(), moodSummary: state.moodSummary.trim(), coverCollageUrls, totalDurationSec, trackCount, constraintsApplied, attribution, metrics, tracks } }`.

### 2. Contratos de `src/agent/playlist.graph.ts` y `src/agent/index.ts`

```ts
// Cambios en src/agent/playlist.graph.ts
export type PostValidationRoute =
  | typeof FILL_GAPS_NODE_NAME
  | typeof ASSEMBLE_RESPONSE_NODE_NAME;

export interface PlaylistGraphOptions {
  planAndPropose?: PlanAndProposeNodeOptions;
  resolveCatalog?: ResolveCatalogNodeOptions;
  validateAndFit?: ValidateAndFitNodeOptions;
  fillGaps?: FillGapsNodeOptions;
  assembleResponse?: AssembleResponseNodeOptions;
  now?: () => number;
}

export function routeAfterValidateAndFit(
  state: Pick<PlaylistGraphStateType, 'gapReport' | 'retryCount'>,
): PostValidationRoute;
```

Cableado en `compilePlaylistGraph`:
- Calcula `assembleResponseOptions = options?.now ? { now: options.now, ...options.assembleResponse } : options?.assembleResponse`.
- `.addNode(ASSEMBLE_RESPONSE_NODE_NAME, createAssembleResponseNode(assembleResponseOptions))`
- `.addConditionalEdges(VALIDATE_AND_FIT_NODE_NAME, routeAfterValidateAndFit, [FILL_GAPS_NODE_NAME, ASSEMBLE_RESPONSE_NODE_NAME])`
- `.addEdge(ASSEMBLE_RESPONSE_NODE_NAME, END)`

`routeAfterValidateAndFit(state)`:
- Retorna `FILL_GAPS_NODE_NAME` si `state.gapReport !== null && !state.gapReport.satisfied && state.retryCount < MAX_LLM_RETRIES`.
- Retorna `ASSEMBLE_RESPONSE_NODE_NAME` en cualquier otro caso.

`src/agent/index.ts` añade:
```ts
export * from './nodes/assemble-response.node';
```

### Códigos de error

No se agregan nuevos códigos a `ERROR_CODES` (`INSUFFICIENT_TRACKS` ya existe en `src/common/errors.ts`).

| Origen | Condición | `DomainException.code` | HTTP Status | `details` |
| --- | --- | :-: | :-: | --- |
| `assemble_response` | `validatedTracks.length === 0` | `INSUFFICIENT_TRACKS` | `422` | `{ reason, resolvedCount, rejectedCount, unresolvedCount, retryCount }` |

## Pruebas

Todas las pruebas son 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado en `afterEach(() => vi.restoreAllMocks())`, sin llamadas reales a Gemini, Deezer ni iTunes, y con verificación de tipos vía `expectTypeOf`.

### 1. Unitarios del nodo (`src/agent/nodes/assemble-response.node.spec.ts` — CA-1, CA-2, CA-4)

- **Contratos y helpers puros (CA-1, CA-2):**
  - Verifica con `expectTypeOf` las firmas de `AssembleResponseNodeOptions`, `InsufficientTracksDetails`, `AssembleResponseResult`, `AssembleResponseNodeFn`, `extractCoverCollageUrls`, `resolveFinalAttribution`, `computeLatencyMs`, `assembleResponse` y `createAssembleResponseNode`.
  - `extractCoverCollageUrls`: deduplica portadas repetidas del mismo álbum, ignora `null` y cadenas en blanco, preserva orden de primera aparición, recorta a 4 cuando hay > 4 portadas únicas, retorna `< 4` o `[]` cuando hay pocas/ninguna, y respeta `maxCount` personalizado o `<= 0`.
  - `resolveFinalAttribution`: caso solo Deezer (`providers: ['deezer']`, sin clave `itunes`), caso Deezer + iTunes vía `state.attribution` (simulando fallback solo de `coverUrl` con `previewSource: 'deezer'`), caso Deezer + iTunes vía `previewSource: 'itunes'` en `tracks` aunque `state.attribution.providers` esté vacío, preservando `ITUNES_ATTRIBUTION.notice === 'provided courtesy of iTunes'`.
  - `computeLatencyMs`: diferencia positiva exacta, `startedAtMs === 0` → `0`, `nowMs < startedAtMs` → `0`, valores no finitos → `0`.
- **Ensamblado normal, preservación de pistas sin preview e inmutabilidad (CA-1, CA-2):**
  - Estado completo con 5 pistas (2 del mismo álbum, 1 con `previewUrl: null` y `previewSource: 'none'`, 1 con `previewSource: 'itunes'`, 1 con `coverUrl: null`): verifica `title`, `moodSummary`, `coverCollageUrls` (3 o 4 únicas), `totalDurationSec` exacto, `trackCount: 5`, `constraintsApplied` copiado, `attribution` con Deezer + iTunes, `metrics` (`llmCalls`, `retryCount`, `resolvedCount` desde `state.resolvedTracks.length`, `fallbackUsedCount`, `latencyMs` exacto con reloj `now`), y preservación de la pista con `previewUrl: null` y `previewSource: 'none'`.
  - Playlist parcial válida (`validatedTracks.length === 2`, `gapReport: { satisfied: false, missingTracks: 1, missingDurationSec: 0, reason: 'insufficient_tracks' }`): ensambla normalmente sin lanzar error.
  - Verifica inmutabilidad: mutar `result.finalPlaylist.tracks` o `result.finalPlaylist.constraintsApplied.moodTags` no altera el estado de entrada.
  - Estado con `constraints: null`: aplica fallback seguro sin lanzar.
- **Error `INSUFFICIENT_TRACKS` (CA-4):**
  - `validatedTracks: []` con `gapReport.reason = 'all_tracks_explicit'` → lanza `DomainException` con `code === 'INSUFFICIENT_TRACKS'`, `getStatus() === HttpStatus.UNPROCESSABLE_ENTITY` (`422`), y `details` con `{ reason: 'all_tracks_explicit', resolvedCount, rejectedCount, unresolvedCount, retryCount }`.
  - `validatedTracks: []` con `gapReport: null` → `details.reason === 'no_resolved_tracks'`.

### 2. Unitarios del grafo completo de 5 nodos (`src/agent/playlist.graph.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Actualización de contrato de enrutamiento (CA-3):**
  - `PostValidationRoute` igual a `typeof FILL_GAPS_NODE_NAME | typeof ASSEMBLE_RESPONSE_NODE_NAME`.
  - `routeAfterValidateAndFit` retorna `ASSEMBLE_RESPONSE_NODE_NAME` cuando `satisfied: true`, `gapReport: null` o `retryCount >= 1`, y `FILL_GAPS_NODE_NAME` cuando `!satisfied && retryCount === 0`.
- **Camino feliz 0-retry (CA-1, CA-2, CA-3):**
  - Ejecuta los 4 nodos del camino feliz (`plan_and_propose` → `resolve_catalog` → `validate_and_fit` → `assemble_response`) con `now` que avanza (p. ej. `startedAtMs` → `startedAtMs + 245`) y verifica `state.finalPlaylist` poblado: `coverCollageUrls`, `totalDurationSec`, `trackCount`, `constraintsApplied`, `attribution`, `metrics` (`llmCalls: 1`, `retryCount: 0`, `resolvedCount`, `fallbackUsedCount`, `latencyMs: 245`), y preservación de pistas con `previewUrl: null`.
- **Camino de recuperación en 1 reintento y playlist parcial tras reintento (CA-1, CA-2, CA-3):**
  - Verifica `state.finalPlaylist` con `metrics.llmCalls: 2`, `metrics.retryCount: 1`, `attribution` acumulada de ambos pases (incluyendo `itunes` si se usó en pase 1 o 2), `resolvedCount` acumulado y `tracks` finales.
  - Cuando tras el reintento persiste déficit pero quedan `>= 1` pistas válidas, `assemble_response` produce `finalPlaylist` sin lanzar `INSUFFICIENT_TRACKS`.
- **Camino vacío tras agotar reintento (CA-4):**
  - Caso 100% `not_found` (o todas filtradas por `allowExplicit: false`): el grafo ejecuta pase 1 + 1 reintento (`llmCalls === 2`), entra a `assemble_response` con `validatedTracks: []` y rechaza con `DomainException('INSUFFICIENT_TRACKS', ..., 422)` incluyendo `details.retryCount === 1`.
- **Reenvío de `options.assembleResponse` y `options.now` (CA-2, CA-3):**
  - `options.assembleResponse.now` prevalece sobre `options.now` en el cálculo de `latencyMs`.

### 3. Integración DI y barrel (`src/agent/agent.module.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Barrel `src/agent/index.ts`:** verifica re-exportaciones en runtime y `expectTypeOf` de `ASSEMBLE_RESPONSE_NODE_NAME`, `MAX_COVER_COLLAGE_URLS`, `extractCoverCollageUrls`, `resolveFinalAttribution`, `computeLatencyMs`, `assembleResponse`, `createAssembleResponseNode` y tipos asociados.
- **Ejecución completa de 5 nodos vía DI y pila real offline:**
  - Con `overrideProvider` (`LLM_PROVIDER_TOKEN`, `CatalogService`, `PLAYLIST_GRAPH_OPTIONS_TOKEN`) y con pila real offline (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`): verifica que `PlaylistGraphRunner.run` entrega `state.finalPlaylist` completo en 0-retry y en 1-retry, y propaga `DomainException('INSUFFICIENT_TRACKS', ..., 422)` cuando no se logra ensamblar ninguna pista válida.

### 4. E2E (`test/*.e2e-spec.ts`)

- Se ejecuta `pnpm test:e2e` para confirmar cero regresiones en `AppModule` y endpoints existentes.
