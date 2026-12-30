# Tasks — 029-mood-relevance-rubric

- Issues: #120
- Rama: feat/029-mood-relevance-rubric

## Tareas

- [x] **T1 — Contrato de rúbrica humana, ejemplos sintéticos, validación Zod y resumen con desacuerdos**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/evals/mood-rubric.types.ts`, `src/evals/mood-rubric.ts`, `src/evals/mood-rubric.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `src/evals/mood-rubric.spec.ts` (100% offline con `globalThis.fetch` bloqueado) cubriendo: (a) estructura de `MOOD_RELEVANCE_RUBRIC` (3 dimensiones, escala `1..5`, 5 anclas no vacías por dimensión, alineado a `EVAL_DATASET_VERSION`) y `MOOD_RELEVANCE_SYNTHETIC_EXAMPLES` (cobertura de ánimo, actividad, coherencia, `es`/`en` y par contrastado en el mismo `caseId` con `pairGroupId`); (b) `parseHumanReviewReport` con casos válidos y rechazos (esquema, puntajes fuera de rango o decimales, `rationale` vacío, `(caseId, reviewerId)` duplicado, `caseFingerprint` conflictivo o inválido, `reviews` vacío); (c) `summarizeHumanReviewReport` (promedios en `[1, 5]` sin sesgo por cantidad de revisores, detección de desacuerdos con umbral default `2` y personalizado, preservación de `disagreementNote` y rechazo de umbral inválido); (d) verificación de tipos con `expectTypeOf`.
    - **Implementador:** implementa `src/evals/mood-rubric.types.ts` y `src/evals/mood-rubric.ts` cumpliendo exactamente los contratos de `design.md`, manteniendo total separación respecto a `EVALUATOR_NAMES` y `EvalRunReport`, sin dependencias nuevas ni llamadas a Gemini.

- [x] **T2 — Comparación lado a lado (estructural vs relevancia humana), integración CLI `eval:compare` y barrel**
  - `cubre:` CA-2, CA-3, CA-5
  - `archivos:` `src/evals/mood-rubric-compare.ts`, `src/evals/mood-rubric-compare.spec.ts`, `src/evals/eval-compare.cli.ts`, `src/evals/eval-cli.spec.ts`, `src/evals/index.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** crea `src/evals/mood-rubric-compare.spec.ts` incluyendo la prueba con dobles locales (`runPlaylistEvalSuite` + `createTrackingLlmProvider`) de dos playlists con idénticas métricas estructurales (`1.0000` en los 5 evaluadores, `llmCalls: 1`) y relevancia humana distinta, verificando delta técnico `0`, deltas humanos por dimensión, detección en `structuralTieRelevanceDiffCaseIds`, formato separado en `formatSideBySideComparisonReport` y cero llamadas adicionales a Gemini; además cubre `dataset_version_mismatch`, `rubric_version_mismatch`, `eval_run_id_mismatch`, `human_dataset_version_mismatch`, `caseFingerprint` (`compatible`/`modified`/`unverified`), `includeIncompatible` y cero casos comunes/compatibles. Extiende `src/evals/eval-cli.spec.ts` con pruebas de `--baseline-human` / `--candidate-human` y las nuevas exportaciones del barrel `src/evals/index.ts`.
    - **Implementador:** implementa `src/evals/mood-rubric-compare.ts`, añade soporte opcional de `--baseline-human` y `--candidate-human` + `readHumanReviewReport` en `src/evals/eval-compare.cli.ts` sin romper el uso previo de `pnpm eval:compare`, y re-exporta los nuevos módulos de librería en `src/evals/index.ts`.

- [x] **T3 — Documentación de la rúbrica, criterios, desacuerdos y versión del dataset**
  - `cubre:` CA-1, CA-4
  - `archivos:` `docs/mood-relevance-rubric.md`, `README.md`, `src/evals/mood-rubric.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade en `src/evals/mood-rubric.spec.ts` una prueba offline que lee `docs/mood-relevance-rubric.md` y verifica que documenta `EVAL_DATASET_VERSION`, `MOOD_RELEVANCE_RUBRIC_VERSION`, las 3 dimensiones (`moodFit`, `activityFit`, `coherence`), la política de desacuerdos y el ejemplo contrastado de empate estructural con relevancia diferente.
    - **Implementador:** redacta `docs/mood-relevance-rubric.md` con criterios, anclas `1..5`, ejemplos sintéticos, reglas de registro y resolución de desacuerdos, versión del dataset y guía de uso de `pnpm eval:compare` con revisiones humanas, y enlaza el documento en `README.md`.

- [x] **T4 — Validar `caseId` y `caseFingerprint` humanos contra el `EvalRunReport` enlazado en `collectLinkageWarnings` (Gate 2 hallazgo #2)**
  - `cubre:` CA-2, CA-5
  - `archivos:` `src/evals/mood-rubric.types.ts`, `src/evals/mood-rubric-compare.ts`, `src/evals/mood-rubric-compare.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Hallazgo #2 de la auditoría de rama: en `collectLinkageWarnings` (invocado por `compareTechnicalAndHumanReports`), validar además por cada `caseId` presente en el reporte humano (baseline y candidate): (a) si el `caseId` humano no existe en `technical.cases`, emitir una advertencia estructurada `human_case_missing_in_technical` (sin romper la comparación); (b) si tanto la revisión humana como el caso técnico tienen `caseFingerprint` definido y difieren, emitir una advertencia estructurada `human_case_fingerprint_mismatch`. Agregar ambos códigos al union `HumanComparisonWarningCode` en `src/evals/mood-rubric.types.ts` y cubrir ambos casos en `src/evals/mood-rubric-compare.spec.ts`.
