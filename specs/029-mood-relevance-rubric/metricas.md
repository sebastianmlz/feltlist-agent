# Métricas — 029-mood-relevance-rubric

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Neon medium (Codex sin cuota) | 0 | ninguno | lint/typecheck/unit ok (52/1216); e2e 7/8 ok (`combined-fit-event-loop` 250–279ms aislado vs 200ms en Windows) |
| T2 | Neon medium (Codex sin cuota) | 0 | Tester a Neon medium (TS2322 en test) | lint/typecheck/unit ok (53/1228); e2e 7/8 ok en paralelo y `combined-fit-event-loop` 2/2 aislado (719ms) |
| T3 | Neon medium (Codex sin cuota) | 0 | ninguno | lint/typecheck/unit ok (53/1229); e2e 7/8 ok (`combined-fit-event-loop` 544ms en suite, 304ms aislado vs 200ms en Windows) |
| T4 | Neon medium (Codex sin cuota) | 0 | ninguno | lint/typecheck/unit ok (53/1232); e2e 7/8 ok (`combined-fit-event-loop` 618ms en suite, 265ms aislado vs 200ms en Windows) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida (ahorro de cuota) | 0 | 0 | 1 sola auditoría al final de la rama |
| Rama | Claude Sonnet 5.5 (low) | 3 | 1 | Hallazgo #2 tomado en T4 (`collectLinkageWarnings` caseId/caseFingerprint) |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
