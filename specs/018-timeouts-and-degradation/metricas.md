# Métricas — 018-timeouts-and-degradation

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Codex Astra Medium | 0 | ninguno | Evaluador aprobado sin observaciones; E2E tuvo un cierre transitorio de worker en el 1er run y pasó limpio en el 2do |
| T2 | Codex Astra Medium | 0 | Tester escalado a Gemini 4 Neon Medium (fix flushMicrotasks -> vi.waitFor) | Evaluador aprobado; 1 observación menor |
| T3 | Codex Astra Medium | 0 | Tester escalado a Gemini 4 Neon Medium (7 aserciones incompatibles en playlist.graph.spec.ts y agent.module.spec.ts) | Evaluador aprobado sin observaciones; lint, typecheck, 850 unit y 30 E2E en verde |
| T4 | Ninguno (Codex sin cuota; checks ya en verde) | 0 | ninguno | Evaluador aprobado con 1 observación menor; lint, typecheck, 850 unit y 34 E2E (4/4 resilience) en verde |
| T5 | Gemini 4 Neon Medium (Codex sin cuota) | 0 | ninguno | Evaluador aprobado sin observaciones; lint, typecheck, 854 unit y 34 E2E en verde |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Sonnet 5.5 Low | 0 | 0 | |
| Rama | Sonnet 5.5 Low | 4 | 2 | Tomados hallazgos #1 (timer Deezer post-semáforo) y #2 (acote timeout Deezer por `deadlineAtMs`); #3 fuera de alcance (ya en "No incluye") y #4 descartado en Gate 2 |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | `concurrency.ts`: `createRequestTimeout` puede omitir `setTimeout` si `external` ya está abortada | sí (T5) |
| T4 | `test/resilience.e2e-spec.ts`: uso de `as never` en mocks de `generateStructured` y non-null assertion en `batches[0]` | no |
