# Métricas — 022-api-contract-and-openapi

## Tareas

| Tarea | Issue(s) | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | --- | :-: | --- | --- |
| T1 | #106 | Codex `gpt-6.3-astra` (medium) | 0 | ninguno | Tester `gemini-helium` (high), Evaluador `gemini-4-neon` (medium). `pnpm openapi:export` ejecutado. |
| T2 | #110 | Antigravity `gemini-4-neon` (medium) | 0 | Codex `gpt-6.3-astra` (medium) sin cuota → `gemini-4-neon` (medium); Tester → `gemini-4-neon` (medium) | Tester `gemini-helium` (high) + `gemini-4-neon` (medium) para 8 fixtures existentes con `retryOutcome`, Evaluador `gemini-4-neon` (medium). `pnpm openapi:export` ejecutado. |
| T3 | #102 | Antigravity `gemini-4-neon` (medium) | 0 | Codex en límite de uso → `gemini-4-neon` (medium) | Tester `gemini-helium` (high) actualizó 11 archivos (incluyendo fixtures con `fulfillment`), Evaluador `gemini-4-neon` (medium). `pnpm openapi:export` ejecutado. |
| T4 | #116, #117 | Antigravity `gemini-4-neon` (medium) | 0 | Codex en límite de uso → `gemini-4-neon` (medium) | Tester `gemini-4-neon` (medium) + 1 ajuste de 2 tests (`swagger/apiParameters` y tipado `vi.fn`), Evaluador `gemini-4-neon` (medium). `pnpm openapi:export` ejecutado. Validador offline sin dependencias nuevas. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | | 0 | 0 | |
| Rama | `claude-sonnet-5-5` (`low`) | 3 | 0 | #1 falso positivo confirmado (`class-validator` usa `validator.isLength` en puntos de código Unicode, probado en E2E con emojis `😀`), #2 dependía de #1, #3 `docs/evaluacion-mvp.md` sin trackear no incluido en PR; 0 hallazgos accionables en Gate 2. |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | ninguna | — |
| T2 | ninguna | — |
| T3 | ninguna | — |
| T4 | ninguna | — |
