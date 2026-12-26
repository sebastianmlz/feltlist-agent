# Métricas — 021-filtering-and-clean-policy

## Tareas

| Tarea | Issue(s) | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | --- | :-: | --- | --- |
| T1 | #100 | Codex `gpt-6.3-astra` (medium) | 0 | ninguno | Tester: `gemini-helium` (high); Evaluador: `gemini-4-neon` (medium) |
| T2 | #100 | Codex `gpt-6.3-astra` (medium) | 0 | ninguno | Tester: `gemini-helium` (high); Evaluador: `gemini-4-neon` (medium) |
| T3 | #101 | Codex `gpt-6.3-astra` (medium) | 0 | ninguno | Tester: `gemini-helium` (high); Evaluador: `gemini-4-neon` (medium) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | | 0 | 0 | |
| Rama | | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/catalog/track-normalizer.ts`: `stripCredits` exige bloque final para `with` mientras `collectCredits` usa `hasOnlyEditionSuffix`; propuesta: alinear `stripCredits` si se requiere matching con sufijos de edición tras `with`. | No |
| T2 | ninguna | — |
| T3 | ninguna | — |
