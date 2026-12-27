# Design — 026-evals-reliability-and-parity

## Contexto heredado (decisiones previas y arquitectura)

Este contexto resume las decisiones y restricciones vigentes del repositorio para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier, Vitest v4 + SWC, `@langchain/langgraph ^1.8.2`, Zod v4 (`zod ^4.6.7`). Sin nuevas dependencias npm ni lecturas de `process.env` fuera de `src/config/`.
- **Contrato HTTP y OpenAPI inalterados:** Esta feature no modifica DTOs HTTP, `ERROR_CODES` ni `openapi/openapi.json`. `test/app.e2e-spec.ts` verifica igualdad exacta de `openapi/openapi.json`.
- **Presupuesto de tiempo vigente (`020-deadline-budget-and-cancellation`):**
  - `REQUEST_TIMEOUT_MS` en `src/config/env.schema.ts` tiene default `25000` ms (rango `1000..120000`).
  - `PlaylistsService.runWithTimeoutAndCancellation` crea un `AbortController` interno, calcula `deadlineAtMs = Date.now() + requestTimeoutMs`, registra `setTimeout` (`504 REQUEST_TIMEOUT`) y listener en `signal` externa (`DOMException('Client disconnected', 'AbortError')`), y corre `Promise.race([graphRunner.run(prompt, { signal: controller.signal, deadlineAtMs }), cancellation])`.
  - `createFillGapsNode` omite el reintento con `retryOutcome: 'skipped_budget'` cuando `state.validatedTracks.length > 0`, `deadlineAtMs` es finito y `deadlineAtMs - now() < FILL_GAPS_MIN_REMAINING_BUDGET_MS` (`2000` ms) o `computeRetryDeadline(deadlineAtMs, retryReserveMs) - now() <= 0`.
  - `PlaylistGraphRunner` inyecta `LLM_PROVIDER_TOKEN` (`LlmProvider`) y compila el grafo con `compilePlaylistGraph`.
- **Aserciones estrictas de tipos y mocks en tests existentes que deben sincronizarse:**
  - `src/evals/eval-runner.spec.ts` tiene `expectTypeOf<EvalGraphExecutor>().toEqualTypeOf<...>()` y `expect(run).toHaveBeenNthCalledWith(1, 'Synthetic prompt for case-a')` (sin opciones). Al añadir `tracksLlmAttempts?: boolean`, `onLlmAttempt`, `deadlineMs`, `definitionFingerprint` y campos de compatibilidad, actualizar las aserciones de tipos y fixtures en `eval-runner.spec.ts` y `eval-cli.spec.ts`.
  - `src/evals/index.ts` re-exporta módulos de librería y **excluye** entrypoints CLI (`eval-playlists.cli.ts`, `eval-compare.cli.ts`) — verificado en `src/evals/eval-cli.spec.ts`.
  - `#107` (deduplicación en evals) ya está implementado en `main` (`evaluateNoDuplicates` usa `groupTracksByIdentity`); **no** modificar esa lógica.

## Decisiones de diseño

### 1. Conteo de llamadas Gemini en el límite del proveedor ante fallos (`#108`)

- **Instrumentación en el límite de `LlmProvider` vía `AsyncLocalStorage` (`src/agent/playlist.graph.ts`):**
  - `PlaylistGraphRunOptions` añade `onLlmAttempt?: () => void`.
  - `PlaylistGraphRunner` declara `readonly tracksLlmAttempts = true` y crea una instancia privada `AsyncLocalStorage<{ onLlmAttempt?: () => void }>()`.
  - En el constructor de `PlaylistGraphRunner`, envuelve el `llmProvider` recibido con un proxy delgado cuya función `generateStructured(request)` invoca `this.llmAttemptStorage.getStore()?.onLlmAttempt?.()` justo antes de delegar a `llmProvider.generateStructured(request)`.
  - En `PlaylistGraphRunner.run(prompt, options)`, ejecuta la invocación del grafo dentro de `this.llmAttemptStorage.run({ onLlmAttempt: options?.onLlmAttempt }, async () => { ... })`.
  - **Por qué `AsyncLocalStorage` en `PlaylistGraphRunner`:**
    - Registra intentos exactamente en el límite del proveedor (`LlmProvider.generateStructured`), sin acoplar `LlmProvider`, `plan_and_propose` ni `fill_gaps` a detalles de evals.
    - Si un nodo falla *antes* de llamar a `llmProvider.generateStructured` (validación de prompt, señal ya abortada, cuota agotada en `GeminiBudgetService`), el contador permanece en `0`.
    - Si `llmProvider.generateStructured` se invoca y lanza (timeout, 429, error de esquema, red) o si un nodo posterior (`resolve_catalog`, `assemble_response`) lanza después de 1 o 2 llamadas, cada intento ya quedó contabilizado y aislado por ejecución concurrente.
- **Distinción entre `0` y desconocido (`null`) en `src/evals/`:**
  - `EvalGraphExecutor` añade `readonly tracksLlmAttempts?: boolean`.
  - En `runCase`: inicializa `let trackedAttempts = 0` y pasa `onLlmAttempt: () => { trackedAttempts += 1; }` dentro de las opciones de ejecución.
  - Al finalizar `runCase`:
    - Si `state !== null` (`status === 'ok'`): `llmCalls = executor.tracksLlmAttempts ? Math.max(trackedAttempts, state.metrics.llmCalls) : state.metrics.llmCalls`.
    - Si `state === null` (`status === 'error'`):
      - Si `executor.tracksLlmAttempts === true || trackedAttempts > 0` → `llmCalls = trackedAttempts` (`0`, `1`, `2`, ...).
      - En caso contrario (ejecutor no instrumentado que lanzó sin devolver estado) → `llmCalls = null` (desconocido).
  - En `runPlaylistEvalSuite`:
    - `unknownLlmCallsCount = cases.filter((c) => c.metrics.llmCalls === null).length`.
    - `totalLlmCalls = unknownLlmCallsCount > 0 ? null : cases.reduce((sum, c) => sum + (c.metrics.llmCalls ?? 0), 0)`.
  - En `evaluators.ts`:
    - `evaluateLlmBudget(llmCalls: number | null)`: para `null` devuelve `{ score: 0, passed: false, details: 'unknown calls (not tracked)' }`.
    - `evaluatePlaylistCase(evalCase, state, observedLlmCalls?: number | null)`:
      - Si `state !== null`, evalúa `llmBudget` con `observedLlmCalls ?? state.metrics.llmCalls`.
      - Si `state === null` (caso fallido), `llmBudget` siempre devuelve `score: 0, passed: false` para que un caso que lanzó excepción no obtenga `overallScore > 0`, diferenciando en `details`: `'unknown calls (not tracked)'` si es `null`/`undefined`, `'0 calls (out of budget)'` si es `0`, `'1 call (case failed)'` si es `1`, o `` `${observedLlmCalls} calls (case failed)` `` si es `> 1`.

### 2. Plazo global compartido entre `PlaylistsService` y `eval-runner` (`#119`)

- **Helper compartido (`src/agent/graph-deadline.ts`, re-exportado desde `src/agent/index.ts`):**
  - Exporta `DEFAULT_PLAYLIST_DEADLINE_MS = 25_000` (alineado con `REQUEST_TIMEOUT_MS`).
  - Exporta `runGraphWithDeadline(executor, prompt, options)`:
    - Si `options.signal?.aborted` → lanza `new DOMException('Client disconnected', 'AbortError')` inmediatamente sin crear timers ni llamar al ejecutor.
    - Si `options.deadlineMs === null` (modo sin límite explícito):
      - No crea timer ni calcula `deadlineAtMs`.
      - Construye `finalOptions`: fusiona `options.runOptions` con `signal: options.signal` (solo si está definida). Si el objeto queda vacío, invoca `executor.run(prompt)`; si no, `executor.run(prompt, finalOptions)`.
    - Si `options.deadlineMs !== null`:
      - Valida que `deadlineMs` sea un número finito `> 0`; si no, lanza `RangeError`.
      - Calcula `deadlineAtMs = (options.now ?? Date.now)() + deadlineMs`.
      - Crea `controller = new AbortController()`, registra `setTimeout` de `deadlineMs` (que marca `timedOut = true`, rechaza primero con `new DomainException('REQUEST_TIMEOUT', 'Playlist generation timed out', HttpStatus.GATEWAY_TIMEOUT)` y luego llama `controller.abort()`) y registra listener `once` en `options.signal` (que rechaza con `Client disconnected` y llama `controller.abort()`).
      - Ejecuta `const runPromise = executor.run(prompt, { ...options.runOptions, signal: controller.signal, deadlineAtMs }); void runPromise.catch(() => undefined);` en `Promise.race([runPromise, cancellation])`.
      - En `catch`: si `options.signal?.aborted && !timedOut`, normaliza a `DOMException('Client disconnected', 'AbortError')`; si no, relanza el error original.
      - En `finally`: `clearTimeout(timer)` y `options.signal?.removeEventListener('abort', onExternalAbort)`.
- **Adopción en `PlaylistsService` (`src/playlists/playlists.service.ts`):**
  - `runWithTimeoutAndCancellation` delega directamente en `runGraphWithDeadline(this.graphRunner, prompt, { deadlineMs: this.config.requestTimeoutMs, signal })`, manteniendo intacta la validación `finalPlaylist === null → 500 INTERNAL_ERROR` y toda la lógica de `GenerationLimiterService` y `GeminiBudgetService`.
- **Adopción en `eval-runner.ts` y `eval-playlists.cli.ts`:**
  - `DEFAULT_EVAL_DEADLINE_MS = DEFAULT_PLAYLIST_DEADLINE_MS` (`25_000`).
  - `RunPlaylistEvalSuiteOptions` añade `deadlineMs?: number | null`. Cuando se omite (`undefined`), aplica `DEFAULT_EVAL_DEADLINE_MS`. Cuando es `null`, opera en modo sin límite explícito. Cuando es numérico, debe ser entero finito `> 0` (si no, lanza error antes de iniciar la suite).
  - `executeCase` llama a `runGraphWithDeadline(executor, evalCase.prompt, { deadlineMs, now, runOptions })`, donde `runOptions` incluye `onLlmAttempt` y (si `tracing?.enabled`) `callbacks`, `tags`, `metadata` y `runName`.
  - Si un caso excede `deadlineMs`, `runCase` captura `DomainException('REQUEST_TIMEOUT')`, registra `status: 'error'`, `errorCode: 'REQUEST_TIMEOUT'`, `metrics.llmCalls` contabilizado por `#108`, y el bucle de `runPlaylistEvalSuite` continúa con el siguiente caso.
  - `EvalRunReport` incluye `deadlineMs: number | null`. En `eval-playlists.cli.ts`:
    - `parseEvalCliArgs` añade `--deadline-ms` (entero `1000..2147483647`) y `--no-deadline` (boolean); rechaza si ambos se pasan juntos.
    - En `main()`: si `--no-deadline` → `deadlineMs: null`; si `--deadline-ms` → ese valor; si ninguno → `config.requestTimeoutMs` (mismo presupuesto configurado para el endpoint HTTP).
    - `formatEvalSummary` muestra `deadline=${report.deadlineMs === null ? 'none' : `${report.deadlineMs}ms`}`.

### 3. Huella de definición por caso y detección de incompatibilidades (`#121`)

- **Huella determinista (`src/evals/dataset.ts`):**
  - `computeEvalCaseFingerprint(evalCase: Pick<PlaylistEvalCase, 'id' | 'prompt' | 'language' | 'moodTags' | 'expected'>): string`:
    - Serializa de forma canónica (claves de objetos ordenadas lexicográficamente de forma recursiva, omitiendo propiedades con valor `undefined`, preservando el orden de arrays como `moodTags`, `excludedArtists`, `seedArtists`) el objeto `{ id, prompt, language, moodTags, expected }`.
    - Calcula `createHash('sha256').update(canonicalJson).digest('hex')` (64 caracteres hex en minúsculas).
  - `EvalCaseResult` añade `definitionFingerprint?: string`. `runCase` siempre lo rellena con `computeEvalCaseFingerprint(evalCase)`.
- **Detección, advertencias y exclusión en `compareEvalReports` (`src/evals/eval-compare.ts`):**
  - `compareEvalReports(baseline, candidate, options?: CompareEvalReportsOptions)`:
    - `datasetVersionMismatch = baseline.datasetVersion !== candidate.datasetVersion`.
    - Para cada caso presente en ambos reportes (`caseId` común), clasifica `compatibility`:
      1. Si `a.prompt !== b.prompt || a.language !== b.language` → `'modified'`.
      2. Si ambos tienen `definitionFingerprint`: iguales → `'compatible'`; distintos → `'modified'`.
      3. Si solo uno tiene `definitionFingerprint`: → `'unverified'`.
      4. Si ninguno tiene `definitionFingerprint` (reportes heredados): misma `datasetVersion` → `'compatible'`; distinta `datasetVersion` → `'unverified'`.
    - `includeIncompatible = options?.includeIncompatible ?? false`.
    - `includedInAverage = compatibility === 'compatible' || includeIncompatible`.
    - Solo los pares con `includedInAverage === true` se agregan en `overall` y `evaluators` (mediante `aggregateEvalScores`). Si no hay ninguno incluido, `aggregateEvalScores([])` produce `0` en todos los campos (`0 -> 0 (0)`).
    - Genera `warnings: EvalComparisonWarning[]` en orden determinista:
      - `DATASET_VERSION_MISMATCH`: si `datasetVersionMismatch === true`.
      - `CASE_DEFINITION_CHANGED`: si hay casos `'modified'` (con `caseIds`).
      - `CASE_DEFINITION_UNVERIFIED`: si hay casos `'unverified'` (con `caseIds`).
      - `NO_COMMON_CASES`: si `cases.length === 0`.
      - `NO_COMPATIBLE_CASES`: si `cases.length > 0 && compatibleCaseCount === 0`.
  - `formatComparisonReport` imprime:
    - Sección `Warnings:` si `comparison.warnings.length > 0`.
    - `Compatible cases: ${comparison.compatibleCaseCount}/${comparison.cases.length}` (y nota si `includedIncompatibleInAverage` está activo).
    - Etiqueta `[modified - excluded]` / `[modified - included]` / `[unverified - excluded]` / `[unverified - included]` junto al `caseId` cuando `compatibility !== 'compatible'`.
  - `eval-compare.cli.ts`:
    - `parseCompareCliArgs` acepta `--include-incompatible` (opcional) junto a exactamente 2 argumentos posicionales (`baselinePath`, `candidatePath`), devolviendo `{ baselinePath, candidatePath, includeIncompatible }`.

## Contratos e interfaces

### Módulos y archivos

- **Agente / Plazo compartido:**
  - `src/agent/playlist.graph.ts` (`onLlmAttempt`, `tracksLlmAttempts`, `AsyncLocalStorage`)
  - `src/agent/graph-deadline.ts` (nuevo)
  - `src/agent/index.ts` (re-export de `graph-deadline`)
  - `src/playlists/playlists.service.ts` (delegación a `runGraphWithDeadline`)
- **Evaluación:**
  - `src/evals/eval.types.ts`
  - `src/evals/dataset.ts` (`computeEvalCaseFingerprint`)
  - `src/evals/evaluators.ts` (`evaluateLlmBudget`, `evaluatePlaylistCase`)
  - `src/evals/eval-runner.ts` (`DEFAULT_EVAL_DEADLINE_MS`, tracking de intentos LLM, deadline compartido, huella)
  - `src/evals/eval-compare.ts` (`evalReportSchema`, `CompareEvalReportsOptions`, advertencias, exclusión de incompatibles)
  - `src/evals/eval-playlists.cli.ts` (`--deadline-ms`, `--no-deadline`, `formatEvalSummary`)
  - `src/evals/eval-compare.cli.ts` (`--include-incompatible`)

### Firmas exportadas y tipos clave

```ts
// src/agent/playlist.graph.ts
export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
  deadlineAtMs?: number;
  callbacks?: RunnableConfig['callbacks'];
  tags?: string[];
  metadata?: Record<string, unknown>;
  runName?: string;
  onLlmAttempt?: () => void;
}

export class PlaylistGraphRunner {
  readonly tracksLlmAttempts = true;
  // ...
}
```

```ts
// src/agent/graph-deadline.ts
export const DEFAULT_PLAYLIST_DEADLINE_MS = 25_000;

export interface GraphDeadlineExecutor {
  run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>;
}

export interface RunGraphWithDeadlineOptions {
  deadlineMs: number | null;
  signal?: AbortSignal;
  now?: () => number;
  runOptions?: Omit<PlaylistGraphRunOptions, 'signal' | 'deadlineAtMs'>;
}

export function runGraphWithDeadline(
  executor: GraphDeadlineExecutor,
  prompt: string,
  options: RunGraphWithDeadlineOptions,
): Promise<PlaylistGraphStateType>;
```

```ts
// src/evals/dataset.ts
export function computeEvalCaseFingerprint(
  evalCase: Pick<PlaylistEvalCase, 'id' | 'prompt' | 'language' | 'moodTags' | 'expected'>,
): string;
```

```ts
// src/evals/eval.types.ts (campos añadidos/actualizados)
export interface EvalCaseResult {
  caseId: string;
  definitionFingerprint?: string;
  prompt: string;
  language: EvalLanguage;
  status: 'ok' | 'error';
  errorCode?: string;
  errorMessage?: string;
  latencyMs: number;
  metrics: {
    llmCalls: number | null;
    retryCount: number;
    proposedCount: number;
    resolvedCount: number;
    trackCount: number;
    totalDurationSec: number;
    fallbackUsedCount: number;
  };
  scores: CaseEvaluatorScores;
  overallScore: number;
}

export interface EvalRunReport {
  schemaVersion: 1;
  runId: string;
  timestamp: string;
  datasetVersion: string;
  model: string;
  tag?: string;
  deadlineMs: number | null;
  tracingEnabled: boolean;
  langsmithProject?: string;
  caseCount: number;
  successCount: number;
  errorCount: number;
  totalLlmCalls: number | null;
  unknownLlmCallsCount: number;
  averageScores: EvaluatorSummaryScores;
  overallScore: number;
  cases: EvalCaseResult[];
}
```

```ts
// src/evals/eval-runner.ts (constante y opciones actualizadas)
export const DEFAULT_EVAL_DEADLINE_MS = DEFAULT_PLAYLIST_DEADLINE_MS;

export interface EvalGraphExecutor {
  readonly tracksLlmAttempts?: boolean;
  run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>;
}

export interface RunPlaylistEvalSuiteOptions {
  cases?: readonly PlaylistEvalCase[];
  caseId?: string;
  limit?: number;
  delayMs?: number;
  deadlineMs?: number | null;
  model: string;
  tag?: string;
  tracing?: EvalTracingConfig;
  createTracer?: EvalTracerFactory;
  flushCallbacks?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  runId?: string;
}
```

```ts
// src/evals/eval-compare.ts
export type CaseComparisonCompatibility = 'compatible' | 'modified' | 'unverified';

export type EvalComparisonWarningCode =
  | 'DATASET_VERSION_MISMATCH'
  | 'CASE_DEFINITION_CHANGED'
  | 'CASE_DEFINITION_UNVERIFIED'
  | 'NO_COMPATIBLE_CASES'
  | 'NO_COMMON_CASES';

export interface EvalComparisonWarning {
  code: EvalComparisonWarningCode;
  message: string;
  caseIds?: string[];
}

export interface CompareEvalReportsOptions {
  includeIncompatible?: boolean;
}

export interface CaseComparison {
  caseId: string;
  baselineStatus: 'ok' | 'error';
  candidateStatus: 'ok' | 'error';
  compatibility: CaseComparisonCompatibility;
  includedInAverage: boolean;
  baselineFingerprint?: string;
  candidateFingerprint?: string;
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
}

export interface EvalComparisonReport {
  baseline: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  candidate: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  datasetVersionMismatch: boolean;
  compatibleCaseCount: number;
  incompatibleCaseIds: string[];
  includedIncompatibleInAverage: boolean;
  warnings: EvalComparisonWarning[];
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
  cases: CaseComparison[];
  onlyInBaseline: string[];
  onlyInCandidate: string[];
}

export function compareEvalReports(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
  options?: CompareEvalReportsOptions,
): EvalComparisonReport;
```

### Códigos de error

- `REQUEST_TIMEOUT` (`504 Gateway Timeout`, ya existente): emitido por `runGraphWithDeadline` tanto en `PlaylistsService` como en `runPlaylistEvalSuite` cuando vence `deadlineMs`.
- No se agregan códigos HTTP ni se altera `ERROR_CODES` ni `openapi/openapi.json`.

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer, iTunes ni LangSmith) y restauran `vi.useRealTimers()` / spies en `afterEach`.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/evals/evaluators.spec.ts` (cubre **CA-1, CA-2, CA-5**):
    - `evaluateLlmBudget(null)` devuelve `{ score: 0, passed: false, details: 'unknown calls (not tracked)' }` distinto de `0`.
    - `evaluatePlaylistCase` con `state: null` y `observedLlmCalls` (`null`, `0`, `1`, `2`) mantiene `overallScore: 0` y `llmBudget.passed: false` con detalles claros.
    - `computeEvalCaseFingerprint` produce el mismo hash SHA-256 para definiciones equivalentes (distinto orden de claves en `expected` o propiedades `undefined`) y cambia ante cualquier modificación de `id`, `prompt`, `language`, `moodTags` o `expected`.
  - `src/evals/eval-runner.spec.ts` (cubre **CA-1, CA-2, CA-3, CA-4, CA-5, CA-6**):
    - **#108:** con `PlaylistGraphRunner` real + dobles de `LlmProvider` y `CatalogResolver`, simular fallo (a) antes de Gemini (`VALIDATION_ERROR` / cuota previa → `llmCalls: 0`), (b) después de 1 llamada Gemini (`CATALOG_UNAVAILABLE` en `resolve_catalog` → `llmCalls: 1`) y (c) después de 2 llamadas Gemini (error en pase 2 o `INSUFFICIENT_TRACKS` → `llmCalls: 2`); verificar `metrics.llmCalls` por caso y `report.totalLlmCalls === 3`, `unknownLlmCallsCount === 0`.
    - **#108 (desconocido vs 0):** con ejecutor no instrumentado que lanza excepción sin estado, verificar `metrics.llmCalls === null`, `report.unknownLlmCallsCount >= 1`, `report.totalLlmCalls === null` y distinción frente a `0`.
    - **#119 (deadline compartido y trazas):** verificar que `runPlaylistEvalSuite` pasa `deadlineAtMs` y `signal` junto a `callbacks`/`tags`/`metadata`/`runName`, registra `report.deadlineMs`, y que `deadlineMs: null` omite timer y `deadlineAtMs` registrando `report.deadlineMs === null`.
    - **#119 (paridad con reloj controlado):** usando `vi.useFakeTimers()` y reloj `now` compartido, comparar `PlaylistsService.generate` y `runPlaylistEvalSuite` sobre el mismo grafo con dobles locales para (1) éxito dentro del plazo, (2) omisión de reintento (`skipped_budget`) y (3) timeout global (`REQUEST_TIMEOUT`), verificando además que la suite continúa ejecutando el caso posterior al timeout.
    - **#121 (`compareEvalReports` y `parseEvalReport`):** probar (1) mismo `caseId` con expectativas distintas (`CASE_DEFINITION_CHANGED`, excluido del promedio por defecto e incluido con `{ includeIncompatible: true }`), (2) versiones compatibles (misma `datasetVersion` y distinta `datasetVersion` con misma huella), (3) cero casos comunes (`NO_COMMON_CASES`) y cero casos compatibles (`NO_COMPATIBLE_CASES`), (4) reportes heredados sin `definitionFingerprint`/`deadlineMs`/`unknownLlmCallsCount` parseables por `parseEvalReport`, y salida legible de `formatComparisonReport`.
  - `src/evals/eval-cli.spec.ts` (cubre **CA-2, CA-3, CA-6**):
    - `parseEvalCliArgs`: `--deadline-ms`, `--no-deadline`, rechazo de combinación mutua y límites inválidos.
    - `formatEvalSummary`: muestra `deadline=25000ms` / `deadline=none` y `LLM calls: unknown` cuando `totalLlmCalls === null`.
    - `parseCompareCliArgs`: soporta `--include-incompatible` y rechaza flags desconocidos o argumentos faltantes.
    - Barrel `src/evals/index.ts`: verifica exportación de `DEFAULT_EVAL_DEADLINE_MS` y `computeEvalCaseFingerprint`.
  - `src/playlists/playlists.service.spec.ts` (existente, cubre regresión de **CA-3, CA-4**): mantiene todos los tests de timeout, desconexión de cliente, concurrencia y cuota en verde tras delegar en `runGraphWithDeadline`.
- **E2E (`test/*.e2e-spec.ts`):** no se requieren nuevos E2E porque no hay cambios al contrato HTTP; la suite E2E existente (`pnpm test:e2e`, incluyendo `test/resilience.e2e-spec.ts` y `test/app.e2e-spec.ts`) debe seguir 100% en verde.
- **Mocks / Fakes:** `LlmProvider`, `CatalogResolver`, `EvalGraphExecutor`, relojes controlados (`vi.useFakeTimers()` / `now`) y `globalThis.fetch` bloqueado en todos los specs.
