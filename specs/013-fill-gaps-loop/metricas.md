# Métricas — 013-fill-gaps-loop

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Astra medium | 0 | ninguno | Aprobado en intento 1 |
| T2 | Astra medium | 0 | ninguno | Aprobado en intento 1 |
| T3 | Gemini Helium high (fallback por límite de cuota de Codex) | 0 | Tester → Neon medium (2 aserciones defectuosas) | Aprobado en intento 1; Codex `gpt-6.3-astra` alcanzó usage limit (`19:07Z`) |
| T4 | Gemini Helium high (fallback por límite de cuota de Codex) | 0 | ninguno | Aprobado en intento 1; degradación defensiva ante `AgentSchemaError` y tests de salida inválida (`LLM_UNAVAILABLE` 503 + `AgentSchemaError`) sin nuevos `ERROR_CODES` |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | Opcional |
| Rama | Sonnet 5.5 low | 2 | 1 | H1 [media] tomado en T4 (`LLM_INVALID_OUTPUT` degradación con pistas pase 1); H2 [baja] omitido (verificado en `state.ts`: `mergeProposedTracks` acumula y deduplica) |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | `proposalKey` está repetida en `fill-gaps.node.ts`, `fill-gaps.prompt.ts` y `resolve-catalog.node.ts`. | no |
| T3 | `src/agent/playlist.graph.spec.ts` y `src/agent/agent.module.spec.ts`: el texto del prompt en los tests de camino feliz dice "3 canciones..." mientras `constraints.targetTrackCount` se ajustó a `2`. | no |
