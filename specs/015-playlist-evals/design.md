# Design — 015-playlist-evals

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1–2 (`specs/001`–`014`), `#70` y Engram, para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS (`declaration: true`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier (`pnpm format:check`), Vitest v4 + SWC.
- **Cero dependencias nuevas:** `@langchain/core ^1.5.7` ya está en `package.json` y exporta `LangChainTracer` (`@langchain/core/tracers/tracer_langchain`), `awaitAllCallbacks` (`@langchain/core/callbacks/promises`) y `RunnableConfig` (`@langchain/core/runnables`).
- **Patrón de CLI en este repo (Engram + `src/openapi-export.ts`):** no existe `tsx` ni `ts-node` en `package.json`. Los scripts CLI viven bajo `src/`, se compilan con `nest build` y se ejecutan con `node dist/...` (igual que `openapi:export`: `"nest build && node dist/openapi-export.js"`).
- **Reglas de configuración (`src/config/`):** nunca leer `process.env` fuera de `src/config/`. Toda variable nueva se valida con Zod en `src/config/env.schema.ts`, se expone vía getters tipados en `AppConfigService` (`src/config/app-config.service.ts`) y se documenta en `.env.example`.
- **Contratos existentes reutilizados:**
  - `src/agent/schemas.ts`: `DEFAULT_MIN_TRACKS = 10`, `DEFAULT_MAX_TRACKS = 15`, `DURATION_TOLERANCE_RATIO = 0.05`, `MAX_LLM_RETRIES = 1`, `ParsedConstraints`.
  - `src/agent/state.ts`: `AssembledPlaylist`, `PlaylistGraphStateType`, `PlaylistResponseMetrics`.
  - `src/agent/playlist.graph.ts`: `PlaylistGraphRunner`, `PlaylistGraphRunOptions`, `CompiledPlaylistGraph`.
  - `src/catalog/`: `groupTracksByIdentity`, `normalizeArtist`, `splitArtistMembers`, `ResolvedCatalogTrack`.
  - `src/common/`: `DomainException`.
- **Convenciones de tests:** `src/**/*.spec.ts` (unitarios) y `test/**/*.e2e-spec.ts` (E2E); nunca llamadas reales a Gemini, Deezer, iTunes ni LangSmith; bloquear `globalThis.fetch` en tests offline y restaurar spies con `vi.restoreAllMocks()`; evitar non-null assertions (`!`); usar `import type`; validar tipos con `expectTypeOf`.

## Decisiones de diseño

Las cuatro decisiones clave fueron confirmadas por el usuario en grilling (`1A`, `2A`, `3A`, `4A`):

- **1A — Híbrido local-first + LangSmith opcional sin dependencias nuevas:**
  - Cada corrida de evals calcula los 5 evaluadores deterministas localmente, imprime el resumen en stdout y guarda un reporte JSON en `.evals/` (carpeta ignorada en `.gitignore`).
  - `pnpm eval:compare <baseline.json> <candidate.json>` (y el flag `--baseline <ruta>` en `pnpm eval:playlists`) compara dos corridas de forma determinista y offline con deltas por evaluador y por caso.
  - Cuando `LANGSMITH_TRACING=true` (y `LANGSMITH_API_KEY` presente), el runner adjunta un `LangChainTracer` de `@langchain/core/tracers/tracer_langchain` con `projectName`, `tags` y `metadata` (`evalRunId`, `caseId`, `model`, `tag`, `synthetic: true`), y llama `awaitAllCallbacks()` al finalizar para asegurar envío de trazas.
  - *Por qué:* Cumple CA-1, CA-2 y CA-3 sin obligar a tener cuenta de LangSmith para comparar corridas ni agregar dependencias al bundle.
- **2A — Validación estricta de `LANGSMITH_*` en `src/config/` y garantía de privacidad:**
  - `env.schema.ts` agrega `LANGSMITH_TRACING` (booleano estricto desde `'true' | 'false' | '' | undefined`, default `false`), `LANGSMITH_API_KEY` (default `''`), `LANGSMITH_PROJECT` (default `'feltlist-agent-evals'`) y `LANGSMITH_ENDPOINT` (default `''`, validado como URL `http(s)` si no está vacío).
  - `superRefine` rechaza: (a) `LANGSMITH_TRACING=true` sin `LANGSMITH_API_KEY`, y (b) `LANGSMITH_TRACING=true` con `NODE_ENV=production`.
  - `PlaylistGraphRunner` NO crea ni adjunta ningún tracer por sí mismo; solo reenvía `callbacks`, `tags`, `metadata` y `runName` cuando quien lo invoca los pasa explícitamente en `PlaylistGraphRunOptions`. Solo el runner de evals (que opera exclusivamente sobre el dataset sintético) crea el tracer.
  - *Por qué:* Garantiza CA-3 y la regla *"Synthetic prompts only: no user data is sent to LangSmith"*.
- **3A — Dataset sintético de 6 casos + pacing para Gemini free tier (~20 RPD / ~5 RPM):**
  - `PLAYLIST_EVAL_DATASET` (`DATASET_VERSION = '1.0.0'`) contiene 6 casos sintéticos (6–12 llamadas al LLM por corrida completa, permitiendo 2–3 corridas/día).
  - Ejecución estrictamente secuencial con pausa configurable `delayMs` (default `15_000 ms` entre casos) y filtros `--case <id>` / `--limit <n>`.
- **4A — Aislamiento de fallos por caso:**
  - Un fallo en un caso individual (429, timeout, `INSUFFICIENT_TRACKS`, error de red) no aborta la corrida: se captura como `status: 'error'` con `errorCode` y `errorMessage`, los 5 evaluadores puntúan `0` para ese caso, se continúa con el resto y se guarda el reporte JSON.
  - Solo se aborta antes de empezar si falta `GEMINI_API_KEY` o si los argumentos CLI son inválidos.

## Contratos e interfaces

### Módulos y archivos

- **Configuración (`src/config/`):**
  - `src/config/env.schema.ts` — Agrega `LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT` y reglas `superRefine`.
  - `src/config/app-config.service.ts` — Agrega getters `langsmithTracing`, `langsmithApiKey`, `langsmithProject`, `langsmithEndpoint`.
  - `.env.example` — Documenta las 4 variables `LANGSMITH_*` comentadas/desactivadas por defecto.
- **Grafo (`src/agent/`):**
  - `src/agent/playlist.graph.ts` — Extiende `PlaylistGraphRunOptions` con campos opcionales de trazabilidad (`callbacks`, `tags`, `metadata`, `runName`) y los reenvía solo si están definidos.
- **Evaluación (`src/evals/`):**
  - `src/evals/eval.types.ts` — Tipos de dataset, evaluadores, resultados por caso, reporte JSON y comparación.
  - `src/evals/dataset.ts` — `EVAL_DATASET_VERSION`, `PLAYLIST_EVAL_DATASET` (6 casos sintéticos) y `selectEvalCases`.
  - `src/evals/evaluators.ts` — 5 evaluadores deterministas puros + `evaluatePlaylistCase` + `aggregateEvalScores`.
  - `src/evals/eval-runner.ts` — `createLangSmithTracer`, `runPlaylistEvalSuite` (totalmente inyectable para pruebas offline).
  - `src/evals/eval-compare.ts` — `evalReportSchema` (Zod), `parseEvalReport`, `compareEvalReports`, `formatComparisonReport`.
  - `src/evals/eval-playlists.cli.ts` — Parser de flags CLI (`parseEvalCliArgs`), formateador de resumen (`formatEvalSummary`) y `main` (auto-ejecutado solo cuando es entrypoint `require.main === module`).
  - `src/evals/eval-compare.cli.ts` — Parser de argumentos (`parseCompareCliArgs`) y `main` (auto-ejecutado solo cuando `require.main === module`).
  - `src/evals/index.ts` — Barrel de exportaciones públicas del módulo `evals`.
- **Raíz del proyecto:**
  - `package.json` — Scripts `"eval:playlists": "nest build && node dist/evals/eval-playlists.cli.js"` y `"eval:compare": "nest build && node dist/evals/eval-compare.cli.js"`.
  - `.gitignore` — Agrega `.evals/`.

### 1. Configuración (`src/config/env.schema.ts` y `app-config.service.ts`)

```ts
// Campos nuevos en envSchema:
LANGSMITH_TRACING: z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return false;
    if (typeof value === 'boolean') return value;
    const normalized = value.trim().toLowerCase();
    if (normalized === '' || normalized === 'false') return false;
    if (normalized === 'true') return true;
    ctx.addIssue({
      code: 'custom',
      message: 'LANGSMITH_TRACING must be "true" or "false"',
    });
    return z.NEVER;
  }),
LANGSMITH_API_KEY: z.string().trim().default(''),
LANGSMITH_PROJECT: z.string().trim().min(1).default('feltlist-agent-evals'),
LANGSMITH_ENDPOINT: z
  .string()
  .trim()
  .default('')
  .refine(
    (value) => {
      if (value.length === 0) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'LANGSMITH_ENDPOINT must be a valid http(s) URL' },
  ),
```

Reglas nuevas en `superRefine`:
- `if (env.LANGSMITH_TRACING && env.LANGSMITH_API_KEY.length === 0)` → issue en `['LANGSMITH_API_KEY']`: `'LANGSMITH_API_KEY is required when LANGSMITH_TRACING is enabled'`.
- `if (env.NODE_ENV === 'production' && env.LANGSMITH_TRACING)` → issue en `['LANGSMITH_TRACING']`: `'LANGSMITH_TRACING must be disabled when NODE_ENV is production'`.

Getters nuevos en `AppConfigService`:
```ts
get langsmithTracing(): boolean;
get langsmithApiKey(): string;
get langsmithProject(): string;
get langsmithEndpoint(): string | undefined; // undefined cuando el string es ''
```

### 2. Extensión de `PlaylistGraphRunOptions` (`src/agent/playlist.graph.ts`)

```ts
import type { RunnableConfig } from '@langchain/core/runnables';

export interface PlaylistGraphRunOptions {
  signal?: AbortSignal;
  callbacks?: RunnableConfig['callbacks'];
  tags?: string[];
  metadata?: Record<string, unknown>;
  runName?: string;
}
```

En `PlaylistGraphRunner.run(prompt, options)`:
- Construye un objeto `invokeOptions` únicamente con las claves presentes (`signal`, `callbacks`, `tags`, `metadata`, `runName`).
- Si ninguna clave está definida, llama `this.graph.invoke(input, undefined)` (comportamiento 100% idéntico al actual).

### 3. Tipos y dataset sintético (`src/evals/eval.types.ts` y `src/evals/dataset.ts`)

```ts
export const EVALUATOR_NAMES = [
  'constraintCompliance',
  'resolutionRate',
  'noDuplicates',
  'previewCoverage',
  'llmBudget',
] as const;

export type EvaluatorName = (typeof EVALUATOR_NAMES)[number];
export type EvalLanguage = 'es' | 'en';

export interface PlaylistEvalExpected {
  targetDurationSec?: number;
  targetTrackCount?: number;
  defaultTrackRange?: boolean;
  allowExplicit?: boolean;
  excludedArtists?: readonly string[];
  seedArtists?: readonly string[];
}

export interface PlaylistEvalCase {
  id: string;
  description: string;
  prompt: string;
  language: EvalLanguage;
  moodTags: readonly string[];
  expected: PlaylistEvalExpected;
}

export interface EvaluatorScore {
  score: number; // [0, 1], redondeado a 4 decimales
  passed: boolean;
  details: string;
}

export type CaseEvaluatorScores = Record<EvaluatorName, EvaluatorScore>;

export interface EvalCaseResult {
  caseId: string;
  prompt: string;
  language: EvalLanguage;
  status: 'ok' | 'error';
  errorCode?: string;
  errorMessage?: string;
  latencyMs: number;
  metrics: {
    llmCalls: number;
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

export type EvaluatorSummaryScores = Record<EvaluatorName, number>;

export interface EvalRunReport {
  schemaVersion: 1;
  runId: string;
  timestamp: string; // ISO-8601
  datasetVersion: string;
  model: string;
  tag?: string;
  tracingEnabled: boolean;
  langsmithProject?: string;
  caseCount: number;
  successCount: number;
  errorCount: number;
  totalLlmCalls: number;
  averageScores: EvaluatorSummaryScores;
  overallScore: number;
  cases: EvalCaseResult[];
}
```

Dataset versionado (`src/evals/dataset.ts`):
- `export const EVAL_DATASET_VERSION = '1.0.0';`
- `export const PLAYLIST_EVAL_DATASET: readonly PlaylistEvalCase[]` — 6 casos sintéticos:
  1. `duration-30min-focus-en` (`targetDurationSec: 1800`, `language: 'en'`)
  2. `count-8-rock-es` (`targetTrackCount: 8`, `language: 'es'`)
  3. `both-10-tracks-35min-en` (`targetTrackCount: 10, targetDurationSec: 2100`, `language: 'en'`)
  4. `clean-family-no-excluded-es` (`defaultTrackRange: true, allowExplicit: false, excludedArtists: ['Bad Bunny']`, `language: 'es'`)
  5. `default-rainy-melancholic-es` (`defaultTrackRange: true`, `language: 'es'`)
  6. `seed-artist-discovery-en` (`defaultTrackRange: true, seedArtists: ['Tame Impala']`, `language: 'en'`)
- `export function selectEvalCases(dataset: readonly PlaylistEvalCase[], options?: { caseId?: string; limit?: number }): PlaylistEvalCase[];`
  - Si `caseId` se provee y no existe en `dataset` → lanza `Error` con los IDs disponibles.
  - Si `limit` se provee y no es entero `>= 1` → lanza `Error`.

### 4. Evaluadores deterministas (`src/evals/evaluators.ts`)

```ts
export function evaluateConstraintCompliance(
  evalCase: PlaylistEvalCase,
  playlist: AssembledPlaylist | null,
): EvaluatorScore;

export function evaluateResolutionRate(
  state: Pick<PlaylistGraphStateType, 'proposedTracks' | 'resolvedTracks'> | null,
): EvaluatorScore;

export function evaluateNoDuplicates(
  playlist: Pick<AssembledPlaylist, 'tracks'> | null,
): EvaluatorScore;

export function evaluatePreviewCoverage(
  playlist: Pick<AssembledPlaylist, 'tracks'> | null,
): EvaluatorScore;

export function evaluateLlmBudget(llmCalls: number): EvaluatorScore;

export function evaluatePlaylistCase(
  evalCase: PlaylistEvalCase,
  state: PlaylistGraphStateType | null,
): { scores: CaseEvaluatorScores; overallScore: number };

export function aggregateEvalScores(
  results: readonly Pick<EvalCaseResult, 'scores' | 'overallScore'>[],
): { averageScores: EvaluatorSummaryScores; overallScore: number };
```

Reglas deterministas exactas de cada evaluador (todos redondeados a 4 decimales con `Math.round(v * 10_000) / 10_000`):
1. **`constraintCompliance`:**
   - Si `playlist === null` o `playlist.tracks.length === 0` → `{ score: 0, passed: false, details: 'no_playlist' }`.
   - Evalúa cada sub-regla aplicable según `evalCase.expected`:
     - `targetDurationSec`: `Math.abs(playlist.totalDurationSec - target) <= target * DURATION_TOLERANCE_RATIO`.
     - `targetTrackCount`: `playlist.trackCount === target && playlist.tracks.length === target`.
     - `defaultTrackRange === true`: `playlist.trackCount >= DEFAULT_MIN_TRACKS && playlist.trackCount <= DEFAULT_MAX_TRACKS`.
     - `allowExplicit === false`: `playlist.constraintsApplied.allowExplicit === false && playlist.tracks.every((t) => !t.explicit)`.
     - `excludedArtists` (no vacío): ninguna pista coincide con algún artista excluido (normalizando con `normalizeArtist` + `splitArtistMembers`).
     - `seedArtists` (no vacío): al menos una pista coincide con algún artista semilla (normalizando con `normalizeArtist` + `splitArtistMembers`).
   - `score = totalChecks === 0 ? 1 : passedChecks / totalChecks`; `passed = score === 1`.
2. **`resolutionRate`:**
   - Si `state === null || state.proposedTracks.length === 0` → `{ score: 0, passed: false, details: '0/0' }`.
   - `score = Math.min(1, state.resolvedTracks.length / state.proposedTracks.length)`; `passed = score >= 0.7`.
3. **`noDuplicates`:**
   - Si `playlist === null || playlist.tracks.length === 0` → `{ score: 0, passed: false, details: '0 tracks' }`.
   - `groupTracksByIdentity` agrupa por ISRC normalizado o por la clave de artista, título y variante, incluidos los enlaces transitivos.
   - `score = groups.length / playlist.tracks.length`. Si algún grupo contiene varias pistas, `passed` es falso y `details` muestra los IDs de Deezer de cada grupo repetido.
4. **`previewCoverage`:**
   - Si `playlist === null || playlist.tracks.length === 0` → `{ score: 0, passed: false, details: '0/0' }`.
   - Pista con preview: `track.previewUrl !== null && track.previewUrl.trim().length > 0 && track.previewSource !== 'none'`.
   - `score = withPreview / playlist.tracks.length`; `passed = score >= 0.8`.
5. **`llmBudget`:**
   - `llmCalls === 1` → `{ score: 1, passed: true, details: '1 call (optimal)' }`.
   - `llmCalls === 2` → `{ score: 0.5, passed: true, details: '2 calls (1 retry)' }`.
   - Cualquier otro valor (`<= 0`, `> 2`, no finito) → `{ score: 0, passed: false, details: '<n> calls (out of budget)' }`.
6. **`overallScore`:** promedio aritmético de los 5 evaluadores (redondeado a 4 decimales).

### 5. Runner de evals y comparador (`src/evals/eval-runner.ts` y `src/evals/eval-compare.ts`)

```ts
export const DEFAULT_EVAL_DELAY_MS = 15_000;

export interface EvalGraphExecutor {
  run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>;
}

export interface EvalTracingConfig {
  enabled: boolean;
  projectName: string;
}

export interface EvalTracerFactoryInput {
  projectName: string;
  tags: string[];
  metadata: Record<string, unknown>;
}

export type EvalTracerFactory = (
  input: EvalTracerFactoryInput,
) => NonNullable<PlaylistGraphRunOptions['callbacks']>;

export interface RunPlaylistEvalSuiteOptions {
  cases?: readonly PlaylistEvalCase[];
  caseId?: string;
  limit?: number;
  delayMs?: number;
  model: string;
  tag?: string;
  tracing?: EvalTracingConfig;
  createTracer?: EvalTracerFactory;
  flushCallbacks?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  runId?: string;
}

export function createLangSmithTracer(
  input: EvalTracerFactoryInput,
): NonNullable<PlaylistGraphRunOptions['callbacks']>;

export function runPlaylistEvalSuite(
  executor: EvalGraphExecutor,
  options: RunPlaylistEvalSuiteOptions,
): Promise<EvalRunReport>;
```

Reglas de `runPlaylistEvalSuite`:
- Ejecuta casos seleccionados secuencialmente; entre casos (no tras el último) espera `delayMs` (default `DEFAULT_EVAL_DELAY_MS`, `0` en tests).
- Si `tracing?.enabled === true`: crea callbacks vía `createTracer ?? createLangSmithTracer` con `projectName: tracing.projectName`, `tags: ['feltlist-eval', case.id, options.model, ...(options.tag ? [options.tag] : [])]` y `metadata: { evalRunId, caseId: case.id, model: options.model, tag: options.tag, datasetVersion: EVAL_DATASET_VERSION, synthetic: true }`, y los pasa en `executor.run(evalCase.prompt, { callbacks, tags, metadata, runName: \`eval:${evalCase.id}\` })`.
- Si `tracing?.enabled !== true`: llama `executor.run(evalCase.prompt)` sin `callbacks`.
- Si `executor.run` lanza error: extrae `errorCode` (`error instanceof DomainException ? error.code : error.name`) y `errorMessage`, registra `status: 'error'`, evalúa con `state = null` (todos los evaluadores en `0`) y continúa con el siguiente caso.
- En `finally`, si `tracing?.enabled === true`, llama `(options.flushCallbacks ?? awaitAllCallbacks)()` dentro de `try/catch` para no perder el reporte si LangSmith falla al hacer flush.

Comparador (`src/evals/eval-compare.ts`):
```ts
export interface EvaluatorDelta {
  baseline: number;
  candidate: number;
  delta: number; // candidate - baseline, redondeado a 4 decimales
}

export interface CaseComparison {
  caseId: string;
  baselineStatus: 'ok' | 'error';
  candidateStatus: 'ok' | 'error';
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
}

export interface EvalComparisonReport {
  baseline: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  candidate: Pick<EvalRunReport, 'runId' | 'timestamp' | 'model' | 'tag' | 'datasetVersion'>;
  overall: EvaluatorDelta;
  evaluators: Record<EvaluatorName, EvaluatorDelta>;
  cases: CaseComparison[];
  onlyInBaseline: string[];
  onlyInCandidate: string[];
}

export function parseEvalReport(raw: unknown): EvalRunReport;
export function compareEvalReports(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
): EvalComparisonReport;
export function formatComparisonReport(comparison: EvalComparisonReport): string;
```

### 6. CLIs manuales (`src/evals/eval-playlists.cli.ts` y `src/evals/eval-compare.cli.ts`)

- `parseEvalCliArgs(argv: readonly string[])`: soporta `--case <id>`, `--limit <n>`, `--delay-ms <n>`, `--tag <label>`, `--out <path>`, `--baseline <path>`. Falla con error descriptivo ante flags desconocidos o valores numéricos inválidos.
- `formatEvalSummary(report: EvalRunReport): string`: tabla legible con metadatos, score por evaluador, total de llamadas LLM y estado por caso.
- `eval-playlists.cli.ts` (`main`): arranca `NestFactory.createApplicationContext(AppModule, { logger: false })`, verifica `config.geminiApiKey.length > 0` (si falta, aborta con mensaje claro y `process.exitCode = 1`), corre `runPlaylistEvalSuite`, escribe el JSON en `--out` o `.evals/eval-<timestamp>-<runId>.json`, imprime `formatEvalSummary`, y si se pasó `--baseline <path>` también imprime `formatComparisonReport`.
- `eval-compare.cli.ts` (`main`): lee y valida ambos archivos JSON con `parseEvalReport`, ejecuta `compareEvalReports` e imprime `formatComparisonReport`.

### Códigos de error

No se agregan nuevos códigos a `ERROR_CODES` de la API HTTP. Los fallos de configuración y argumentos CLI lanzan `Error` estándar con mensajes claros y `process.exitCode = 1` en los CLIs.

## Pruebas

Todas las pruebas son 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado en `afterEach(() => vi.restoreAllMocks())`, sin llamadas reales a Gemini, Deezer, iTunes ni LangSmith.

### 1. Configuración (`src/config/env.schema.spec.ts` — CA-3)
- Verifica defaults seguros cuando se omiten variables `LANGSMITH_*` (`LANGSMITH_TRACING: false`, `LANGSMITH_API_KEY: ''`, `LANGSMITH_PROJECT: 'feltlist-agent-evals'`, `LANGSMITH_ENDPOINT: ''`).
- Verifica parseo válido con `LANGSMITH_TRACING='true'`, `LANGSMITH_API_KEY='ls_test'`, `LANGSMITH_PROJECT='custom'`, `LANGSMITH_ENDPOINT='https://eu.api.smith.langchain.com'` en `development`/`test`.
- Verifica fail-fast cuando `LANGSMITH_TRACING='true'` sin `LANGSMITH_API_KEY`.
- Verifica fail-fast cuando `NODE_ENV='production'` y `LANGSMITH_TRACING='true'`.
- Verifica fail-fast con `LANGSMITH_TRACING='yes'` o `LANGSMITH_ENDPOINT='not-a-url'`.
- Verifica nuevos getters en `AppConfigService` (`langsmithTracing`, `langsmithApiKey`, `langsmithProject`, `langsmithEndpoint` devolviendo `undefined` cuando está vacío).

### 2. Dataset y evaluadores deterministas (`src/evals/evaluators.spec.ts` — CA-1, CA-4)
- Verifica integridad del dataset `PLAYLIST_EVAL_DATASET`: 6 casos, IDs únicos, prompts no vacíos, cobertura de `es`/`en`, duración, cantidad, ambas, `allowExplicit: false`, `excludedArtists` y `seedArtists`; pruebas de `selectEvalCases` (`caseId` válido/inexistente, `limit` válido/inválido).
- `evaluateConstraintCompliance`: cumple todas (1.0), fallo parcial (fracción exacta), tolerancia `±5%` en bordes exactos (`+5%`, `-5%`, `+6%`), `allowExplicit: false` con track explícito (fallo), `excludedArtists` con feat./normalización, `seedArtists` presente/ausente, `defaultTrackRange` (`10`, `15`, `9`, `16`), `playlist: null` (`0`).
- `evaluateResolutionRate`: 100%, parcial, cap en 1.0 si `resolved > proposed`, `0` cuando `proposed === 0` o `state === null`.
- `evaluateNoDuplicates`: sin duplicados (1.0), duplicados por ISRC (case-insensitive), duplicados por fallback key (`artist + title`), lista vacía (`0`).
- `evaluatePreviewCoverage`: cobertura completa, parcial (mezcla Deezer/iTunes/`none`), lista vacía (`0`).
- `evaluateLlmBudget`: `1` → `1.0`, `2` → `0.5`, `0` → `0`, `3` → `0`.
- `evaluatePlaylistCase` y `aggregateEvalScores` + verificación de tipos con `expectTypeOf`.

### 3. Runner, trazas opcionales y comparador (`src/evals/eval-runner.spec.ts` y `src/agent/playlist.graph.spec.ts` — CA-1, CA-2, CA-3, CA-4)
- `src/agent/playlist.graph.spec.ts`: `PlaylistGraphRunner.run` mantiene comportamiento idéntico sin opciones de trazabilidad y reenvía `callbacks`, `tags`, `metadata` y `runName` cuando se pasan explícitamente.
- `runPlaylistEvalSuite` sin tracing (`tracing.enabled: false`): ejecuta casos secuencialmente, llama `sleep` entre casos (`n - 1` veces), no invoca `createTracer` ni `flushCallbacks`, calcula `averageScores`, `overallScore` y `totalLlmCalls`.
- `runPlaylistEvalSuite` con tracing (`tracing.enabled: true`): invoca `createTracer` por caso con `projectName`, `tags` y `metadata.synthetic === true`, pasa `callbacks` y `runName` al ejecutor, y llama `flushCallbacks` al terminar (tolerando rechazo en flush sin perder el reporte).
- Aislamiento de fallos por caso: cuando un caso lanza `DomainException('INSUFFICIENT_TRACKS', ..., 422)` o `Error` de red, registra `status: 'error'`, `errorCode`, scores en `0` y ejecuta los casos restantes.
- `parseEvalReport`, `compareEvalReports` y `formatComparisonReport`: deltas positivos/negativos/cero, casos solo en baseline o solo en candidate, y error claro ante JSON con esquema inválido.

### 4. CLIs y barrel (`src/evals/eval-cli.spec.ts` — CA-1, CA-2, CA-3)
- `parseEvalCliArgs`: defaults, combinación de `--case`, `--limit`, `--delay-ms`, `--tag`, `--out`, `--baseline`, y rechazo de flags desconocidos o valores inválidos.
- `parseCompareCliArgs`: 2 rutas válidas vs argumentos faltantes.
- `formatEvalSummary`: incluye modelo, versión del dataset, scores de los 5 evaluadores, llamadas LLM y errores por caso.
- Barrel `src/evals/index.ts`: verifica exportaciones en runtime y tipos con `expectTypeOf`.

### 5. E2E (`test/*.e2e-spec.ts`)
- Se ejecuta `pnpm test:e2e` sin variables `LANGSMITH_*` para confirmar cero regresiones en `AppModule` y endpoints existentes (CA-3).
