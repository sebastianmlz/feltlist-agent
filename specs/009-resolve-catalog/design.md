# Design — 009-resolve-catalog

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006-agent-state-schemas/`, `specs/008-plan-and-propose/`), `#12`, `#65`, `#69`, `#71` y Engram, y debe respetarse en la implementación (el implementador no tiene acceso a Engram):

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`):** Node.js 22+, NestJS v11 CommonJS (`module: "commonjs"`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`. Nunca leer `process.env` fuera de `src/config/`. No se añaden dependencias nuevas en esta feature.
- **Convención de nodos LangGraph de Fase 2 (`specs/008-plan-and-propose/design.md`):**
  - Cada nodo se implementa como **factory funcional pura** sin wrapper `@Injectable()` (`createPlanAndProposeNode(llmProvider, options?)` en `src/agent/nodes/plan-and-propose.node.ts`), exportando una constante de nombre (`*_NODE_NAME`), tipos de opciones/función y la factory.
  - Firma compatible con `StateGraph(PlaylistGraphState).addNode(name, fn)`: `(state: PlaylistGraphStateType, config?: LangGraphRunnableConfig) => Promise<PlaylistGraphUpdateType>`.
  - `#69` (`src/agent/playlist.graph.ts`) inyectará `CatalogService` desde `CatalogModule` en el runner NestJS y cableará el nodo llamando `createResolveCatalogNode(catalogService)`.
- **Estado y reducers ya cerrados (`src/agent/state.ts`, `specs/006-agent-state-schemas/`):**
  - `pendingProposals`: sobrescribe (`(_left, right) => [...right]`). Lo escribe `plan_and_propose` (pase 1) y `fill_gaps` (pase 2).
  - `resolvedTracks`: reducer `mergeResolvedTracks(left, right)` que ejecuta `deduplicateTracks([...left, ...right], { preferClean: true })` de `@/catalog`. Garantiza ausencia de duplicados por ISRC normalizado y por `buildTrackFallbackKey(artist, title)` (preservando variantes condicionales como `En Vivo`), prefiriendo la versión limpia (`explicit === false`) y desempatando por calidad (`previewUrl` > `coverUrl` > `isrc` > `album` > `popularityRank` > orden original).
  - `unresolvedProposals`: reducer `mergeUnresolvedProposals(left, right)` que acumula y deduplica por `buildTrackFallbackKey` (con clave `invalid::artist::title::reason` si falta la clave normalizada), conservando la primera aparición y su motivo.
  - `attribution`: reducer `mergeCatalogAttribution(left, right)` que combina `providers` en el orden de `CATALOG_PROVIDERS` (`['deezer', 'itunes']`), mantiene `deezer: DEEZER_ATTRIBUTION` y conserva `itunes` (`ITUNES_ATTRIBUTION`, `notice: 'provided courtesy of iTunes'`) si algún pase lo usó.
  - `metrics`: reducer `mergePlaylistMetrics(left, right)` con `Annotation<PlaylistGraphMetrics, PlaylistGraphMetricsUpdate>`, acumulando `fallbackUsedDelta` en `fallbackUsedCount` sin tocar `llmCalls` ni `startedAtMs`.
  - `mergeProposedTracks(left, right)`: deduplica propuestas usando `buildTrackFallbackKey(artist, title) ?? \`${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}\``, conservando la primera aparición y su orden.
- **Servicio de catálogo y preferencia limpia (`src/catalog/catalog.service.ts`, `specs/004-catalog-service/`, `specs/005-clean-version-preference/`):**
  - `CatalogService.resolveBatch(proposals: readonly CatalogTrackProposal[], options?: CatalogResolveOptions): Promise<CatalogResolutionResult>`.
  - `ProposedTrack` (`{ artist: string; title: string; reason: string }`) es directamente asignable a `CatalogTrackProposal` (`{ artist: string; title: string; reason?: string }`).
  - `CatalogService` ya:
    - valida propuestas inválidas (`invalid_proposal`), busca en Deezer (`not_found`, `no_match`, `deezer_error`), ejecuta `filterRequestedVersion` + `selectBestTrackMatch` y adjunta `proposal.reason` al `ResolvedCatalogTrack` resultante;
    - aplica `allowExplicit === false` (`#65`): prefiere versión limpia en Deezer (`preferClean: true`), deduplica con `preferClean: true`, omite fallback de iTunes para pistas explícitas y descarta resultados explícitos de iTunes; si solo existe versión explícita en Deezer, la devuelve en `tracks` con `explicit: true` para que `#13` la filtre;
    - tolera fallos parciales registrando `unresolved`, y lanza `new DomainException('CATALOG_UNAVAILABLE', 'Music catalog provider (Deezer) is currently unavailable', HttpStatus.SERVICE_UNAVAILABLE, { attemptedCount, failedCount })` únicamente cuando el 100% de las búsquedas válidas a Deezer fallan con `DeezerClientError`.
  - `CatalogResolveOptions` todavía **no** acepta `signal` (`#71` incorporará presupuesto de timeout y `AbortSignal` end-to-end).
- **Normalización de claves (`src/catalog/track-normalizer.ts`):**
  - `buildTrackFallbackKey(artist, title)` normaliza artista/título (quitando tildes latinas, prefijo `The`, créditos `feat.`, etiquetas `(Remastered)`/`(Clean)`/`(Explicit)`) y añade sufijos de variantes condicionales (`live`, `acoustic`, `remix`, etc.). Retorna `null` si artista o título queda vacío (p. ej. cadenas en blanco o nombres de solo símbolos como `÷` o `!!!`).
- **Errores unificados (`src/common/errors.ts`):**
  - `ERROR_CODES` ya contiene `'CATALOG_UNAVAILABLE'`. No se modifican `ERROR_CODES` ni `HttpExceptionFilter`.
- **Convenciones de lint en tests (`specs/008-plan-and-propose/metricas.md`):**
  - Evitar non-null assertions (`!`) en tests y usar estrechamiento con variables locales.
  - Evitar `@typescript-eslint/no-unsafe-enum-comparison` al comparar `error.getStatus()` con `HttpStatus` (usar `expect(error.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE)` o `Number(HttpStatus.SERVICE_UNAVAILABLE)` en expresiones booleanas).
  - Restaurar siempre spies/mocks en `afterEach(() => vi.restoreAllMocks())`.

## Decisiones de diseño

- **Factory funcional pura `createResolveCatalogNode(catalogResolver, options?)` sobre interfaz estrecha `CatalogResolver`:**
  - Sigue el patrón establecido en `008-plan-and-propose` para nodos LangGraph de Fase 2.
  - `CatalogResolver` expone únicamente el método `resolveBatch` con la misma firma que `CatalogService`, desacoplando los tests unitarios del contenedor NestJS mientras acepta una instancia real de `CatalogService` sin adaptadores en `#69` e integración.
- **Pre-filtrado de propuestas ya procesadas (`selectProposalsToResolve`) con excepción explícita para pistas limpias (decisión aprobada en grilling — Opción 2A):**
  - Antes de invocar `catalogResolver.resolveBatch`, el nodo ejecuta `selectProposalsToResolve(state)`:
    1. Deduplica `state.pendingProposals` con `mergeProposedTracks([], state.pendingProposals)` para eliminar duplicados dentro del propio lote (preservando orden y variantes condicionales).
    2. Construye el conjunto de claves ya resueltas a partir de `state.resolvedTracks`, omitiendo de ese conjunto los tracks con `explicit === true` cuando `state.constraints?.allowExplicit === false` (para no bloquear un reintento que busque una versión limpia de la misma canción).
    3. Construye el conjunto de claves fallidas definitivamente a partir de `state.unresolvedProposals` cuyo `reason` pertenezca a `PERMANENT_UNRESOLVED_REASONS` (`'invalid_proposal'`, `'not_found'`, `'no_match'`), dejando fuera `'deezer_error'` para que fallos transitorios sí puedan reintentarse.
    4. Descarta del lote deduplicado cualquier propuesta cuya clave esté en alguno de ambos conjuntos.
  - La clave de comparación reutiliza exactamente el mismo criterio que `mergeProposedTracks`: `buildTrackFallbackKey(artist, title) ?? \`${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}\``.
  - *Por qué:* Evita desperdiciar peticiones HTTP a Deezer e iTunes cuando `fill_gaps` repite canciones ya resueltas o inexistentes en catálogo, sin impedir el reintento de fallos transitorios (`deezer_error`) ni la búsqueda de versiones limpias, y manteniendo intacta la deduplicación por ISRC entre títulos distintos a través del reducer `mergeResolvedTracks` de `PlaylistGraphState`.
- **Short-circuit con `0` llamadas y limpieza sistemática de `pendingProposals` (decisión aprobada en grilling — Opción 3A):**
  - Si `selectProposalsToResolve(state)` devuelve `[]` (porque `state.pendingProposals` vino vacío o todas sus entradas ya estaban resueltas/fallidas definitivamente), el nodo devuelve `{ pendingProposals: [] }` sin invocar `catalogResolver.resolveBatch` ni emitir updates innecesarios sobre `resolvedTracks`, `unresolvedProposals`, `attribution` o `metrics`.
  - Si `state.constraints` es `null`, omite `allowExplicit` en las opciones pasadas a `resolveBatch`.
  - Al finalizar cualquier pase (normal, short-circuit o degradado en reintento), limpia `pendingProposals: []` para dejar explícito en el estado que el lote pendiente fue consumido.
- **Degradación resiliente de `CATALOG_UNAVAILABLE` solo en reintentos con tracks previos (decisión aprobada en grilling — Opción 1A):**
  - Si `catalogResolver.resolveBatch` lanza `DomainException` con `code === 'CATALOG_UNAVAILABLE'`:
    - Cuando `state.resolvedTracks.length > 0` (pase de reintento tras haber resuelto pistas en pase 1): registra `Logger.warn`, devuelve `{ pendingProposals: [], unresolvedProposals }` mapeando cada propuesta enviada en `proposalsToResolve` a `{ proposal, reason: 'deezer_error' }` (o `'invalid_proposal'` si `artist.trim()` o `title.trim()` están vacíos), y omite `resolvedTracks`, `attribution` y `metrics` para conservar intacto lo resuelto en pase 1.
    - Cuando `state.resolvedTracks.length === 0` (pase 1 sin pistas previas): relanza la misma instancia de `DomainException('CATALOG_UNAVAILABLE', ..., 503)` sin alterarla.
  - Cualquier otro error (otro código de `DomainException` o cualquier `Error` inesperado) se relanza intacto en cualquier pase.
  - *Por qué:* Protege la experiencia del usuario cuando una falla transitoria de Deezer afecta únicamente al lote pequeño de `fill_gaps` teniendo ya canciones válidas del pase 1, sin ocultar una caída real del catálogo en el pase inicial ni errores de programación.
- **Preservación de `reason` del LLM con respaldo no mutante y actualización delta para reducers de LangGraph:**
  - El nodo pasa `proposalsToResolve` (que ya portan `reason`) directamente a `catalogResolver.resolveBatch`.
  - Si un track devuelto ya trae `track.reason?.trim()`, se conserva tal cual (cubre el caso real de `CatalogService` incluso cuando Deezer corrige ortografía o añade créditos en el título). Solo si falta o está en blanco, se busca el `reason` correspondiente por clave normalizada en el lote enviado y se devuelve una copia `{ ...track, reason }`.
  - El nodo devuelve los tracks del lote actual (`resolvedTracks: tracks`) como delta para que `mergeResolvedTracks` en `PlaylistGraphState` realice la fusión entre pases sin duplicados de ISRC ni de `artist::title` y aplique `preferClean: true` + desempate de calidad.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/nodes/resolve-catalog.node.ts` — Constantes (`RESOLVE_CATALOG_NODE_NAME`, `PERMANENT_UNRESOLVED_REASONS`), tipos (`CatalogResolver`, `ResolveCatalogNodeOptions`, `ResolveCatalogNodeFn`), helper puro `selectProposalsToResolve` y factory `createResolveCatalogNode`.
- `src/agent/index.ts` — Barrel actualizado re-exportando `./nodes/resolve-catalog.node`.

### Contratos del nodo (`src/agent/nodes/resolve-catalog.node.ts`)

```ts
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import type {
  CatalogResolutionResult,
  CatalogResolveOptions,
  CatalogTrackProposal,
  UnresolvedCatalogReason,
} from '@/catalog';
import type { ProposedTrack } from '../schemas';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';

export const RESOLVE_CATALOG_NODE_NAME = 'resolve_catalog';

export const PERMANENT_UNRESOLVED_REASONS = [
  'invalid_proposal',
  'not_found',
  'no_match',
] as const satisfies readonly UnresolvedCatalogReason[];

export interface CatalogResolver {
  resolveBatch(
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ): Promise<CatalogResolutionResult>;
}

export interface ResolveCatalogNodeOptions {
  /** Opciones base opcionales reenviadas a CatalogService.resolveBatch; `allowExplicit` siempre se deriva de `state.constraints`. */
  resolveOptions?: Omit<CatalogResolveOptions, 'allowExplicit'>;
}

export type ResolveCatalogNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

export function selectProposalsToResolve(
  state: Pick<
    PlaylistGraphStateType,
    'pendingProposals' | 'resolvedTracks' | 'unresolvedProposals' | 'constraints'
  >,
): ProposedTrack[];

export function createResolveCatalogNode(
  catalogResolver: CatalogResolver,
  options?: ResolveCatalogNodeOptions,
): ResolveCatalogNodeFn;
```

Contrato de comportamiento de `selectProposalsToResolve(state)`:
1. Deduplica `state.pendingProposals` dentro del lote mediante `mergeProposedTracks([], state.pendingProposals)` (sin mutar `state.pendingProposals`).
2. Construye `resolvedKeys`: para cada `track` de `state.resolvedTracks`, si `state.constraints?.allowExplicit === false && track.explicit === true`, lo omite; de lo contrario agrega `proposalKey(track.artist, track.title)`.
3. Construye `permanentlyUnresolvedKeys`: para cada entrada `{ proposal, reason }` de `state.unresolvedProposals`, si `reason` pertenece a `PERMANENT_UNRESOLVED_REASONS`, agrega `proposalKey(proposal.artist, proposal.title)`.
4. Retorna los elementos del lote deduplicado cuya `proposalKey(artist, title)` no esté en `resolvedKeys` ni en `permanentlyUnresolvedKeys`, manteniendo su orden relativo original.
5. `proposalKey(artist, title)` se define como `buildTrackFallbackKey(artist, title) ?? \`${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}\``.

Contrato de comportamiento de `createResolveCatalogNode(catalogResolver, options?)`:
1. Instancia `const logger = new Logger(RESOLVE_CATALOG_NODE_NAME)` para trazabilidad de degradaciones.
2. En cada invocación `(state, _config)`:
   1. Calcula `const proposalsToResolve = selectProposalsToResolve(state)`.
   2. Si `proposalsToResolve.length === 0`, retorna `{ pendingProposals: [] }` con `0` llamadas a `catalogResolver.resolveBatch`.
   3. Construye las opciones de catálogo sin mutar `options?.resolveOptions`:
      ```ts
      const batchOptions: CatalogResolveOptions = {
        ...options?.resolveOptions,
        ...(state.constraints !== null && {
          allowExplicit: state.constraints.allowExplicit,
        }),
      };
      ```
   4. Ejecuta `await catalogResolver.resolveBatch(proposalsToResolve, batchOptions)`:
      - Si lanza `error`:
        - Si `state.resolvedTracks.length > 0 && error instanceof DomainException && error.code === 'CATALOG_UNAVAILABLE'`:
          - Registra `logger.warn(...)` indicando el tamaño del lote fallido y la cantidad de tracks previos conservados.
          - Retorna:
            ```ts
            {
              pendingProposals: [],
              unresolvedProposals: proposalsToResolve.map((proposal) => ({
                proposal,
                reason:
                  proposal.artist.trim() && proposal.title.trim()
                    ? ('deezer_error' as const)
                    : ('invalid_proposal' as const),
              })),
            }
            ```
        - En cualquier otro caso (pase 1 o error distinto a `CATALOG_UNAVAILABLE`), relanza `error` intacto.
   5. Asegura `reason` en cada track de `result.tracks` sin mutar `result.tracks` ni sus elementos: si `track.reason?.trim()` ya es no vacío, conserva el track tal cual; si falta o es solo espacios, busca por `proposalKey(track.artist, track.title)` en `proposalsToResolve` y devuelve `{ ...track, reason }` (si encontró una razón no vacía).
   6. Retorna:
      ```ts
      {
        pendingProposals: [],
        resolvedTracks: tracks,
        unresolvedProposals: result.unresolved,
        attribution: result.attribution,
        metrics: {
          fallbackUsedDelta: result.stats.fallbackUsedCount,
        },
      }
      ```

### Códigos de error

| Condición | Comportamiento del nodo | `DomainException.code` | HTTP Status |
| --- | --- | --- | :-: |
| Caída total de Deezer en pase 1 (`state.resolvedTracks.length === 0`) | Propagado intacto | `CATALOG_UNAVAILABLE` | `503` |
| Caída total de Deezer en reintento (`state.resolvedTracks.length > 0`) | Degradado (`Logger.warn`, lote en `unresolvedProposals`, `pendingProposals: []`) | — (no lanza) | — |
| Fallos parciales (`not_found`, `no_match`, `deezer_error`, `invalid_proposal`) | Registrados en `unresolvedProposals`, continúa limpiamente | — (no lanza) | — |
| Otros errores de `CatalogResolver` (`DomainException` distinto o `Error` inesperado) | Propagado intacto en cualquier pase | según origen | según origen |

No se modifican `ERROR_CODES` ni `HttpExceptionFilter`.

## Pruebas

Todas las pruebas son 100% offline usando fixtures musicales realistas (`Daft Punk - Instant Crush`, `Tame Impala - Let It Happen`, `Soda Stereo - De Música Ligera` y `(En Vivo)`, `Kendrick Lamar - HUMBLE.` explícita y limpia, `Dr. Dre - Still D.R.E.` explícita y limpia, previews `.mp3` de Deezer y `.m4a` de iTunes), cubriendo explícitamente **pares positivos y negativos/opuestos**. Cuando una suite espíe `Logger.prototype.warn` o `globalThis.fetch`, debe restaurar spies en `afterEach(() => vi.restoreAllMocks())`. Para verificar tipos y asignabilidad (`CatalogService` → `CatalogResolver`) se usa `expectTypeOf` de Vitest.

### 1. Pruebas unitarias del helper y del nodo (`src/agent/nodes/resolve-catalog.node.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Exportaciones y contratos de tipos (CA-4):**
  - Verifica `RESOLVE_CATALOG_NODE_NAME === 'resolve_catalog'` y `PERMANENT_UNRESOLVED_REASONS`.
  - Verifica con `expectTypeOf` que `CatalogService` es asignable a `CatalogResolver` (`expectTypeOf<CatalogService>().toExtend<CatalogResolver>()`) y que `createResolveCatalogNode` retorna `ResolveCatalogNodeFn`.
- **Helper `selectProposalsToResolve` (CA-2):**
  - Deduplica propuestas repetidas dentro del mismo lote (distinto casing/tildes/espacios) conservando primera aparición y preservando variantes condicionales distintas (`De Música Ligera` vs `De Música Ligera (En Vivo)`).
  - Omite propuestas que coinciden por clave normalizada con `state.resolvedTracks` (incluyendo cuando el track resuelto trae créditos `feat.` o etiqueta `Remasterizado`).
  - **Excepción `allowExplicit === false`:** si el track previo en `state.resolvedTracks` tiene `explicit: true` y `state.constraints.allowExplicit === false`, **no** omite la propuesta en reintento; **caso opuesto:** con `allowExplicit: true` o `constraints: null`, sí la omite.
  - Omite propuestas presentes en `state.unresolvedProposals` con `not_found`, `no_match` o `invalid_proposal`.
  - **Caso opuesto:** **no** omite una propuesta previamente fallida con `deezer_error` (fallo transitorio reintentable).
  - Maneja pistas con títulos de solo símbolos (`Ed Sheeran - ÷`) sin falsas colisiones y no muta los arreglos de entrada.
- **Pase inicial — CA-1 y CA-3:**
  - Pasa `pendingProposals` con `reason` y `{ allowExplicit: false }` cuando `constraints.allowExplicit === false`, `{ allowExplicit: true }` cuando es `true`, y `{}` (sin llave `allowExplicit`) cuando `constraints` es `null`.
  - Reenvía `options.resolveOptions` (p. ej. `concurrency: 3`, `deezerOptions: { limit: 5 }`) fusionado con `allowExplicit` sin mutar `options.resolveOptions`.
  - Conserva `reason` del LLM cuando `CatalogResolver` lo devuelve en cada track, y adjunta el `reason` por clave normalizada si el fake devolvió un track con `reason` ausente o en blanco (sin mutar el objeto del fake).
  - Devuelve `pendingProposals: []`, `resolvedTracks`, `unresolvedProposals`, `attribution` (con o sin `itunes`) y `metrics: { fallbackUsedDelta }`.
- **Fallos parciales — CA-2 y CA-3:**
  - Lote mixto con tracks resueltos (uno con Deezer, otro con fallback iTunes, otro con `previewSource: 'none'`) + `unresolved` (`not_found`, `no_match`, `deezer_error`) → continúa limpiamente sin lanzar error, reportando todos los `unresolvedProposals`, `attribution` con iTunes y `metrics: { fallbackUsedDelta: 1 }`.
  - Lote donde 100% de las propuestas terminan `not_found` (`tracks: []`) → no lanza error, registra todos en `unresolvedProposals`, limpia `pendingProposals: []` y reporta `fallbackUsedDelta: 0`.
- **Short-circuit vacío — CA-2:**
  - `state.pendingProposals: []` → `0` llamadas a `resolveBatch`, retorna `{ pendingProposals: [] }` sin `resolvedTracks`, `unresolvedProposals`, `attribution` ni `metrics`.
  - `state.pendingProposals` donde todas las propuestas ya estaban en `state.resolvedTracks` o en `state.unresolvedProposals` definitivos → `0` llamadas a `resolveBatch`, retorna `{ pendingProposals: [] }`.
- **Pase de reintento y manejo de errores — CA-3:**
  - En reintento (`state.resolvedTracks` ya poblado), solo envía a `resolveBatch` las propuestas nuevas/reintentables y devuelve el delta limpio; aplicar `mergeResolvedTracks(state.resolvedTracks, update.resolvedTracks)` produce la lista fusionada sin duplicados de ISRC.
  - `CATALOG_UNAVAILABLE` (`503`) en pase 2 (`state.resolvedTracks.length > 0`) → NO lanza error, registra `Logger.warn`, devuelve `{ pendingProposals: [], unresolvedProposals: [...] }` con `reason: 'deezer_error'` para cada propuesta válida enviada (y `'invalid_proposal'` si artista/título vienen vacíos), sin incluir `resolvedTracks`, `attribution` ni `metrics`.
  - **Caso opuesto:** `CATALOG_UNAVAILABLE` (`503`) en pase 1 (`state.resolvedTracks.length === 0`) → propaga exactamente la misma instancia de `DomainException` (`503`, `CATALOG_UNAVAILABLE`).
  - **Caso opuesto:** error distinto (`new Error('unexpected')` o `DomainException('INTERNAL_ERROR', ..., 500)`) en pase 2 con `state.resolvedTracks.length > 0` → propaga exactamente la misma instancia sin ser degradado.

### 2. Integración offline con `StateGraph(PlaylistGraphState)`, `CatalogService` real y barrel (`src/agent/nodes/resolve-catalog.integration.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- Bloquea `globalThis.fetch` en `beforeEach` y restaura en `afterEach` para blindar ejecución 100% offline.
- Compila `CatalogModule` con `AppConfigModule` (`APP_ENV_TOKEN` de prueba) sustituyendo únicamente `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` con respuestas `Response` HTTP realistas, obtiene `CatalogService` real por DI y lo conecta a `createResolveCatalogNode(catalogService)` dentro de un `StateGraph(PlaylistGraphState)` real en memoria:
  1. **Flujo completo de 2 pases (pase inicial + `fill_gaps` → pase 2):**
     - **Pase 1 (`allowExplicit: false`):**
       - `Kendrick Lamar - HUMBLE.` (Deezer devuelve explícita + limpia sin preview; iTunes devuelve explícita + limpia `'cleaned'` → resuelve versión limpia con preview `.m4a` de iTunes, `previewSource: 'itunes'`, `reason` del LLM preservado, `attribution.itunes` presente).
       - `Daft Punk - Instant Crush` (resuelto directo de Deezer con `isrc: 'GBDUW1300024'` y `reason` preservado).
       - `Unknown Band - Phantom Song` (Deezer `[]` → `unresolvedProposals` con `not_found`).
       - `Tame Impala - Let It Happen` (Deezer HTTP 500 → fallo parcial `deezer_error`, el lote continúa limpiamente).
     - **Pase 2 (`fill_gaps`):** propone:
       - `Daft Punk - Instant Crush` (repetido del pase 1 → pre-filtrado, `0` consultas nuevas a Deezer);
       - `Unknown Band - Phantom Song` (ya `not_found` → pre-filtrado, `0` consultas nuevas a Deezer);
       - `Julian Casablancas - Instant Crush` (clave fallback distinta `julian casablancas::instant crush` que no se pre-filtra, matchea en Deezer con `Daft Punk & Julian Casablancas - Instant Crush` y devuelve el mismo ISRC `GBDUW1300024` del pase 1 → demuestra deduplicación por ISRC entre pases en `mergeResolvedTracks`);
       - `Tame Impala - Let It Happen` (falló por `deezer_error` en pase 1 → **sí** se reintenta y ahora resuelve en Deezer con su `reason`);
       - `Soda Stereo - De Música Ligera (En Vivo)` (variante condicional nueva, resuelve en Deezer con su `reason`).
     - Verifica estado final del grafo: `pendingProposals === []`, `resolvedTracks` fusionado sin duplicados de ISRC y cada pista con su `reason`, `unresolvedProposals` conserva `Phantom Song` (`not_found`), `attribution` conserva `['deezer', 'itunes']` y `notice: 'provided courtesy of iTunes'` (pese a que el pase 2 solo usó Deezer), y `metrics.fallbackUsedCount === 1`.
  2. **Degradación de `CATALOG_UNAVAILABLE` en pase 2 dentro de `StateGraph`:**
     - Pase 1 resuelve pistas válidas; en pase 2 `DEEZER_FETCH_TOKEN` falla en el 100% del lote de `fill_gaps` → `CatalogService` lanza `CATALOG_UNAVAILABLE`, `resolve_catalog` degrada con `Logger.warn`, añade las propuestas de pase 2 a `unresolvedProposals` (`deezer_error`), conserva `resolvedTracks` y `attribution` de pase 1 y el grafo termina exitosamente.
  3. **Caso opuesto (`CATALOG_UNAVAILABLE` en pase 1 dentro de `StateGraph`):**
     - `DEEZER_FETCH_TOKEN` falla para el 100% del lote inicial → `graph.invoke(...)` rechaza con `DomainException('CATALOG_UNAVAILABLE', ..., 503)`.
  4. **Barrel `src/agent/index.ts` (CA-4):**
     - Verifica re-exportación de `RESOLVE_CATALOG_NODE_NAME`, `PERMANENT_UNRESOLVED_REASONS`, `selectProposalsToResolve`, `createResolveCatalogNode` y tipos `CatalogResolver`, `ResolveCatalogNodeOptions`, `ResolveCatalogNodeFn` con `expectTypeOf`.

### Distribución de tests

- **Unitarios (`src/agent/nodes/resolve-catalog.node.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4.
- **Integración offline (`src/agent/nodes/resolve-catalog.integration.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4 (`StateGraph(PlaylistGraphState)` real + `CatalogService`/`DeezerClient`/`ItunesClient` reales con HTTP mockeado + barrel `src/agent/index.ts`).
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para confirmar ausencia de regresiones; no se añaden endpoints HTTP en esta feature (llegan en `#15`).
- **Mocks / Fakes:** `CatalogResolver` fake en pruebas unitarias y `DEEZER_FETCH_TOKEN`/`ITUNES_FETCH_TOKEN` fake con `Response` reales de Node 22 en integración. **Nunca** realizar llamadas reales a Gemini, Deezer ni iTunes.
