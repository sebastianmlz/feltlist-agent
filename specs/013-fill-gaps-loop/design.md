# Design — 013-fill-gaps-loop

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006`–`012`), `#14`, `#22`, `#68`, `#69` y Engram, para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`, `@langchain/google-genai ^2.3.12`. Sin dependencias nuevas ni lecturas directas de `process.env`.
- **Contratos ya existentes que se reutilizan sin modificar:**
  - `src/agent/schemas.ts`: ya exporta `MAX_LLM_RETRIES = 1`, `MIN_PROPOSED_TRACKS = 1`, `MAX_PROPOSED_TRACKS = 75`, `MAX_TRACK_REASON_LENGTH = 200`, `POPULARITY_BALANCES`, `fillGapsOutputSchema`, `FillGapsOutput`, `parseFillGapsOutput` (parser tolerante que descarta campos extra y trunca `reason` a 200 chars), `ParsedConstraints`, `ProposedTrack`, `AgentSchemaName`.
  - `src/agent/state.ts`: `PlaylistGraphState` ya cuenta con los 15 canales y reducers listos para el bucle de reintento:
    - `pendingProposals`: sobrescribe (`[...right]`) — cada nodo productor define el lote exacto a resolver.
    - `proposedTracks`: acumula y deduplica (`mergeProposedTracks`).
    - `resolvedTracks`: acumula y deduplica (`mergeResolvedTracks`, `preferClean: true`).
    - `unresolvedProposals`: acumula y deduplica (`mergeUnresolvedProposals`).
    - `attribution`: combina proveedores (`mergeCatalogAttribution`).
    - `validatedTracks`, `rejectedTracks`, `gapReport`: sobrescriben con el último pase de `validate_and_fit`.
    - `retryCount`: `mergeRetryCount` (`Math.max(left, right)`).
    - `metrics`: `mergePlaylistMetrics` suma `llmCallsDelta` y `fallbackUsedDelta`, y preserva `startedAtMs`.
  - `src/agent/prompts/plan-and-propose.prompt.ts`: exporta `CANDIDATE_BUFFER_RATIO = 0.4`, `ESTIMATED_AVG_TRACK_DURATION_SEC = 210`, `MAX_USER_PROMPT_LENGTH = 1000`.
  - `src/agent/nodes/resolve-catalog.node.ts`:
    - `selectProposalsToResolve(state)` filtra `pendingProposals` contra `resolvedTracks` y `PERMANENT_UNRESOLVED_REASONS`; si no queda ninguna propuesta, retorna `{ pendingProposals: [] }` con **0** llamadas a `catalogResolver.resolveBatch`.
    - En pase de reintento (`state.resolvedTracks.length > 0`), si `catalogResolver.resolveBatch` lanza `DomainException('CATALOG_UNAVAILABLE')`, degrada con warning y conserva `state.resolvedTracks`.
  - `src/agent/nodes/duration-popularity-fit.ts` y `src/agent/nodes/validate-and-fit.node.ts`:
    - `computeDurationBounds(targetDurationSec)` calcula `[minDurationSec, maxDurationSec]` con tolerancia `±5%`.
    - `gapReport` usa `GAP_REASONS`: `'all_tracks_explicit' | 'all_tracks_excluded_artist' | 'all_tracks_filtered' | 'no_resolved_tracks' | 'insufficient_tracks' | 'insufficient_duration' | 'duration_exceeds_target'`.
  - `src/agent/playlist.graph.ts`: `compilePlaylistGraph(deps, options?)` y `@Injectable() PlaylistGraphRunner` ya están registrados en `AgentModule` y `AppModule`. `CompiledPlaylistGraph` evita errores `TS4023` en `nest build`.
- **Frontera con `#22` (`assemble_response`):**
  - `#22` todavía no existe en `main`. La arista condicional de `#14` apunta al destino terminal `END` cuando `satisfied === true` o `retryCount >= MAX_LLM_RETRIES`. Cuando `#22` se implemente, solo reemplazará `END` por `ASSEMBLE_RESPONSE_NODE_NAME` en `routeAfterValidateAndFit` y en la lista de destinos de `addConditionalEdges`.
- **Impacto sobre pruebas existentes (`playlist.graph.spec.ts` y `agent.module.spec.ts`):**
  - Tres tests de `#69` provocaban `gapReport.satisfied === false` en el pase 1 esperando `retryCount: 0` y `llmCalls: 1` (porque aún no existía la arista condicional). Al cablear el reintento en T3, esos tests deben actualizarse para reflejar el nuevo contrato (por ejemplo: los casos de camino feliz satisfacen las restricciones en pase 1 con `retryCount: 0` / `llmCalls: 1`, y el caso 100% `not_found` verifica explícitamente el tope duro `retryCount: 1` / `llmCalls: 2`).
- **Convenciones de lint y pruebas del repo:**
  - Evitar non-null assertions (`!`) en tests y estrechar con variables locales.
  - Usar `import type` para tipos puros (`@typescript-eslint/consistent-type-imports`).
  - Bloquear `globalThis.fetch` en tests offline y restaurar spies en `afterEach(() => vi.restoreAllMocks())`.
  - Verificar exportaciones de tipos con `expectTypeOf` de Vitest.

## Decisiones de diseño

> Nota: Las decisiones 1 y 2 se resolvieron con las opciones recomendadas (`1A`, `2A`) al no recibirse respuesta del coordinador durante el grilling; quedan documentadas aquí para validación explícita en Gate 1.

- **1A — Degradación graciosa en `fill_gaps` si el LLM falla cuando ya existen pistas válidas del pase 1:**
  - Si `llmProvider.generateStructured` lanza `DomainException` con código `'LLM_QUOTA_EXCEEDED'` o `'LLM_UNAVAILABLE'` **y** `state.validatedTracks.length > 0` **y** `!config?.signal?.aborted`:
    - Registra un `Logger(FILL_GAPS_NODE_NAME).warn(...)`.
    - Retorna `{ pendingProposals: [], retryCount: state.retryCount + 1, metrics: { llmCallsDelta: 1 } }`.
    - El flujo continúa `resolve_catalog` (no-op, 0 llamadas HTTP) → `validate_and_fit` (conserva las pistas del pase 1) → `END` (por `retryCount === 1`).
  - Si `state.validatedTracks.length === 0`, o si el caller abortó (`config?.signal?.aborted === true`), o si el error no es un `DomainException` recuperable del LLM, el error se propaga intacto.
  - *Por qué:* Mantiene consistencia con `resolve_catalog` (que ya degrada en reintentos cuando hay pistas previas) y protege la experiencia de usuario y la cuota del tier gratuito (no desperdicia una playlist parcial válida por un 429/timeout en el segundo intento).
- **2A — Reintentar también ante `gapReport.reason === 'duration_exceeds_target'`:**
  - `routeAfterValidateAndFit` enruta a `fill_gaps` siempre que `state.gapReport !== null && !state.gapReport.satisfied && state.retryCount < MAX_LLM_RETRIES`, incluyendo `duration_exceeds_target`.
  - `buildFillGapsUserPrompt` detecta `duration_exceeds_target` e instruye explícitamente al LLM a proponer canciones **más cortas** que encajen en `targetDurationSec ±5%` (mostrando `maxDurationSec`), evitando las ya propuestas/rechazadas.
  - *Por qué:* Un único reintento con pistas más cortas puede cerrar el exceso de duración en vez de rendirse de inmediato.
- **3 — Colchón determinista + filtrado local de duplicados en `fill_gaps`:**
  - `calculateFillGapsCandidateCount` pide un colchón de `+40%` (mínimo `base + 1`, tope `MAX_PROPOSED_TRACKS = 75`) para absorber pistas no encontradas o filtradas en la única oportunidad de reintento.
  - `filterNewFillGapsProposals` deduplica la salida del LLM y excluye cualquier pista cuya clave normalizada (`buildTrackFallbackKey(artist, title) ?? lower(artist)::lower(title)`) ya exista en `proposedTracks`, `resolvedTracks`, `rejectedTracks` o `unresolvedProposals`.
  - *Por qué:* Evita gastar llamadas a Deezer/iTunes en candidatos ya intentados incluso si el LLM ignora la lista de exclusión del prompt.
- **4 — Arista condicional directa con `routeAfterValidateAndFit` exportada:**
  - `routeAfterValidateAndFit` es una función pura exportada desde `src/agent/playlist.graph.ts` y conectada con `.addConditionalEdges(VALIDATE_AND_FIT_NODE_NAME, routeAfterValidateAndFit, [FILL_GAPS_NODE_NAME, END])`.
  - *Por qué:* Permite pruebas unitarias directas del predicado de enrutamiento y facilita que `#22` cambie únicamente el destino terminal `END` → `ASSEMBLE_RESPONSE_NODE_NAME`.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/prompts/fill-gaps.prompt.ts` — Constantes, tipos y constructores puros del prompt de cierre de brechas.
- `src/agent/nodes/fill-gaps.node.ts` — Nodo `fill_gaps`, constante de nombre, opciones, helper `filterNewFillGapsProposals` y fábrica `createFillGapsNode`.
- `src/agent/playlist.graph.ts` — Exporta `PostValidationRoute`, `routeAfterValidateAndFit`, añade `fillGaps?: FillGapsNodeOptions` a `PlaylistGraphOptions` y cablea `fill_gaps` + `addConditionalEdges` en `compilePlaylistGraph`.
- `src/agent/index.ts` — Re-exporta `./prompts/fill-gaps.prompt` y `./nodes/fill-gaps.node`.

### 1. Contratos de `src/agent/prompts/fill-gaps.prompt.ts`

```ts
import type { ResolvedCatalogTrack, UnresolvedCatalogProposal } from '@/catalog';
import type { AgentSchemaName, ParsedConstraints, ProposedTrack } from '../schemas';
import type { PlaylistGapReport } from '../state';

export const FILL_GAPS_SCHEMA_NAME = 'FillGapsOutput' satisfies AgentSchemaName;
export const FILL_GAPS_DEFAULT_TEMPERATURE = 0.4;
export const FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS = 2400;

export interface FillGapsPromptInput {
  prompt: string;
  constraints: ParsedConstraints | null;
  gapReport: PlaylistGapReport;
  validatedTracks: readonly ResolvedCatalogTrack[];
  rejectedTracks: readonly ResolvedCatalogTrack[];
  unresolvedProposals: readonly UnresolvedCatalogProposal[];
  proposedTracks?: readonly ProposedTrack[];
}

export interface FillGapsPrompt {
  systemPrompt: string;
  userPrompt: string;
}

export function calculateFillGapsCandidateCount(
  gapReport: PlaylistGapReport,
  constraints: ParsedConstraints | null,
): number;

export function buildFillGapsSystemPrompt(): string;

export function buildFillGapsUserPrompt(input: FillGapsPromptInput): string;

export function buildFillGapsPrompt(input: FillGapsPromptInput): FillGapsPrompt;
```

Reglas de comportamiento de `fill-gaps.prompt.ts`:
- `calculateFillGapsCandidateCount(gapReport, constraints)`:
  - Si `gapReport.missingTracks > 0`: `base = Math.trunc(gapReport.missingTracks)`.
  - Si no, y `gapReport.missingDurationSec > 0`: `base = Math.max(1, Math.ceil(gapReport.missingDurationSec / ESTIMATED_AVG_TRACK_DURATION_SEC))`.
  - Si no, y `gapReport.reason === 'duration_exceeds_target'`: `base = Math.max(2, Math.ceil((constraints?.targetDurationSec ?? ESTIMATED_AVG_TRACK_DURATION_SEC) / 150))`.
  - En otro caso: `base = 3`.
  - Retorna `Math.min(MAX_PROPOSED_TRACKS, Math.max(MIN_PROPOSED_TRACKS, base + 1, Math.ceil(base * (1 + CANDIDATE_BUFFER_RATIO))))`.
- `buildFillGapsSystemPrompt()`:
  - Longitud `<= FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS`.
  - Trata `<user_prompt>`, `<already_selected>` y `<failed_or_rejected>` solo como datos (anti-prompt-injection).
  - Pide únicamente `{ proposedTracks }` (sin replanificar título ni restricciones), canciones reales buscables en catálogo, nombres canónicos de artista/título sin traducir, `reason` en el idioma del usuario (`<= MAX_TRACK_REASON_LENGTH` chars), nunca repetir canciones en `<already_selected>` ni `<failed_or_rejected>`, respetar estrictamente `allowExplicit`, `excludedArtists`, `popularityBalance` y `moodTags`.
- `buildFillGapsUserPrompt(input)`:
  - Escapa cierres de etiquetas XML (`</user_prompt>`, `</already_selected>`, `</failed_or_rejected>`) en texto interpolado.
  - Incluye:
    1. `<user_prompt>` con `input.prompt.trim()`.
    2. Bloque de **déficit exacto** y cantidad sugerida (`calculateFillGapsCandidateCount`):
       - `missingTracks` si `> 0`;
       - `missingDurationSec` (y rango `minDurationSec`–`maxDurationSec` vía `computeDurationBounds` si existe `targetDurationSec`) si `> 0`;
       - instrucción explícita de proponer canciones **más cortas** (`<= maxDurationSec`) cuando `gapReport.reason === 'duration_exceeds_target'`;
       - `gapReport.reason` cuando está presente.
    3. Bloque de **restricciones activas** (`allowExplicit`, `popularityBalance`, `moodTags`, y si existen: `targetTrackCount`, `targetDurationSec`, `seedArtists`, `excludedArtists`).
    4. `<already_selected>` con líneas deduplicadas `- Artist - Title (<durationSec>s)` para `validatedTracks` (o `none` si está vacío).
    5. `<failed_or_rejected>` con líneas deduplicadas `- Artist - Title (<reason>)` combinando `rejectedTracks` (indicando `explicit` / `excluded_artist`), `unresolvedProposals` (indicando su `reason`) y cualquier otra pista en `proposedTracks` no presente en `<already_selected>` ni ya listada (o `none` si está vacío).

### 2. Contratos de `src/agent/nodes/fill-gaps.node.ts`

```ts
import type { LangGraphRunnableConfig } from '@langchain/langgraph';
import type { LlmProvider } from '../llm.types';
import type { ProposedTrack } from '../schemas';
import type { PlaylistGraphStateType, PlaylistGraphUpdateType } from '../state';

export const FILL_GAPS_NODE_NAME = 'fill_gaps';

export interface FillGapsNodeOptions {
  temperature?: number;
  timeoutMs?: number;
}

export type FillGapsNodeFn = (
  state: PlaylistGraphStateType,
  config?: LangGraphRunnableConfig,
) => Promise<PlaylistGraphUpdateType>;

export function filterNewFillGapsProposals(
  candidates: readonly ProposedTrack[],
  state: Pick<
    PlaylistGraphStateType,
    'proposedTracks' | 'resolvedTracks' | 'rejectedTracks' | 'unresolvedProposals'
  >,
): ProposedTrack[];

export function createFillGapsNode(
  llmProvider: LlmProvider,
  options?: FillGapsNodeOptions,
): FillGapsNodeFn;
```

Reglas de comportamiento de `fill-gaps.node.ts`:
1. Normaliza `temperature` igual que `plan_and_propose` (clamp `[0, 2]`, default `FILL_GAPS_DEFAULT_TEMPERATURE`).
2. **Guardias de defensa en profundidad (0 llamadas al LLM):**
   - Si `state.retryCount >= MAX_LLM_RETRIES` → retorna `{ pendingProposals: [] }`.
   - Si `!state.gapReport || state.gapReport.satisfied` → retorna `{ pendingProposals: [] }`.
3. Construye prompt con `buildFillGapsPrompt(state)` y llama `llmProvider.generateStructured<FillGapsOutput>` con:
   - `systemPrompt`, `userPrompt`
   - `schema: fillGapsOutputSchema`
   - `schemaName: FILL_GAPS_SCHEMA_NAME`
   - `parse: parseFillGapsOutput`
   - `temperature: resolvedTemperature`
   - `...(timeoutMs !== undefined && { timeoutMs })`
   - `...(config?.signal !== undefined && { signal: config.signal })`
4. **Manejo de errores (Decisión 1A):**
   - Si `!config?.signal?.aborted && state.validatedTracks.length > 0 && error instanceof DomainException && (error.code === 'LLM_QUOTA_EXCEEDED' || error.code === 'LLM_UNAVAILABLE')`:
     - Emite `logger.warn(...)`.
     - Retorna `{ pendingProposals: [], retryCount: state.retryCount + 1, metrics: { llmCallsDelta: 1 } }`.
   - En cualquier otro caso, re-lanza `error` intacto.
5. **Salida exitosa:**
   - Filtra duplicados con `filterNewFillGapsProposals(output.proposedTracks, state)` usando `buildTrackFallbackKey(artist, title) ?? ${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}` contra `proposedTracks`, `resolvedTracks`, `rejectedTracks` y `unresolvedProposals` (y deduplicando `candidates` entre sí).
   - Retorna:
     ```ts
     {
       pendingProposals: newProposals,
       proposedTracks: [...newProposals],
       retryCount: state.retryCount + 1,
       metrics: { llmCallsDelta: 1 },
     }
     ```

### 3. Contratos de `src/agent/playlist.graph.ts` y `src/agent/index.ts`

```ts
// Adiciones en src/agent/playlist.graph.ts
export type PostValidationRoute = typeof FILL_GAPS_NODE_NAME | typeof END;

export interface PlaylistGraphOptions {
  planAndPropose?: PlanAndProposeNodeOptions;
  resolveCatalog?: ResolveCatalogNodeOptions;
  validateAndFit?: ValidateAndFitNodeOptions;
  fillGaps?: FillGapsNodeOptions;
  now?: () => number;
}

export function routeAfterValidateAndFit(
  state: Pick<PlaylistGraphStateType, 'gapReport' | 'retryCount'>,
): PostValidationRoute;
```

Cableado en `compilePlaylistGraph`:
- `.addNode(FILL_GAPS_NODE_NAME, createFillGapsNode(deps.llmProvider, options?.fillGaps))`
- `.addConditionalEdges(VALIDATE_AND_FIT_NODE_NAME, routeAfterValidateAndFit, [FILL_GAPS_NODE_NAME, END])`
- `.addEdge(FILL_GAPS_NODE_NAME, RESOLVE_CATALOG_NODE_NAME)`

`routeAfterValidateAndFit(state)`:
- Retorna `FILL_GAPS_NODE_NAME` si `state.gapReport !== null && !state.gapReport.satisfied && state.retryCount < MAX_LLM_RETRIES`.
- Retorna `END` en cualquier otro caso (`gapReport === null`, `gapReport.satisfied === true`, o `retryCount >= MAX_LLM_RETRIES`).

`src/agent/index.ts` añade:
```ts
export * from './prompts/fill-gaps.prompt';
export * from './nodes/fill-gaps.node';
```

### Códigos de error

No se agregan nuevos códigos a `ERROR_CODES`. `fill_gaps` reutiliza y propaga/degrada los códigos existentes (`LLM_QUOTA_EXCEEDED` 429, `LLM_UNAVAILABLE` 503/504) según Decisión 1A.

## Pruebas

Todas las pruebas son 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado en `afterEach(() => vi.restoreAllMocks())`, sin llamadas reales a Gemini, Deezer ni iTunes, y con verificación de tipos vía `expectTypeOf`.

### 1. Unitarios del prompt (`src/agent/prompts/fill-gaps.prompt.spec.ts` — CA-2)
- `calculateFillGapsCandidateCount`: cubre déficit por cantidad (`missingTracks`), déficit por duración (`missingDurationSec`), `duration_exceeds_target`, mínimo `>= 1` y tope `MAX_PROPOSED_TRACKS = 75`.
- `buildFillGapsSystemPrompt`: verifica longitud `<= FILL_GAPS_MAX_SYSTEM_PROMPT_CHARS`, instrucciones anti-inyección, prohibición de duplicados y respeto de restricciones.
- `buildFillGapsUserPrompt` / `buildFillGapsPrompt`:
  - Incluye `<user_prompt>`, déficit exacto de pistas (`missingTracks`) o duración (`missingDurationSec` + rango `±5%`), restricciones activas (`allowExplicit: false`, `excludedArtists`, `popularityBalance`, `moodTags`, `seedArtists`).
  - Caso `duration_exceeds_target`: solicita explícitamente canciones más cortas y muestra el límite superior de duración.
  - Lista `<already_selected>` y `<failed_or_rejected>` deduplicadas (incluyendo `rejectedTracks` con motivo, `unresolvedProposals` con motivo y `none` cuando están vacías).
  - Escapa etiquetas de cierre `</user_prompt>`, `</already_selected>`, `</failed_or_rejected>`.

### 2. Unitarios del nodo (`src/agent/nodes/fill-gaps.node.spec.ts` — CA-2, CA-4, CA-5)
- `filterNewFillGapsProposals`: elimina duplicados internos y coincidencias (normalizadas por casing/acentos/paréntesis) contra `proposedTracks`, `resolvedTracks`, `rejectedTracks` y `unresolvedProposals`, preservando propuestas nuevas intactas.
- Ejecución exitosa: llama 1 vez a `llmProvider.generateStructured` con `fillGapsOutputSchema`, `FILL_GAPS_SCHEMA_NAME`, `parseFillGapsOutput`, `temperature` (clamp `[0, 2]`), `timeoutMs` y `config?.signal`; retorna `pendingProposals` filtradas, `proposedTracks`, `retryCount: state.retryCount + 1` y `metrics: { llmCallsDelta: 1 }`.
- Guardias en profundidad: `retryCount >= 1`, `gapReport === null` o `gapReport.satisfied === true` retornan `{ pendingProposals: [] }` con **0** llamadas al LLM.
- Respuesta solo con duplicados: retorna `pendingProposals: []`, `proposedTracks: []`, `retryCount: 1`, `metrics: { llmCallsDelta: 1 }`.
- Degradación graciosa (Decisión 1A): ante `LLM_QUOTA_EXCEEDED` (429) o `LLM_UNAVAILABLE` (503/504) con `validatedTracks.length > 0` y señal no abortada, retorna `{ pendingProposals: [], retryCount: 1, metrics: { llmCallsDelta: 1 } }` sin lanzar.
- Propagación estricta: ante el mismo error con `validatedTracks.length === 0`, ante señal abortada (`AbortController.abort()`), o ante error inesperado (`new Error(...)`), propaga exactamente la misma referencia de error.

### 3. Unitarios del grafo condicional (`src/agent/playlist.graph.spec.ts` — CA-1, CA-2, CA-3, CA-4, CA-5)
- `routeAfterValidateAndFit`: cubre `satisfied: true` → `END`, `gapReport: null` → `END`, `satisfied: false` + `retryCount: 0` → `'fill_gaps'`, `satisfied: false` + `retryCount: 1` → `END`, `duration_exceeds_target` + `retryCount: 0` → `'fill_gaps'`.
- **Camino feliz 0-retry (CA-1):** pase 1 satisfecho (por cantidad y por duración `±5%`) → `llmCalls === 1`, `retryCount === 0`, `catalog.resolveBatch` llamado 1 vez, `fill_gaps` nunca ejecutado.
- **Recuperación en 1 reintento (CA-2, CA-3):**
  - Modo cantidad (`targetTrackCount: 3`, pase 1 resuelve 2 limpias + 1 explícita + 1 `excludedArtists` + `not_found`) → `fill_gaps` recibe las 2 seleccionadas, las rechazadas/fallidas y `missingTracks: 1`; propone 1 nueva pista limpia (+ 1 duplicado descartado) → `resolve_catalog` solo resuelve la nueva pista → `validate_and_fit` satisface las 3 pistas; estado final con `retryCount: 1`, `metrics.llmCalls: 2`, `gapReport.satisfied: true`, `attribution` y `fallbackUsedCount` acumulados de ambos pases.
  - Modo duración (`insufficient_duration` y `duration_exceeds_target`) → `fill_gaps` cierra la brecha en pase 2 y termina con `llmCalls === 2`, `retryCount === 1`.
- **Tope estricto en `retryCount === 1` (CA-4):**
  - Caso 100% `not_found` en ambos pases y caso de déficit parcial persistente tras pase 2 → el grafo termina en `END` con `gapReport.satisfied === false`, `retryCount === 1`, `metrics.llmCalls === 2` (nunca 3).
- **Resiliencia y reenvío de opciones (CA-5):**
  - `fill_gaps` falla con `LLM_QUOTA_EXCEEDED` habiendo pistas válidas del pase 1 → conserva `validatedTracks` del pase 1, `retryCount === 1`, `llmCalls === 2`, `catalog.resolveBatch` llamado solo 1 vez.
  - `fill_gaps` falla con `LLM_UNAVAILABLE` teniendo `0` pistas válidas del pase 1 → propaga la misma instancia de `DomainException`.
  - `fill_gaps` devuelve solo duplicados → `catalog.resolveBatch` llamado solo 1 vez, `retryCount === 1`, `llmCalls === 2`.
  - `CATALOG_UNAVAILABLE` en pase 2 de `resolve_catalog` → degrada conservando pistas del pase 1, `retryCount === 1`, `llmCalls === 2`.
  - Reenvío de `options.fillGaps` (`temperature`, `timeoutMs`) y `options.signal`.

### 4. Integración DI y barrel (`src/agent/agent.module.spec.ts` — CA-1, CA-3, CA-4, CA-5)
- Barrel `src/agent/index.ts`: verifica re-exportaciones en runtime y `expectTypeOf` de `fill-gaps.prompt`, `fill-gaps.node` y `routeAfterValidateAndFit` / `PostValidationRoute`.
- Ejecución DI con `overrideProvider` y pila real offline (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`): verifica tanto el camino feliz 0-retry (`llmCalls === 1`, `retryCount === 0`) como la recuperación en 1 reintento (`llmCalls === 2`, `retryCount === 1`, `gapReport.satisfied === true`).

### 5. E2E (`test/*.e2e-spec.ts`)
- Se ejecuta `pnpm test:e2e` para confirmar cero regresiones en `AppModule` y endpoints existentes.
