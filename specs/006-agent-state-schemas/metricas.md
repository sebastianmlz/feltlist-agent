# Métricas — 006-agent-state-schemas

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 |
| T2 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 (1 ajuste de test en Tester neon medium, no cuenta como rechazo) |
| T3 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 (1 ajuste de test en Tester neon medium, no cuenta como rechazo) |
| T4 | codex gpt-6.3-astra (medium) | 0 | ninguno | aprobado en intento 1 (cierre de Gate 2: H1, O1, O2) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida | 0 | 0 | 1 sola auditoría al final de la rama |
| Rama | claude-sonnet-5-5 (low) | 3 | 1 | H1 tomado en T4; H2 y H3 diferidos (#69 / #67) |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/agent/schemas.spec.ts`: se prueban rechazos de longitud máxima + 1 en `title`, `moodSummary` y campos de track, pero no en `moodTags` ni `seedArtists`/`excludedArtists` -> propuesta: sumar casos negativos de longitud máxima + 1 para `moodTags` y artistas si se refuerza regresión. | sí (T4) |
| T3 | `src/agent/agent-state.integration.spec.ts`: el test de 2 pases devuelve el mismo `rejectedTracks` en ambos pases -> propuesta: variar `rejectedTracks` entre pases si se busca demostrar sobrescritura dentro de `StateGraph` (ya cubierta en `state.spec.ts`). | sí (T4) |
| T4 | `specs/006-agent-state-schemas/design.md`: el contrato de `mergeCatalogAttribution` aún describe el comportamiento previo a H1 -> propuesta: sincronizar esa viñeta con T4 si `design.md` se mantiene como referencia viva. | no |
