# Design — 029-mood-relevance-rubric

## Contexto heredado (decisiones previas y arquitectura)

Este contexto resume convenciones de `AGENTS.md`, `docs/architecture.md`, `015-playlist-evals` y `026-evals-reliability-and-parity` para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier (`pnpm format:check`), Vitest v4 + SWC.
- **Cero dependencias nuevas:** Zod v4 (`zod ^4.6.7`) ya está instalado y usa `z.int()`, `z.iso.datetime({ offset: true })` y `z.prettifyError(error)` (ver patrón en `src/evals/eval-compare.ts`).
- **Separación de evaluación existente (`src/evals/`):**
  - `EVALUATOR_NAMES` contiene exactamente 5 evaluadores técnicos en `[0, 1]`: `constraintCompliance`, `resolutionRate`, `noDuplicates`, `previewCoverage`, `llmBudget`.
  - `EVAL_DATASET_VERSION = '1.0.0'` y `computeEvalCaseFingerprint` viven en `src/evals/dataset.ts`.
  - `EvalRunReport` (`schemaVersion: 1`) y `compareEvalReports` (`src/evals/eval-compare.ts`) ya soportan `caseFingerprint`, `compatibility` (`'compatible' | 'modified' | 'unverified'`), `includeIncompatible` y advertencias en `snake_case`.
  - El barrel `src/evals/index.ts` re-exporta módulos de librería y **excluye** los entrypoints CLI (`eval-playlists.cli.ts`, `eval-compare.cli.ts`).
- **Reglas de tests:** 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado con `vi.restoreAllMocks()` en `afterEach`. Nunca realizar llamadas reales a Gemini, Deezer, iTunes ni LangSmith.

## Decisiones de diseño

1. **Artefacto y escala separados del promedio técnico:**
   - Los resultados de revisión humana viven en un contrato JSON dedicado (`HumanReviewReport`, `schemaVersion: 1`, guardado aparte de `.evals/eval-*.json`) y usan una escala entera **`1..5`** por dimensión (`moodFit`, `activityFit`, `coherence`), frente a la escala **`[0, 1]`** de los 5 evaluadores técnicos.
   - *Por qué:* Cumple literalmente `#120` ("guardar resultados por separado del promedio técnico sin llamadas adicionales a Gemini"), evita cualquier regresión en `EvalRunReport` y hace visual y estructuralmente imposible confundir validez técnica con relevancia musical.
2. **Soporte nativo para múltiples revisores y detección objetiva de desacuerdos:**
   - `HumanReviewReport.reviews` permite múltiples entradas para un mismo `caseId` siempre que el par `(caseId, reviewerId)` sea único.
   - Un desacuerdo ocurre en `(caseId, dimension)` cuando `max - min >= disagreementThreshold` (default `2` en escala `1..5`, configurable en `[1, 4]`). Cada entrada acepta `disagreementNote?: string` para documentar desacuerdos o criterios de desempate.
   - *Por qué:* Permite medir inter-rater disagreement de forma determinista y auditable sin introducir infraestructura externa.
3. **Comparación lado a lado sin mezclar métricas + detección explícita de empates estructurales:**
   - `compareTechnicalAndHumanReports` compone `compareEvalReports` y `compareHumanReviewReports` lado a lado sin crear un puntaje híbrido.
   - Calcula `structuralTieRelevanceDiffCaseIds`: casos comunes incluidos en ambos promedios donde el delta técnico (`overall.delta` y los 5 evaluadores) es `0` mientras `overallHumanScore.delta !== 0`.
   - *Por qué:* Demuestra y expone directamente el punto ciego descrito en `#120`.
4. **Extensión retrocompatible de `eval:compare` sin scripts extra en `package.json`:**
   - `eval-compare.cli.ts` añade los flags opcionales `--baseline-human <path>` y `--candidate-human <path>` (requeridos siempre en pareja). Si se omiten, el comportamiento de `pnpm eval:compare <baseline.json> <candidate.json> [--include-incompatible]` es idéntico al actual.
   - *Por qué:* Mantiene una sola puerta CLI de comparación y evita proliferación de scripts en `package.json`.

## Contratos e interfaces

### Módulos y archivos

- **Nuevos en `src/evals/`:**
  - `src/evals/mood-rubric.types.ts` — Tipos de rúbrica, ejemplos sintéticos, `HumanReviewReport`, resúmenes, desacuerdos y reportes de comparación humana / lado a lado.
  - `src/evals/mood-rubric.ts` — Constantes `MOOD_RELEVANCE_RUBRIC_VERSION`, `MOOD_RELEVANCE_RUBRIC`, `MOOD_RELEVANCE_SYNTHETIC_EXAMPLES`, `DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD`, esquema Zod `humanReviewReportSchema`, `parseHumanReviewReport` y `summarizeHumanReviewReport`.
  - `src/evals/mood-rubric-compare.ts` — `compareHumanReviewReports`, `compareTechnicalAndHumanReports`, `formatHumanReviewComparisonReport` y `formatSideBySideComparisonReport`.
- **Modificados:**
  - `src/evals/eval-compare.cli.ts` — Añade lectura `readHumanReviewReport`, soporte opcional de `--baseline-human` / `--candidate-human` en `parseCompareCliArgs` y salida lado a lado en `main`.
  - `src/evals/index.ts` — Re-exporta `./mood-rubric.types`, `./mood-rubric` y `./mood-rubric-compare` (sin exportar CLIs).
  - `docs/mood-relevance-rubric.md` — Documentación humana de la rúbrica, anclas `1..5`, ejemplos sintéticos, política de desacuerdos, versión del dataset y guía de uso CLI.
  - `README.md` — Agrega enlace a `docs/mood-relevance-rubric.md` en la sección `Documentation`.
- **Tests:**
  - `src/evals/mood-rubric.spec.ts`
  - `src/evals/mood-rubric-compare.spec.ts`
  - `src/evals/eval-cli.spec.ts` (extensión de casos para `--baseline-human` / `--candidate-human` y barrel).

### 1. Tipos (`src/evals/mood-rubric.types.ts`)

```ts
import type {
  CaseComparisonCompatibility,
  EvalComparisonReport,
  EvaluatorDelta,
} from './eval-compare';
import type { EvalLanguage } from './eval.types';

export const HUMAN_RUBRIC_DIMENSIONS = ['moodFit', 'activityFit', 'coherence'] as const;
export type HumanRubricDimension = (typeof HUMAN_RUBRIC_DIMENSIONS)[number];

export type HumanRubricRating = 1 | 2 | 3 | 4 | 5;
export type HumanDimensionScores = Record<HumanRubricDimension, HumanRubricRating>;
export type HumanDimensionAverages = Record<HumanRubricDimension, number>;

export interface RubricLevelAnchor {
  score: HumanRubricRating;
  label: string;
  description: string;
}

export interface RubricDimensionDefinition {
  id: HumanRubricDimension;
  title: string;
  question: string;
  anchors: readonly [
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
    RubricLevelAnchor,
  ];
}

export interface MoodRelevanceRubricDefinition {
  version: string;
  datasetVersion: string;
  scale: { min: 1; max: 5 };
  disagreementThreshold: number;
  dimensions: Record<HumanRubricDimension, RubricDimensionDefinition>;
}

export interface SyntheticRubricExample {
  id: string;
  datasetVersion: string;
  caseId: string;
  prompt: string;
  language: EvalLanguage;
  variantLabel: 'high-relevance' | 'mixed-relevance' | 'low-relevance';
  pairGroupId?: string;
  playlistTitle: string;
  sampleTracks: readonly string[];
  structuralMetricsSummary: string;
  expectedScores: HumanDimensionScores;
  rationale: string;
}

export interface HumanCaseReview {
  caseId: string;
  caseFingerprint?: string;
  reviewerId: string;
  scores: HumanDimensionScores;
  rationale: string;
  disagreementNote?: string;
}

export interface HumanReviewReport {
  schemaVersion: 1;
  reviewId: string;
  rubricVersion: string;
  datasetVersion: string;
  evalRunId: string;
  reviewedAt: string; // ISO-8601 con offset
  tag?: string;
  notes?: string;
  reviews: HumanCaseReview[];
}

export interface HumanDimensionDisagreement {
  dimension: HumanRubricDimension;
  min: HumanRubricRating;
  max: HumanRubricRating;
  spread: number;
  reviewerScores: Record<string, HumanRubricRating>;
}

export interface HumanCaseSummary {
  caseId: string;
  caseFingerprint?: string;
  reviewCount: number;
  reviewerIds: string[];
  averageDimensions: HumanDimensionAverages;
  overallHumanScore: number; // [1, 5], redondeado a 4 decimales
  hasDisagreement: boolean;
  disagreements: HumanDimensionDisagreement[];
  disagreementNotes: string[];
}

export interface HumanReviewSummary {
  reviewId: string;
  rubricVersion: string;
  datasetVersion: string;
  evalRunId: string;
  reviewedCaseCount: number;
  reviewEntryCount: number;
  reviewerIds: string[];
  disagreementThreshold: number;
  disagreementCount: number;
  averageDimensions: HumanDimensionAverages;
  overallHumanScore: number; // [1, 5], redondeado a 4 decimales
  cases: HumanCaseSummary[];
}

export type HumanComparisonWarningCode =
  | 'dataset_version_mismatch'
  | 'rubric_version_mismatch'
  | 'case_definition_changed'
  | 'missing_fingerprint_version_mismatch'
  | 'missing_fingerprint'
  | 'no_common_cases'
  | 'no_compatible_cases'
  | 'eval_run_id_mismatch'
  | 'human_dataset_version_mismatch';

export interface HumanComparisonWarning {
  code: HumanComparisonWarningCode;
  message: string;
  caseIds?: string[];
}

export interface HumanCaseComparison {
  caseId: string;
  compatibility: CaseComparisonCompatibility;
  includedInAverage: boolean;
  baselineFingerprint?: string;
  candidateFingerprint?: string;
  baselineReviewCount: number;
  candidateReviewCount: number;
  baselineHasDisagreement: boolean;
  candidateHasDisagreement: boolean;
  overallHuman: EvaluatorDelta;
  dimensions: Record<HumanRubricDimension, EvaluatorDelta>;
}

export interface HumanReviewComparisonReport {
  datasetVersionMismatch: boolean;
  rubricVersionMismatch: boolean;
  compatibleCaseCount: number;
  incompatibleCaseIds: string[];
  includedIncompatibleInAverage: boolean;
  warnings: HumanComparisonWarning[];
  baseline: Pick<
    HumanReviewReport,
    'reviewId' | 'reviewedAt' | 'rubricVersion' | 'datasetVersion' | 'evalRunId' | 'tag'
  > & { disagreementCount: number };
  candidate: Pick<
    HumanReviewReport,
    'reviewId' | 'reviewedAt' | 'rubricVersion' | 'datasetVersion' | 'evalRunId' | 'tag'
  > & { disagreementCount: number };
  overallHuman: EvaluatorDelta;
  dimensions: Record<HumanRubricDimension, EvaluatorDelta>;
  cases: HumanCaseComparison[];
  onlyInBaseline: string[];
  onlyInCandidate: string[];
}

export interface SideBySideEvalComparisonReport {
  technical: EvalComparisonReport;
  human: HumanReviewComparisonReport;
  linkageWarnings: HumanComparisonWarning[];
  structuralTieRelevanceDiffCaseIds: string[];
}
```

### 2. Rúbrica, validación y resumen (`src/evals/mood-rubric.ts`)

```ts
export const MOOD_RELEVANCE_RUBRIC_VERSION = '1.0.0';
export const DEFAULT_DISAGREEMENT_SPREAD_THRESHOLD = 2;

export const MOOD_RELEVANCE_RUBRIC: MoodRelevanceRubricDefinition;
export const MOOD_RELEVANCE_SYNTHETIC_EXAMPLES: readonly SyntheticRubricExample[];

export const humanReviewReportSchema: z.ZodType<HumanReviewReport>;

export function parseHumanReviewReport(raw: unknown): HumanReviewReport;

export interface SummarizeHumanReviewOptions {
  disagreementThreshold?: number; // entero en [1, 4], default 2
}

export function summarizeHumanReviewReport(
  report: HumanReviewReport,
  options?: SummarizeHumanReviewOptions,
): HumanReviewSummary;
```

Reglas exactas:
- **`MOOD_RELEVANCE_SYNTHETIC_EXAMPLES`:** incluye al menos 4 ejemplos sintéticos vinculados a `EVAL_DATASET_VERSION` y casos reales de `PLAYLIST_EVAL_DATASET`:
  - Un par contrastado con `pairGroupId: 'focus-30min-structural-tie'` sobre `duration-30min-focus-en`:
    1. `variantLabel: 'high-relevance'` (pistas instrumentales calmas de estudio, scores `5/5/5`)
    2. `variantLabel: 'low-relevance'` (pistas agresivas de club/metal que igual cumplen 30 min exactos, sin duplicados, 100% resolución y previews, scores `1/1/2`)
  - Un ejemplo `variantLabel: 'mixed-relevance'` (p. ej. sobre `both-10-tracks-35min-en` o `default-rainy-melancholic-es`) donde el ánimo coincide parcialmente pero la actividad o la coherencia entre pistas decae (p. ej. `4/2/3`).
  - Un ejemplo en español (p. ej. `clean-family-no-excluded-es` o `default-rainy-melancholic-es`) con coherencia y ánimo altos.
- **`humanReviewReportSchema`:**
  - `schemaVersion: z.literal(1)`
  - `reviewId`, `rubricVersion`, `datasetVersion`, `evalRunId`: `z.string().trim().min(1)`
  - `reviewedAt`: `z.iso.datetime({ offset: true })`
  - `reviews`: `z.array(humanCaseReviewSchema).min(1)` con `.refine(...)` rechazando pares duplicados `(caseId, reviewerId)` y rechazando `caseFingerprint` contradictorios dentro del mismo `caseId` en un mismo reporte.
  - Cada puntaje en `scores`: `z.int().min(1).max(5)` (validado para las 3 claves de `HUMAN_RUBRIC_DIMENSIONS`).
  - `rationale`: `z.string().trim().min(1)`.
- **`summarizeHumanReviewReport`:**
  - Valida `disagreementThreshold` (entero entre `1` y `4`).
  - Agrupa revisiones por `caseId` respetando el orden de primera aparición.
  - Por cada caso calcula `averageDimensions` (media de cada dimensión entre sus revisores, redondeada a 4 decimales), `overallHumanScore` (media de las 3 dimensiones del caso, redondeada a 4 decimales), y detecta `disagreements` para cada dimensión con `max - min >= disagreementThreshold`.
  - Los promedios globales (`averageDimensions` y `overallHumanScore`) promedian sobre los `HumanCaseSummary` (un voto por caso, para que un caso revisado por 3 personas no pese más que uno revisado por 1).

### 3. Comparación humana y lado a lado (`src/evals/mood-rubric-compare.ts`)

```ts
export interface CompareHumanReviewsOptions {
  includeIncompatible?: boolean;
  disagreementThreshold?: number;
}

export function compareHumanReviewReports(
  baseline: HumanReviewReport,
  candidate: HumanReviewReport,
  options?: CompareHumanReviewsOptions,
): HumanReviewComparisonReport;

export function compareTechnicalAndHumanReports(
  baseline: { technical: EvalRunReport; human: HumanReviewReport },
  candidate: { technical: EvalRunReport; human: HumanReviewReport },
  options?: CompareHumanReviewsOptions,
): SideBySideEvalComparisonReport;

export function formatHumanReviewComparisonReport(
  comparison: HumanReviewComparisonReport,
): string;

export function formatSideBySideComparisonReport(
  comparison: SideBySideEvalComparisonReport,
): string;
```

Reglas exactas:
- Clasificación de compatibilidad por `caseId` en `compareHumanReviewReports` (paralela a `eval-compare.ts`):
  - Si ambos casos tienen `caseFingerprint`: `'compatible'` si coinciden, `'modified'` si difieren.
  - Si falta uno o faltan ambos con `datasetVersionMismatch === true`: `'unverified'`.
  - Si faltan ambos con misma `datasetVersion`: `'compatible'`.
- `linkageWarnings` en `compareTechnicalAndHumanReports`:
  - Emite `eval_run_id_mismatch` si `baseline.human.evalRunId !== baseline.technical.runId` o `candidate.human.evalRunId !== candidate.technical.runId`.
  - Emite `human_dataset_version_mismatch` si `baseline.human.datasetVersion !== baseline.technical.datasetVersion` o `candidate.human.datasetVersion !== candidate.technical.datasetVersion`.
- `structuralTieRelevanceDiffCaseIds`:
  - Para cada `caseId` presente e incluido en el promedio tanto en `technical.cases` como en `human.cases`: se incluye si `techCase.overall.delta === 0`, todos los evaluadores de `EVALUATOR_NAMES` tienen `delta === 0`, y `humanCase.overallHuman.delta !== 0`.
- `formatSideBySideComparisonReport`:
  - Imprime dos secciones claramente separadas: `=== Technical Evaluation (0..1) ===` (reutilizando `formatComparisonReport`) y `=== Human Mood Relevance (1..5) ===` (reutilizando `formatHumanReviewComparisonReport`), más `Linkage warnings` (si existen) y `Structural-tie / relevance-divergence cases` (cuando `structuralTieRelevanceDiffCaseIds.length > 0`).

### 4. CLI `eval-compare.cli.ts`

```ts
export function parseCompareCliArgs(argv: readonly string[]): {
  baselinePath: string;
  candidatePath: string;
  includeIncompatible?: boolean;
  baselineHumanPath?: string;
  candidateHumanPath?: string;
};

export function readHumanReviewReport(path: string): HumanReviewReport;
```

- Soporta los flags opcionales `--baseline-human <path>` y `--candidate-human <path>` en cualquier orden junto a las 2 rutas posicionales y el opcional `--include-incompatible`.
- Falla con `Error` claro si solo se pasa uno de los dos flags humanos, si falta el valor o está en blanco, o si aparece un flag desconocido/duplicado.
- En `main()`: si se pasan ambos flags humanos, lee ambos archivos con `readHumanReviewReport`, ejecuta `compareTechnicalAndHumanReports` e imprime `formatSideBySideComparisonReport`; si se omiten, ejecuta el flujo actual sin cambios.

### Códigos de error

No se modifican códigos HTTP (`ERROR_CODES`). Los errores de esquema, argumentos inválidos o lectura de archivos lanzan `Error` estándar con mensajes descriptivos y `process.exitCode = 1` en CLI.

## Pruebas

Todas las pruebas son 100% offline con `globalThis.fetch` bloqueado en `beforeEach` y restaurado con `vi.restoreAllMocks()` en `afterEach`.

- **Unitarios (`src/evals/mood-rubric.spec.ts` — CA-1, CA-2, CA-4):**
  - Verifica `MOOD_RELEVANCE_RUBRIC` (3 dimensiones, escala `1..5`, 5 anclas no vacías por dimensión, `datasetVersion === EVAL_DATASET_VERSION`) y `MOOD_RELEVANCE_SYNTHETIC_EXAMPLES` (cobertura de ánimo/actividad/coherencia, `es`/`en`, par contrastado con `pairGroupId` sobre mismo `caseId` y puntajes distintos).
  - Verifica `parseHumanReviewReport`: acepta reportes válidos (con 1 o varios revisores y con/sin `caseFingerprint`), rechaza `schemaVersion` inválido, puntajes fuera de `1..5` o decimales, `rationale` vacío, `(caseId, reviewerId)` duplicado, `caseFingerprint` conflictivo dentro de un mismo caso o mal formado, y `reviews` vacío.
  - Verifica `summarizeHumanReviewReport`: promedios por caso y globales (sin sesgar por cantidad de revisores por caso), detección de desacuerdos con umbral default `2` y umbral personalizado, `disagreementNote` preservado, y error ante umbral inválido.
  - Verifica consistencia de `docs/mood-relevance-rubric.md` (contiene `EVAL_DATASET_VERSION`, `MOOD_RELEVANCE_RUBRIC_VERSION` y las 3 dimensiones).
- **Unitarios (`src/evals/mood-rubric-compare.spec.ts` — CA-2, CA-3, CA-5):**
  - **Prueba de empate estructural + relevancia divergente con dobles locales:** ejecuta `runPlaylistEvalSuite` con `createTrackingLlmProvider` y dobles locales deterministas para dos listas sobre `duration-30min-focus-en` (ambas logrando `1.0000` en los 5 evaluadores técnicos y `llmCalls: 1`), crea dos `HumanReviewReport` separados (alta vs. baja relevancia), ejecuta `compareTechnicalAndHumanReports` y verifica:
    1. `technical.overall.delta === 0` y los 5 evaluadores técnicos en `1 -> 1 (0)`;
    2. `human.overallHuman.delta !== 0` y deltas negativos/positivos esperados en `moodFit`, `activityFit`, `coherence`;
    3. `structuralTieRelevanceDiffCaseIds` contiene `'duration-30min-focus-en'`;
    4. `formatSideBySideComparisonReport` separa ambas escalas y destaca el caso;
    5. el `LlmProvider` mock no recibe ninguna llamada adicional durante el parseo, resumen ni comparación humana.
  - Verifica compatibilidad de huellas, `dataset_version_mismatch`, `rubric_version_mismatch`, `eval_run_id_mismatch`, `human_dataset_version_mismatch`, exclusión de incompatibles por defecto vs. `includeIncompatible: true`, y cero casos comunes/compatibles.
- **Unitarios CLI y barrel (`src/evals/eval-cli.spec.ts` — CA-2, CA-5):**
  - Verifica `parseCompareCliArgs` con `--baseline-human` y `--candidate-human` (con y sin `--include-incompatible`), rechazo cuando falta uno de los dos flags o su valor, y re-exportación de los nuevos símbolos y tipos en `src/evals/index.ts`.
- **E2E (`test/*.e2e-spec.ts`):**
  - Se ejecuta `pnpm test:e2e` para confirmar cero regresiones en `AppModule`, endpoints HTTP y contrato OpenAPI.
- **Mocks / Fakes:** `EvalGraphExecutor`, `LlmProvider` y `globalThis.fetch` bloqueado; nunca llamadas reales a Gemini, Deezer, iTunes ni LangSmith.
