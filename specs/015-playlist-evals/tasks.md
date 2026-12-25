# Tasks — 015-playlist-evals

- Issue: #70
- Rama: feat/015-playlist-evals

## Tareas

- [x] **T1 — Add optional LangSmith env config with privacy guards**
  - `cubre:` CA-3
  - `archivos:` `src/config/env.schema.ts`, `src/config/app-config.service.ts`, `src/config/env.schema.spec.ts`, `.env.example`
  - `complejidad:` baja
  - Qué cambia y por qué: agrega y valida `LANGSMITH_TRACING` (default `false`), `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT` (default `feltlist-agent-evals`) y `LANGSMITH_ENDPOINT` en Zod (`env.schema.ts`), expone getters tipados en `AppConfigService`, bloquea `LANGSMITH_TRACING=true` sin API key o en `NODE_ENV=production`, documenta las variables en `.env.example` y verifica retrocompatibilidad sin variables en `env.schema.spec.ts`.

- [x] **T2 — Add versioned synthetic dataset and deterministic playlist evaluators**
  - `cubre:` CA-1, CA-4
  - `archivos:` `src/evals/eval.types.ts`, `src/evals/dataset.ts`, `src/evals/evaluators.ts`, `src/evals/evaluators.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: define los tipos de evaluación, el dataset sintético versionado de 6 casos (`PLAYLIST_EVAL_DATASET` + `selectEvalCases`) y los 5 evaluadores deterministas puros (`constraintCompliance`, `resolutionRate`, `noDuplicates`, `previewCoverage`, `llmBudget`) más agregación de scores, cubiertos por tests unitarios 100% offline.

- [ ] **T3 — Implement eval runner with optional LangSmith tracing and report comparator**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/playlist.graph.ts`, `src/agent/playlist.graph.spec.ts`, `src/evals/eval-runner.ts`, `src/evals/eval-compare.ts`, `src/evals/eval-runner.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: extiende `PlaylistGraphRunOptions` para reenviar opcionalmente `callbacks`, `tags`, `metadata` y `runName` (sin alterar corridas normales), implementa `runPlaylistEvalSuite` (secuencial, pacing configurable, aislamiento de errores por caso, `LangChainTracer` opcional solo para evals y flush de callbacks) e implementa `parseEvalReport`, `compareEvalReports` y `formatComparisonReport` con pruebas unitarias offline.

- [ ] **T4 — Add manual eval and compare CLIs, barrel exports and npm scripts**
  - `cubre:` CA-1, CA-2, CA-3
  - `archivos:` `src/evals/eval-playlists.cli.ts`, `src/evals/eval-compare.cli.ts`, `src/evals/index.ts`, `src/evals/eval-cli.spec.ts`, `package.json`, `.gitignore`
  - `complejidad:` baja
  - Qué cambia y por qué: agrega los CLIs manuales compilables vía `nest build && node dist/evals/...` (`eval:playlists` y `eval:compare`), el barrel `src/evals/index.ts`, `.evals/` en `.gitignore` y pruebas unitarias offline de parsing de flags, formateo de resúmenes y exportaciones.
