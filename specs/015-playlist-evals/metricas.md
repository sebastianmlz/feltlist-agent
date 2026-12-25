# Métricas — 015-playlist-evals

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | ninguno | .env.example actualizado por orquestador; formato prettier corregido en env.schema.spec.ts |
| T2 | codex gpt-6.3-astra (medium) | 0 | ninguno | 4 archivos nuevos en `src/evals/` pasan Prettier, lint, typecheck, unit y e2e |
| T3 | codex gpt-6.3-astra (medium) | 0 | ninguno | 5 archivos de T3 pasan Prettier, lint, typecheck, unit (735) y e2e (3) |
| T4 | codex gpt-6.3-astra (medium) | 0 | ninguno | 6 archivos de T4 pasan Prettier (LF en package.json), lint, typecheck, unit (746), e2e (3) y build (`dist/evals/*.cli.js`) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | |
| Rama | — | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | `evaluators.ts` usa `trim().toUpperCase()` en ISRC en lugar de `normalizeIsrc` de `track-normalizer.ts` | No (menor, no bloqueante) |
| T3 | `@langchain/core` autoactiva trazas HTTP si `LANGSMITH_TRACING=true` está en el entorno aunque no haya callbacks explícitos; en dev pasarlo solo por comando al correr evals (Engram #303) | No (menor, no bloqueante) |
| T3 | Opcionalmente validar `caseCount === cases.length` en `evalReportSchema` | No (menor, no bloqueante) |
| T4 | `String(error)` en `readEvalReport` | No (menor, no bloqueante) |
| T4 | Flags de texto sin `.trim()` en CLIs | No (menor, no bloqueante) |
