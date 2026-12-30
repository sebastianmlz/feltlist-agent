# Métricas — 029-mood-relevance-rubric

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Neon medium (Codex sin cuota) | 0 | ninguno | lint/typecheck/unit ok (52/1216); e2e 7/8 ok (`combined-fit-event-loop` 250–279ms aislado vs 200ms en Windows) |
| T2 | Neon medium (Codex sin cuota) | 0 | Tester a Neon medium (TS2322 en test) | lint/typecheck/unit ok (53/1228); e2e 7/8 ok en paralelo y `combined-fit-event-loop` 2/2 aislado (719ms) |
| T3 | Neon medium (Codex sin cuota) | 0 | ninguno | lint/typecheck/unit ok (53/1229); e2e 7/8 ok (`combined-fit-event-loop` 544ms en suite, 304ms aislado vs 200ms en Windows) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Sonnet 5.5 Low | 0 | 0 | |
| Rama | Sonnet 5.5 Low | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
