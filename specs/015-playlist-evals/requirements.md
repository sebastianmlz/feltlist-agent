# Requirements — 015-playlist-evals

## Objetivo

Medir de forma reproducible la calidad real de las playlists generadas por el grafo LangGraph (`PlaylistGraphRunner`) frente a prompts sintéticos versionados, con evaluadores deterministas offline, comparación entre corridas tras cambiar prompts o modelo, y trazabilidad opcional en LangSmith apagada por defecto.

## Alcance

- **Incluye:**
  - Configuración opcional de LangSmith validada con Zod en `src/config/` (`LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_ENDPOINT`), apagada por defecto y bloqueada en `NODE_ENV=production`.
  - Extensión retrocompatible de `PlaylistGraphRunOptions` para aceptar `callbacks`, `tags`, `metadata` y `runName` únicamente cuando el llamador (el runner de evals) los provee.
  - Dataset sintético pequeño y versionado (`6` casos) en `src/evals/` cubriendo duración, cantidad exacta, duración + cantidad, `allowExplicit: false` + artista excluido, rango por defecto (`10–15`) en español y artista semilla / descubrimiento en inglés.
  - 5 evaluadores deterministas puros (`constraintCompliance`, `resolutionRate`, `noDuplicates`, `previewCoverage`, `llmBudget`) con pruebas unitarias 100% offline.
  - Runner de evals secuencial pensado para el tier gratuito de Gemini (~20 RPD / ~5 RPM) con pausa configurable entre casos (default `15000 ms`), filtros `--case <id>` / `--limit <n>`, guardado de reporte JSON local en `.evals/` (ignorado por Git) y trazas opcionales a LangSmith vía `@langchain/core` (`LangChainTracer`) solo sobre prompts sintéticos.
  - Comparador determinista de dos corridas (`pnpm eval:compare` y flag `--baseline <ruta>`) que reporta deltas por evaluador y por caso al cambiar prompts o modelo.
  - Comandos manuales en `package.json` (`pnpm eval:playlists` y `pnpm eval:compare`), nunca ejecutados en CI.
- **No incluye (para después):**
  - Evaluadores basados en LLM-as-a-judge (gastarían cuota del tier gratuito de Gemini).
  - Ejecución automática de evals en GitHub Actions CI.
  - Envío de prompts reales de usuarios finales a LangSmith ni trazabilidad en endpoints HTTP.
  - Dependencia nueva del paquete `langsmith` en `package.json` (se usa `@langchain/core/tracers/tracer_langchain` ya instalado).

## Criterios de aceptación

- **CA-1:** Dado el dataset sintético versionado en `src/evals/`, cuando se ejecuta un único comando manual (`pnpm eval:playlists`), entonces corre los casos seleccionados contra el grafo (respetando el pacing configurable para Gemini free tier), imprime una tabla/resumen con el score por evaluador (`constraintCompliance`, `resolutionRate`, `noDuplicates`, `previewCoverage`, `llmBudget`) y el promedio general, y persiste el reporte JSON en `.evals/`.
- **CA-2:** Dados dos reportes JSON generados antes y después de cambiar un prompt o el modelo (`GEMINI_MODEL`), cuando se ejecuta `pnpm eval:compare <baseline.json> <candidate.json>` (o `pnpm eval:playlists --baseline <baseline.json>`), entonces muestra los metadatos de ambas corridas (`model`, `tag`, `datasetVersion`, `timestamp`) y los deltas exactos por evaluador y por caso; además, si `LANGSMITH_TRACING=true`, las trazas enviadas a LangSmith incluyen `tags` y `metadata` (`evalRunId`, `caseId`, `model`, `tag`) para compararlas también en la UI de LangSmith.
- **CA-3:** Dado un entorno sin ninguna variable `LANGSMITH_*` configurada (o con `LANGSMITH_TRACING=false`), cuando arranca la app (`AppModule`), corre `PlaylistGraphRunner` o se ejecutan los tests unitarios/E2E y los evals locales, entonces el comportamiento es idéntico al actual, no se adjunta ningún tracer y no se realiza ninguna llamada a LangSmith. Además, en `NODE_ENV=production` se impide habilitar `LANGSMITH_TRACING=true` y ningún endpoint HTTP adjunta trazas de usuarios.
- **CA-4:** Dados los 5 evaluadores deterministas, el dataset, el runner (con grafo/tracer fake) y el comparador, cuando se ejecuta `pnpm test`, entonces todos están cubiertos por tests unitarios 100% offline sin llamadas reales a Gemini, Deezer, iTunes ni LangSmith.

## Casos límite y errores

- **`LANGSMITH_TRACING=true` sin `LANGSMITH_API_KEY`:** `parseEnv` falla al arranque con mensaje claro mencionando `LANGSMITH_API_KEY`.
- **`LANGSMITH_TRACING=true` con `NODE_ENV=production`:** `parseEnv` falla al arranque con mensaje claro impidiendo enviar tráfico productivo a LangSmith.
- **`LANGSMITH_ENDPOINT` inválido:** si se define con valor no vacío que no es URL `http://` o `https://`, `parseEnv` falla al arranque.
- **`LANGSMITH_TRACING` con valor no booleano** (ej. `'yes'`, `'1'`): `parseEnv` falla al arranque (solo acepta `'true'`, `'false'`, vacío u omitido).
- **Falta `GEMINI_API_KEY` al correr `pnpm eval:playlists`:** aborta de inmediato antes de ejecutar casos con código de salida distinto de `0` y mensaje claro.
- **Fallo en un caso individual durante una corrida real** (`LLM_RATE_LIMITED` / HTTP 429, timeout, `INSUFFICIENT_TRACKS`, error de catálogo): el runner captura el error, marca el caso con `status: 'error'` (registrando código y mensaje), asigna score `0` a los 5 evaluadores para ese caso, continúa con los casos restantes y guarda el reporte JSON normalmente.
- **Filtro `--case <id>` inexistente o `--limit <= 0`:** falla rápido antes de invocar el grafo con mensaje legible de argumentos inválidos.
- **Archivos de comparación inexistentes, JSON corrupto o esquema inválido en `eval:compare`:** falla con error claro y código de salida distinto de `0`.
- **Casos parciales en comparación:** si baseline y candidate tienen subconjuntos distintos de casos, el comparador calcula deltas sobre los casos comunes y señala explícitamente los casos presentes solo en una corrida.
- **Flush de trazas LangSmith:** cuando `LANGSMITH_TRACING=true`, el runner espera el cierre de callbacks (`awaitAllCallbacks()`) antes de cerrar el contexto NestJS y tolera fallos de flush sin perder el reporte JSON local.
