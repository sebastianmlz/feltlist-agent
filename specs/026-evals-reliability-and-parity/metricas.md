# Métricas — 026-evals-reliability-and-parity

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | Tester a gemini-4-neon (medium) por TS18047 en eval-runner.spec.ts:269 | #108 contabilidad de llamadas Gemini en fallos; aprobado |
| T2 | codex gpt-6.3-astra (medium → high) | 1 | ninguno | #119 paridad de plazo global HTTP ↔ evals; rechazo #1 por falta de `void run.catch(() => undefined)` en `graph-deadline.ts`; aprobado |
| T3 | codex gpt-6.3-astra (medium) | 0 | ninguno | #121 huella por caso y advertencias en eval:compare; aprobado (72/74 E2E; fallo ajeno en `combined-fit-event-loop.e2e-spec.ts:259` por CPU) |
| T4 | codex gpt-6.3-astra (medium) | 0 | Tester a gemini-4-neon (medium) por aserciones previas obsoletas en eval-runner.spec.ts:600,942 | Cierre Gate 2 (#1–#5 auditoría de rama); aprobado (1109/1109 unitarios, 73/74 E2E con fallo ajeno en `combined-fit-event-loop.e2e-spec.ts:259` por CPU) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | Opcional según flujo SDD |
| Rama | claude-sonnet-5-5 (low) | 8 | 5 | Tomados #1–#5 en T4 (totalLlmCalls=null, moodTags en fingerprint, llmBudget.passed=false en error, tracker aislado por caso, alinear specs) |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T3 | `src/evals/eval-compare.ts`: mensaje de `dataset_version_mismatch` es genérico → incluir versiones baseline y candidate | no |
| T3 | `test/combined-fit-event-loop.e2e-spec.ts:259`: fallo ajeno a T3 por contención de CPU del host (>200 ms) | no |
| T3 | `docs/evaluacion-mvp.md` aparece untracked en `git status` → excluido del commit de T3 | sí |
