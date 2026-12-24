# Design — 012-playlist-graph

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), Fase 2 (`specs/006`–`011`), `#69`, `#14`, `#22`, `#15`, `#70`, `#71` y Engram, para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`, `eslint.config.mjs`):** Node.js 22+, NestJS v11 CommonJS (`emitDecoratorMetadata: true`, `declaration: true`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`, `@langchain/google-genai ^2.3.12`. Sin dependencias nuevas ni lecturas directas de `process.env`.
- **Contratos cerrados de los tres nodos ya implementados (`src/agent/`):**
  - `src/agent/state.ts`: `PlaylistGraphState` (`Annotation.Root` con los 15 canales), `PlaylistGraphStateType`, `PlaylistGraphUpdateType`. Los reducers acumulan `proposedTracks`, `resolvedTracks` (`preferClean: true` + deduplicación ISRC/fallback), `unresolvedProposals`, `attribution` y `metrics` (`llmCallsDelta`, `fallbackUsedDelta`, `startedAtMs` positivo), y sobrescriben `pendingProposals`, `validatedTracks`, `rejectedTracks`, `gapReport` y `finalPlaylist`.
  - `src/agent/llm.types.ts` y `src/agent/llm.provider.ts`: `LLM_PROVIDER_TOKEN = Symbol('LLM_PROVIDER_TOKEN')`, `GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `LlmProvider`, `@Injectable() GeminiLlmProvider` (inyecta `AppConfigService` y opcionalmente `GEMINI_CHAT_MODEL_FACTORY_TOKEN`; construcción perezosa que permite arrancar `AppModule` con `GEMINI_API_KEY: ''` en `test`/`development`).
  - `src/agent/nodes/plan-and-propose.node.ts`: `PLAN_AND_PROPOSE_NODE_NAME = 'plan_and_propose'`, `PlanAndProposeNodeOptions` (`{ temperature?, timeoutMs?, now? }`), `createPlanAndProposeNode(llmProvider, options?)`. Valida `state.prompt` (`VALIDATION_ERROR` 400), llama `llmProvider.generateStructured(...)` una vez reenviando `config?.signal`, deduplica propuestas, y en `metrics` emite `startedAtMs` **solo cuando `state.metrics.startedAtMs <= 0`** (preservando el timestamp inicial fijado por el runner de `#69`).
  - `src/agent/nodes/resolve-catalog.node.ts`: `RESOLVE_CATALOG_NODE_NAME = 'resolve_catalog'`, `CatalogResolver` (`{ resolveBatch(...) }`, satisfecho directamente por `CatalogService`), `ResolveCatalogNodeOptions`, `createResolveCatalogNode(catalogResolver, options?)`. Reenvía `allowExplicit`, preserva `reason` del LLM, limpia `pendingProposals: []`, propaga `CATALOG_UNAVAILABLE` (503) en pase 1 (`resolvedTracks.length === 0`) y degrada en reintentos.
  - `src/agent/nodes/validate-and-fit.node.ts`: `VALIDATE_AND_FIT_NODE_NAME = 'validate_and_fit'`, `ValidateAndFitNodeOptions`, `createValidateAndFitNode(options?)`. Función síncrona pura que aplica filtros duros (`allowExplicit: false`, `excludedArtists`) y selección por duración `±5%` / cantidad / `popularityBalance` (`selectTracksByDurationAndPopularity` por defecto desde `#68`).
- **Módulos NestJS existentes:**
  - `AppConfigModule` (`src/config/config.module.ts`) es `@Global()` y exporta `AppConfigService`.
  - `CatalogModule` (`src/catalog/catalog.module.ts`) provee y exporta `DeezerClient`, `ItunesClient` y `CatalogService`.
  - `AppModule` (`src/app.module.ts`) importa actualmente `[AppConfigModule, HealthModule, CatalogModule]`.
- **Detalle de tipado con `@langchain/langgraph ^1.8.2` y `declaration: true`:**
  - `StateGraph.compile()` retorna `CompiledStateGraph<Prettify<S>, Prettify<U>, N, ...>` usando tipos auxiliares internos no exportados por el índice del paquete. Para evitar errores `TS4023` al compilar declaraciones (`pnpm build` / `nest build`), `compilePlaylistGraph` declara el tipo de retorno explícito `CompiledPlaylistGraph` (`{ invoke(input: PlaylistGraphUpdateType, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType> }`), al cual `CompiledStateGraph.invoke` es directamente asignable por contravarianza de parámetros.
- **Fronteras con los siguientes issues (Fase 2 y Fase 3):**
  - `#14` (`fill_gaps`) y `#22` (`assemble_response`) dependen ambos de `#69` y pueden ejecutarse en cualquier orden: ambos extenderán `compilePlaylistGraph` en `src/agent/playlist.graph.ts` sin cambiar la firma pública de `PlaylistGraphRunner.run` ni `AgentModule`.
  - `#15` (`PlaylistsService`) inyectará `PlaylistGraphRunner` importando `AgentModule` y leerá `state.finalPlaylist` (cuando `#22` esté conectado).
  - `#70` (evals) inspeccionará todo el `PlaylistGraphStateType` devuelto por `PlaylistGraphRunner.run`.
  - `#71` (timeout global) pasará `{ signal }` a `PlaylistGraphRunner.run(prompt, { signal })`.
- **Convenciones de lint y pruebas del repo:**
  - Evitar non-null assertions (`!`) en tests y estrechar con variables locales.
  - Usar `import type` para tipos puros (`@typescript-eslint/consistent-type-imports`).
  - Bloquear `globalThis.fetch` en tests offline y restaurar spies en `afterEach(() => vi.restoreAllMocks())`.
  - Verificar exportaciones de tipos con `expectTypeOf` de Vitest.

## Decisiones de diseño

Las cuatro decisiones clave fueron confirmadas por el usuario en grilling (`1A`, `2A`, `3A`, `4A`):

- **1A — Contrato del runner `run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>`:**
  - Sigue el patrón `(primaryArg, options?)` usado en `CatalogService.resolveBatch` y en las factories de nodos del repo.
  - Devuelve `PlaylistGraphStateType` completo para que `#69` y `#70` inspeccionen propuestas, unresolved, tracks validados, `gapReport` y `metrics`, y para que `#15` lea `state.finalPlaylist` tras `#22` sin cambios disruptivos.
  - Inicializa `metrics: { startedAtMs: this.now() }` en la invocación del grafo (aprovechando la preservación de `startedAtMs` ya implementada en `plan_and_propose`) para medir latencia total desde la entrada al runner, y reenvía `options?.signal` en la config de LangGraph (`{ signal }`).
- **2A — Separación entre fábrica pura `compilePlaylistGraph` y wrapper `@Injectable() PlaylistGraphRunner`:**
  - `compilePlaylistGraph(deps, options?)` en `src/agent/playlist.graph.ts` construye y compila `StateGraph(PlaylistGraphState)` con el camino lineal `START → plan_and_propose → resolve_catalog → validate_and_fit → END`.
  - `PlaylistGraphRunner` inyecta `@Inject(LLM_PROVIDER_TOKEN) llmProvider: LlmProvider`, `@Inject(CatalogService) catalogResolver: CatalogResolver` y `@Optional() @Inject(PLAYLIST_GRAPH_OPTIONS_TOKEN) options?: PlaylistGraphOptions`, compilando el grafo **una sola vez** en el constructor.
  - *Por qué:* Permite pruebas unitarias rápidas y sin NestJS directamente sobre `compilePlaylistGraph`, permite sustituir `LLM_PROVIDER_TOKEN` y `CatalogService` con `overrideProvider` en tests DI, evita recompilar el grafo en cada request, y ofrece un único punto limpio donde `#14` y `#22` añadirán la arista condicional y `assemble_response`.
- **3A — `AgentModule` dedicado en `src/agent/agent.module.ts`, registrado en `AppModule` y re-exportado en `src/agent/index.ts`:**
  - Sigue la misma estructura modular que `CatalogModule`, `AppConfigModule` y `HealthModule`.
  - Importa `CatalogModule`, registra `{ provide: LLM_PROVIDER_TOKEN, useClass: GeminiLlmProvider }` y `PlaylistGraphRunner`, y exporta `LLM_PROVIDER_TOKEN` y `PlaylistGraphRunner`.
  - `AppModule` añade `AgentModule` a `imports`, manteniendo el arranque offline sin `GEMINI_API_KEY`.
- **4A — Propagación transparente de errores y `AbortSignal` (sin `try/catch` transformador en el runner):**
  - Ni `compilePlaylistGraph` ni `PlaylistGraphRunner.run` envuelven `graph.invoke(...)` en un `try/catch` que traduzca errores.
  - *Por qué:* Garantiza CA-3 al pie de la letra (cualquier `DomainException` o `Error` de un nodo llega con exactamente la misma referencia al caller) y mantiene limpia la frontera con `#71` (presupuesto de timeout y política de abort end-to-end).

## Contratos e interfaces

### Módulos y archivos

- `src/agent/playlist.graph.ts` — Token `PLAYLIST_GRAPH_OPTIONS_TOKEN`, tipos (`PlaylistGraphDeps`, `PlaylistGraphOptions`, `PlaylistGraphRunOptions`, `CompiledPlaylistGraph`), función pura `compilePlaylistGraph` y clase `@Injectable() PlaylistGraphRunner`.
- `src/agent/agent.module.ts` — Módulo NestJS `AgentModule` que cablea `CatalogModule`, `LLM_PROVIDER_TOKEN` (`GeminiLlmProvider`) y `PlaylistGraphRunner`.
- `src/agent/index.ts` — Barrel actualizado re-exportando `./playlist.graph` y `./agent.module`.
- `src/app.module.ts` — Registra `AgentModule` en `imports`.

### Contratos de `src/agent/playlist.graph.ts`

```ts
import { Inject, Injectable, Optional } from '@nestjs/common';
import { END, START, StateGraph } from '@langchain/langgraph';
import { CatalogService } from '@/catalog';
import { LLM_PROVIDER_TOKEN, type LlmProvider } from './llm.types';
import {
  PLAN_AND_PROPOSE_NODE_NAME,
  createPlanAndProposeNode,
  type PlanAndProposeNodeOptions,
} from './nodes/plan-and-propose.node';
import {
  RESOLVE_CATALOG_NODE_NAME,
  createResolveCatalogNode,
  type CatalogResolver,
  type ResolveCatalogNodeOptions,
} from './nodes/resolve-catalog.node';
import {
  VALIDATE_AND_FIT_NODE_NAME,
  createValidateAndFitNode,
  type ValidateAndFitNodeOptions,
} from './nodes/validate-and-fit.node';
import {
  PlaylistGraphState,
  type PlaylistGraphStateType,
  type PlaylistGraphUpdateType,
} from './state';

export const PLAYLIST_GRAPH_OPTIONS_TOKEN = Symbol('PLAYLIST_GRAPH_OPTIONS_TOKEN');

export interface PlaylistGraphDeps {
  llmProvider: LlmProvider;
  catalogResolver: CatalogResolver;
}

export interface PlaylistGraphOptions {
  planAndPropose?: PlanAndProposeNodeOptions;
  resolveCatalog?: ResolveCatalogNodeOptions;
  validateAndFit?: ValidateAndFitNodeOptions;
  now?: () => number;
}

export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
}

export interface CompiledPlaylistGraph {
  invoke(
    input: PlaylistGraphUpdateType,
    options?: PlaylistGraphRunOptions,
  ): Promise<PlaylistGraphStateType>;
}

export function compilePlaylistGraph(
  deps: PlaylistGraphDeps,
  options?: PlaylistGraphOptions,
): CompiledPlaylistGraph;

@Injectable()
export class PlaylistGraphRunner {
  constructor(
    @Inject(LLM_PROVIDER_TOKEN) llmProvider: LlmProvider,
    @Inject(CatalogService) catalogResolver: CatalogResolver,
    @Optional()
    @Inject(PLAYLIST_GRAPH_OPTIONS_TOKEN)
    options?: PlaylistGraphOptions,
  );

  run(
    prompt: string,
    options?: PlaylistGraphRunOptions,
  ): Promise<PlaylistGraphStateType>;
}
```

Contrato de comportamiento de `playlist.graph.ts`:
1. **`compilePlaylistGraph(deps, options?)`:**
   - Calcula `planAndProposeOptions`: si se proporciona `options?.planAndPropose` o `options?.now`, combina `{ ...(options.now !== undefined && { now: options.now }), ...options.planAndPropose }` (dando prioridad a `options.planAndPropose.now` si ambos existen); si no, pasa `undefined`.
   - Construye y compila `StateGraph(PlaylistGraphState)`:
     - `.addNode(PLAN_AND_PROPOSE_NODE_NAME, createPlanAndProposeNode(deps.llmProvider, planAndProposeOptions))`
     - `.addNode(RESOLVE_CATALOG_NODE_NAME, createResolveCatalogNode(deps.catalogResolver, options?.resolveCatalog))`
     - `.addNode(VALIDATE_AND_FIT_NODE_NAME, createValidateAndFitNode(options?.validateAndFit))`
     - `.addEdge(START, PLAN_AND_PROPOSE_NODE_NAME)`
     - `.addEdge(PLAN_AND_PROPOSE_NODE_NAME, RESOLVE_CATALOG_NODE_NAME)`
     - `.addEdge(RESOLVE_CATALOG_NODE_NAME, VALIDATE_AND_FIT_NODE_NAME)`
     - `.addEdge(VALIDATE_AND_FIT_NODE_NAME, END)`
     - `.compile()`
   - Retorna el grafo compilado tipado como `CompiledPlaylistGraph`. No dispara llamadas al LLM ni al catálogo durante la compilación.
2. **`PlaylistGraphRunner`:**
   - En el constructor guarda `this.now = options?.now ?? Date.now` y compila el grafo **una sola vez** con `compilePlaylistGraph({ llmProvider, catalogResolver }, options)`.
   - En `run(prompt, options?)`:
     - Construye `input: PlaylistGraphUpdateType = { prompt, metrics: { startedAtMs: this.now() } }`.
     - Llama directamente `return this.graph.invoke(input, options?.signal !== undefined ? { signal: options.signal } : undefined)`.
     - No captura ni transforma excepciones: cualquier error lanzado por los nodos o por LangGraph se propaga intacto.
     - No mantiene estado mutable por request; ejecuciones consecutivas o concurrentes operan sobre estados independientes de LangGraph.

### Contratos de `src/agent/agent.module.ts` y `src/app.module.ts`

```ts
// src/agent/agent.module.ts
import { Module } from '@nestjs/common';
import { CatalogModule } from '@/catalog';
import { GeminiLlmProvider } from './llm.provider';
import { LLM_PROVIDER_TOKEN } from './llm.types';
import { PlaylistGraphRunner } from './playlist.graph';

@Module({
  imports: [CatalogModule],
  providers: [
    {
      provide: LLM_PROVIDER_TOKEN,
      useClass: GeminiLlmProvider,
    },
    PlaylistGraphRunner,
  ],
  exports: [LLM_PROVIDER_TOKEN, PlaylistGraphRunner],
})
export class AgentModule {}
```

- `src/app.module.ts` importa `AgentModule` desde `./agent` y lo añade a `imports: [AppConfigModule, HealthModule, CatalogModule, AgentModule]`.
- `src/agent/index.ts` añade `export * from './playlist.graph';` y `export * from './agent.module';`.

### Códigos de error

Esta feature no introduce nuevos códigos en `ERROR_CODES` ni modifica `HttpExceptionFilter`. El grafo y `PlaylistGraphRunner` propagan intactos los errores de dominio ya definidos por los nodos:

| Origen | Condición | `DomainException.code` | HTTP Status |
| --- | --- | :-: | :-: |
| `plan_and_propose` | Prompt vacío o `> 1000` chars | `VALIDATION_ERROR` | `400` |
| `LlmProvider` | Cuota / HTTP 429 | `LLM_QUOTA_EXCEEDED` | `429` |
| `LlmProvider` | Timeout / abort | `LLM_UNAVAILABLE` | `504` |
| `LlmProvider` | Salida inválida / API key ausente / error red | `LLM_UNAVAILABLE` | `503` |
| `resolve_catalog` (pase 1) | Caída total de Deezer | `CATALOG_UNAVAILABLE` | `503` |

## Pruebas

Todas las pruebas son 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado en `afterEach(() => vi.restoreAllMocks())`, usando fixtures musicales realistas (`Daft Punk - Instant Crush`, `Tame Impala - Let It Happen`, `Soda Stereo - De Música Ligera` y `(En Vivo)`, `Kendrick Lamar - HUMBLE.` explícita, `Future & Drake - Wait For U`, `Khruangbin - Time (You and I)` con `previewUrl: null`, etc.), cubriendo pares positivos y negativos/opuestos y validando tipos con `expectTypeOf`.

### 1. Pruebas unitarias del grafo compilado y del runner (`src/agent/playlist.graph.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Contratos y compilación perezosa (CA-1):**
  - `compilePlaylistGraph(deps)` y `new PlaylistGraphRunner(llmProvider, catalogResolver)` no ejecutan ninguna llamada a `llmProvider.generateStructured` ni a `catalogResolver.resolveBatch` al construirse.
  - Verifica con `expectTypeOf` las firmas de `PlaylistGraphDeps`, `PlaylistGraphOptions`, `PlaylistGraphRunOptions`, `CompiledPlaylistGraph`, `compilePlaylistGraph` y `PlaylistGraphRunner`.
- **Camino lineal completo con fakes (CA-1, CA-2):**
  - **Modo cantidad + filtros duros + fallos parciales + iTunes fallback:** prompt `"3 canciones nocturnas sin letras explícitas ni Drake"`. `LlmProvider` fake propone 6 candidatos (incluyendo 1 duplicado con distinto casing/tilde, 1 explícito, 1 colaboración con Drake, 1 inexistente en catálogo y 2 limpias válidas, una con preview de iTunes y otra con `previewUrl: null`). Verifica:
    - orden de ejecución exacto: `llmProvider.generateStructured` (1 llamada) → `catalogResolver.resolveBatch` (1 llamada con `{ allowExplicit: false }` y propuestas ya deduplicadas);
    - estado final íntegro: `prompt`, `title`, `moodSummary`, `constraints`, `proposedTracks` (deduplicadas), `pendingProposals: []`, `resolvedTracks` (con `reason` del LLM preservado), `unresolvedProposals` (conserva `not_found`), `attribution` (conserva `['deezer', 'itunes']` y `notice: 'provided courtesy of iTunes'`), `validatedTracks` (sin explícitas ni Drake, conservando track con `previewUrl: null`), `rejectedTracks` (solo explícita y Drake), `gapReport` (`satisfied: false`, `missingTracks: 1`, `missingDurationSec: 0`, `reason: 'insufficient_tracks'`), `retryCount: 0`, `finalPlaylist: null`, `metrics: { llmCalls: 1, fallbackUsedCount: 1, startedAtMs: FIXED_NOW_MS }`.
  - **Modo duración (`±5%`) + `popularityBalance: 'discovery'` satisfecho en 1 pase (CA-1, CA-2):** `LlmProvider` fake devuelve `targetDurationSec: 900` (`[855, 945]`) y un colchón `+40%` de pistas con distintos `popularityRank` y duraciones; `validate_and_fit` selecciona un subconjunto dentro de `±5%` priorizando menor `popularityRank` sin mandar los sobrantes elegibles a `rejectedTracks`, produciendo `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }` sin `reason`.
  - **Caso 100% `not_found` en catálogo (CA-2):** no lanza excepción; `resolvedTracks: []`, `unresolvedProposals` conserva todas las propuestas, `validatedTracks: []`, `gapReport: { satisfied: false, ..., reason: 'no_resolved_tracks' }`, `metrics.llmCalls === 1`.
- **Opciones, `now`, `AbortSignal` y aislamiento entre corridas (CA-1, CA-2):**
  - `PlaylistGraphRunner` inicializa `metrics.startedAtMs` usando `options.now` (y `plan_and_propose` no lo sobrescribe), reenvía `options.planAndPropose`, `options.resolveCatalog` y `options.validateAndFit` (p. ej. `selectTracks` custom o `resolveOptions.concurrency`).
  - Dos corridas sucesivas y dos corridas concurrentes (`Promise.all`) sobre la misma instancia de `PlaylistGraphRunner` con distintos prompts no mezclan `proposedTracks`, `resolvedTracks`, `unresolvedProposals`, `attribution` ni `metrics`, y cada corrida registra su propio `startedAtMs`.
  - Reenvío de `options.signal` en `runner.run(prompt, { signal })`: el `AbortSignal` llega hasta `llmProvider.generateStructured` y aborta una invocación colgada.
- **Propagación intacta de errores de dominio y errores inesperados (CA-3):**
  - Prompt vacío (`"   "`) y prompt `> 1000` caracteres → rechaza con `DomainException('VALIDATION_ERROR', ..., 400)` con `0` llamadas a `LlmProvider` y `0` llamadas a `CatalogResolver`.
  - `LlmProvider` lanza `DomainException('LLM_QUOTA_EXCEEDED', 'LLM quota exceeded', 429, { retryAfterSec: 45 })` → `runner.run` rechaza con exactamente la **misma referencia** (`expect(caught).toBe(error)`) y `0` llamadas a `CatalogResolver`.
  - `LlmProvider` lanza `DomainException('LLM_UNAVAILABLE', 'LLM request timed out', 504)` → rechaza con la misma referencia y `0` llamadas a `CatalogResolver`.
  - `CatalogResolver` lanza `DomainException('CATALOG_UNAVAILABLE', 'Music catalog provider (Deezer) is currently unavailable', 503, { attemptedCount: 3, failedCount: 3 })` → rechaza con la misma referencia (`expect(caught).toBe(error)`), habiendo ejecutado `1` llamada al LLM y `1` al catálogo sin llegar a `validate_and_fit`.
  - Error genérico no-`DomainException` (`new Error('unexpected catalog crash')`) → rechaza con exactamente la misma referencia (`expect(caught).toBe(error)`).

### 2. Pruebas de integración DI NestJS (`src/agent/agent.module.spec.ts` — CA-1, CA-2, CA-3, CA-4)

- **Barrel público (`src/agent/index.ts` — CA-4):**
  - Verifica re-exportación en runtime de `AgentModule`, `PLAYLIST_GRAPH_OPTIONS_TOKEN`, `compilePlaylistGraph` y `PlaylistGraphRunner`, y en compilación de `PlaylistGraphDeps`, `PlaylistGraphOptions`, `PlaylistGraphRunOptions` y `CompiledPlaylistGraph` vía `expectTypeOf`.
- **Resolución por DI en `AgentModule` y `AppModule` (CA-4):**
  - Compila `Test.createTestingModule({ imports: [AppConfigModule, AgentModule] })` con `APP_ENV_TOKEN` de prueba (`GEMINI_API_KEY: ''`, `NODE_ENV: 'test'`): arranca sin error y con `0` llamadas de red; resuelve `PlaylistGraphRunner` y `LLM_PROVIDER_TOKEN` (`GeminiLlmProvider`).
  - Compila `AppModule` completo con `APP_ENV_TOKEN` de prueba (`GEMINI_API_KEY: ''`, `NODE_ENV: 'test'`): resuelve `PlaylistGraphRunner` directamente desde `AppModule` confirmando su registro efectivo.
- **Ejecución completa vía DI con `overrideProvider` de `LLM_PROVIDER_TOKEN` y `CatalogService` (CA-1, CA-2, CA-4):**
  - Sobrescribe `LLM_PROVIDER_TOKEN` y `CatalogService` (más `PLAYLIST_GRAPH_OPTIONS_TOKEN` con reloj fijo `now`) en `AppModule` / `AgentModule`, obtiene `PlaylistGraphRunner` por DI y ejecuta `runner.run(...)` verificando el flujo completo `plan_and_propose → resolve_catalog → validate_and_fit` y todas las métricas/colecciones del estado final.
- **Ejecución completa de la pila real offline a través de `AgentModule` (CA-1, CA-2, CA-4):**
  - Usa `GeminiLlmProvider` real (sobrescribiendo solo `GEMINI_CHAT_MODEL_FACTORY_TOKEN`) + `CatalogService`/`DeezerClient`/`ItunesClient` reales (sobrescribiendo solo `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` con `Response` HTTP realistas) + `PlaylistGraphRunner` real resuelto por DI: prueba que todo el cableado de NestJS funciona de extremo a extremo (incluyendo reparación tolerante de `parsePlanAndProposeOutput`, preferencia limpia + fallback iTunes y ajuste `validate_and_fit`) sin una sola llamada real de red.
- **Propagación de errores de dominio vía DI (CA-3, CA-4):**
  - Al invocar `runner.run('indie playlist')` con `GEMINI_API_KEY: ''` (sin mockear `LLM_PROVIDER_TOKEN`), propaga intacto `DomainException('LLM_UNAVAILABLE', 'Gemini API key is not configured', 503)` con `0` llamadas de red.
  - Con `overrideProvider(CatalogService)` lanzando `DomainException('CATALOG_UNAVAILABLE', ..., 503)` y `LLM_PROVIDER_TOKEN` fake, propaga la misma instancia de `DomainException` sin alterarla.

### Distribución de tests

- **Unitarios (`src/agent/playlist.graph.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4 (grafo lineal compilado + `PlaylistGraphRunner` con fakes puros).
- **Integración DI offline (`src/agent/agent.module.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4 (`AgentModule`, `AppModule`, barrel `src/agent/index.ts`, overrides de DI y pila real offline).
- **E2E (`test/app.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para confirmar que registrar `AgentModule` en `AppModule` mantiene intacto el arranque HTTP y los endpoints existentes sin secretos.
- **Mocks / Fakes:** `LlmProvider` y `CatalogResolver`/`CatalogService` fakes en unit/DI, y tokens `GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN` en la integración de pila real offline. **Nunca** realizar llamadas reales a Gemini, Deezer ni iTunes.
