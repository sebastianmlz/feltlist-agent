# Tasks — 026-evals-reliability-and-parity

- Issue: #108, #119, #121
- Rama: feat/026-evals-reliability-and-parity

## Tareas

- [ ] **T1 — Contabilizar llamadas Gemini en el límite del proveedor ante fallos de evals (#108)**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/agent/playlist.graph.ts`, `src/evals/eval.types.ts`, `src/evals/evaluators.ts`, `src/evals/eval-runner.ts`, `src/evals/eval-compare.ts`, `src/evals/eval-playlists.cli.ts`, `src/evals/evaluators.spec.ts`, `src/evals/eval-runner.spec.ts`, `src/evals/eval-cli.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: instrumenta `PlaylistGraphRunner` con `AsyncLocalStorage` en el límite de `LlmProvider.generateStructured` (`tracksLlmAttempts = true`, `onLlmAttempt`) para contar intentos reales incluso cuando el grafo lanza; distingue `null` (desconocido) de `0` en `metrics.llmCalls`, `totalLlmCalls`, `unknownLlmCallsCount`, `evaluateLlmBudget` y `formatEvalSummary`, actualizando `evalReportSchema` con compatibilidad retroactiva.

- [ ] **T2 — Compartir plazo global (`deadlineAtMs` + `AbortSignal` / `REQUEST_TIMEOUT`) entre HTTP y evals (#119)**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/agent/graph-deadline.ts`, `src/agent/index.ts`, `src/playlists/playlists.service.ts`, `src/evals/eval.types.ts`, `src/evals/eval-runner.ts`, `src/evals/eval-compare.ts`, `src/evals/eval-playlists.cli.ts`, `src/evals/eval-runner.spec.ts`, `src/evals/eval-cli.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: extrae `runGraphWithDeadline` compartido entre `PlaylistsService` y `runPlaylistEvalSuite` preservando trazas y desconexión HTTP; registra `deadlineMs: number | null` en `EvalRunReport`, agrega `--deadline-ms` y `--no-deadline` al CLI y añade pruebas de paridad HTTP vs eval con reloj controlado (éxito, `skipped_budget`, `REQUEST_TIMEOUT` y continuación de la suite).

- [ ] **T3 — Huella determinista por caso y detección de definiciones incompatibles en comparación (#121)**
  - `cubre:` CA-5, CA-6
  - `archivos:` `src/evals/dataset.ts`, `src/evals/eval.types.ts`, `src/evals/eval-runner.ts`, `src/evals/eval-compare.ts`, `src/evals/eval-compare.cli.ts`, `src/evals/evaluators.spec.ts`, `src/evals/eval-runner.spec.ts`, `src/evals/eval-cli.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: añade `computeEvalCaseFingerprint` (SHA-256 canónico) en `EvalCaseResult.definitionFingerprint`, actualiza `compareEvalReports` y `formatComparisonReport` para advertir sobre versiones de dataset distintas y casos modificados/no verificables excluyendo incompatibles del promedio por defecto, y expone `--include-incompatible` en `eval-compare.cli.ts`.
