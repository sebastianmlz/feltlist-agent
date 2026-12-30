# Requirements — 029-mood-relevance-rubric

## Objetivo

Incorporar una rúbrica versionada de revisión humana de relevancia musical (ánimo, actividad y coherencia) en `src/evals/` para cubrir el issue `#120`. Permite evaluar y comparar playlists que comparten métricas estructurales idénticas (`overallScore` técnico en `[0, 1]`) pero difieren en ajuste real al ánimo pedido, guardando y reportando los resultados humanos por separado del promedio técnico y sin realizar llamadas adicionales a Gemini.

## Alcance

- **Incluye:**
  - Definición estructurada y versionada de la rúbrica humana (`MOOD_RELEVANCE_RUBRIC_VERSION = '1.0.0'`) con 3 dimensiones (`moodFit`, `activityFit`, `coherence`), escala discreta de enteros `1..5` y anclas explícitas por nivel.
  - Ejemplos sintéticos de calibración (`MOOD_RELEVANCE_SYNTHETIC_EXAMPLES`) vinculados a `EVAL_DATASET_VERSION` (`1.0.0`) que cubren ánimo, actividad y coherencia, incluyendo un par contrastado para un mismo prompt con métricas estructurales idénticas (`1.0000`) y relevancia humana marcadamente distinta.
  - Contrato JSON separado (`HumanReviewReport`, `schemaVersion: 1`) validado con Zod (`parseHumanReviewReport`) y agregación determinista (`summarizeHumanReviewReport`) que calcula promedios en escala `1..5` y detecta desacuerdos entre revisores sin tocar `EVALUATOR_NAMES` ni `EvalRunReport.overallScore`.
  - Comparación lado a lado (`compareHumanReviewReports`, `compareTechnicalAndHumanReports` y `formatSideBySideComparisonReport`) que contrasta dos corridas mostrando deltas técnicos y deltas humanos por separado, valida el vínculo (`evalRunId` y `datasetVersion`), detecta casos con empate estructural y divergencia de relevancia, e integra flags opcionales `--baseline-human` y `--candidate-human` en `pnpm eval:compare`.
  - Documentación completa en `docs/mood-relevance-rubric.md` (criterios, escala, ejemplos sintéticos, política de desacuerdos, versión del dataset y flujo de uso) enlazada desde `README.md`.
- **No incluye (para después):**
  - Juez automático LLM-as-a-judge (gastaría llamadas a Gemini; explícitamente excluido por `#120`).
  - Persistencia en base de datos o interfaz web para cargar revisiones humanas.
  - Cambios en los 5 evaluadores técnicos existentes (`EVALUATOR_NAMES`), en `EvalRunReport` o en el contrato HTTP público (`POST /playlists/generate`, DTOs, `openapi/openapi.json`).
  - Llamadas reales a Gemini, Deezer, iTunes o LangSmith en tests.

## Criterios de aceptación

- **CA-1 (Rúbrica humana y ejemplos sintéticos de ánimo, actividad y coherencia):** Dada la rúbrica exportada en `src/evals/mood-rubric.ts` (`MOOD_RELEVANCE_RUBRIC`, `MOOD_RELEVANCE_RUBRIC_VERSION`) y sus ejemplos sintéticos (`MOOD_RELEVANCE_SYNTHETIC_EXAMPLES`), cuando se inspeccionan sus definiciones, entonces:
  - existen exactamente las 3 dimensiones (`moodFit`, `activityFit`, `coherence`) con escala entera `1..5` y anclas descriptivas no vacías para los 5 niveles de cada dimensión;
  - existen ejemplos sintéticos versionados contra `EVAL_DATASET_VERSION` que cubren ánimo, actividad y coherencia en escenarios de relevancia alta, media/parcial y baja, incluyendo un par explícito para un mismo caso con métricas estructurales idénticas y relevancia humana diferente;
  - la documentación en `docs/mood-relevance-rubric.md` describe los criterios, anclas, ejemplos sintéticos, reglas de desacuerdo y las versiones vigentes del dataset y de la rúbrica.
- **CA-2 (Separación del promedio técnico y cero llamadas adicionales a Gemini):** Dado un `EvalRunReport` técnico existente y un `HumanReviewReport` independiente (`schemaVersion: 1`), cuando se valida, resume o compara la revisión humana:
  - los 5 evaluadores técnicos (`EVALUATOR_NAMES`) y `EvalRunReport.overallScore` permanecen inalterados y nunca se mezclan en un promedio único con los puntajes humanos (`1..5`);
  - el artefacto `HumanReviewReport` se almacena y parsea por separado del reporte técnico (`eval-*.json`), referenciándolo mediante `evalRunId`, `datasetVersion` y `caseId` (y opcionalmente `caseFingerprint`);
  - ninguna función de rúbrica, resumen o comparación invoca a `LlmProvider`, `PlaylistGraphRunner` ni red externa (`0` llamadas adicionales a Gemini).
- **CA-3 (Comparación de dos listas con idénticas métricas estructurales y relevancia diferente):** Dadas dos corridas generadas con dobles locales deterministas (`runPlaylistEvalSuite` + `createTrackingLlmProvider`) para un mismo caso donde ambas listas obtienen métricas estructurales idénticas (`1.0000` en los 5 evaluadores técnicos y `overallScore: 1`, `llmCalls: 1`) pero relevancia humana distinta (p. ej. playlist acorde al ánimo vs. playlist ajena al ánimo), cuando se ejecuta `compareTechnicalAndHumanReports`:
  - la sección técnica reporta deltas `0` (`1.0000 -> 1.0000 (+0.0000)`);
  - la sección humana reporta los deltas por dimensión (`moodFit`, `activityFit`, `coherence`) y en `overallHumanScore` por separado;
  - el caso se identifica explícitamente en `structuralTieRelevanceDiffCaseIds` y aparece destacado en `formatSideBySideComparisonReport`;
  - el contador de llamadas a Gemini del proveedor instrumentado permanece en el total original sin incremento al resumir o comparar la revisión humana.
- **CA-4 (Registro y detección de desacuerdos entre revisores):** Dado un `HumanReviewReport` con múltiples revisiones humanas para un mismo `caseId` (distintos `reviewerId`), cuando `summarizeHumanReviewReport` agrega los puntajes:
  - calcula el promedio por dimensión y `overallHumanScore` (redondeados a 4 decimales en `[1, 5]`) por caso y global;
  - detecta un desacuerdo en cada par `(caseId, dimension)` cuya dispersión `max - min` sea `>= disagreementThreshold` (por defecto `2` en escala `1..5`), reportando `min`, `max`, `spread`, `reviewerScores` y preservando `disagreementNote` cuando se haya documentado;
  - cuando todos los revisores coinciden o difieren en menos del umbral, marca `hasDisagreement: false` y `disagreementCount: 0`.
- **CA-5 (Compatibilidad de versiones, advertencias e integración CLI `eval:compare`):** Dados reportes técnicos y humanos comparados vía `compareHumanReviewReports`, `compareTechnicalAndHumanReports` o `pnpm eval:compare`:
  - se emiten advertencias estructuradas ante `datasetVersion` distinta entre baseline y candidate (`dataset_version_mismatch`), `rubricVersion` distinta (`rubric_version_mismatch`), desacople entre reporte humano y técnico (`eval_run_id_mismatch`, `human_dataset_version_mismatch`), casos modificados o no verificables por `caseFingerprint` (`case_definition_changed`, `missing_fingerprint`, `missing_fingerprint_version_mismatch`) y ausencia de casos comunes o compatibles (`no_common_cases`, `no_compatible_cases`);
  - los casos incompatibles quedan excluidos del promedio humano por defecto y solo se incluyen con `{ includeIncompatible: true }` (`--include-incompatible`);
  - `eval-compare.cli.ts` mantiene 100% de compatibilidad con `pnpm eval:compare <baseline.json> <candidate.json> [--include-incompatible]` y acepta opcionalmente el par `--baseline-human <path> --candidate-human <path>` para imprimir la comparación lado a lado.

## Casos límite y errores

- **Entradas inválidas en `parseHumanReviewReport`:** puntajes fuera de `1..5` o decimales, dimensiones faltantes o desconocidas, `rationale` vacío/en blanco, `schemaVersion !== 1`, `reviewedAt` sin formato ISO-8601 con offset, `caseFingerprint` distinto de 64 hex minúsculas, o entradas duplicadas para el mismo par `(caseId, reviewerId)` deben fallar con `Error` descriptivo de Zod.
- **Umbral de desacuerdo inválido:** `disagreementThreshold` debe ser un entero en `[1, 4]`; valores fuera de rango o no enteros deben lanzar `Error` claro.
- **Flags humanos incompletos en `eval-compare.cli.ts`:** pasar solo `--baseline-human` sin `--candidate-human` (o viceversa), o pasar valores vacíos/faltantes, debe fallar rápido con mensaje de uso claro y `process.exitCode = 1`.
- **Reportes humanos sin casos comunes o con `reviews: []`:** `parseHumanReviewReport` exige al menos 1 revisión en `reviews` (`min(1)`), mientras que si dos reportes válidos no comparten `caseId`s (o ninguno es compatible sin `includeIncompatible`), la comparación emite la advertencia correspondiente, devuelve deltas en `0` en el objeto y omite promedios agregados vacíos en el formato de texto.
- **Reportes técnicos v1 heredados sin `caseFingerprint`:** si un reporte humano o técnico carece de `caseFingerprint`, se aplica la misma clasificación `compatible` / `unverified` que `026-evals-reliability-and-parity` sin romper la lectura.
