# Métricas — 009-resolve-catalog

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex `gpt-6.3-astra` medium | 0 | Tester `gemini-4-neon` medium | Codex alcanzó límite de uso tras escribir `resolve-catalog.node.ts` (lint y 17 tests en verde); Tester escalado corrigió estrechamiento de tipo en `resolve-catalog.node.spec.ts:860` (`Array.isArray`). Aprobada en Evaluador (`gemini-4-neon` high). |
| T2 | antigravity `gemini-4-neon` high | 0 | Tester `gemini-4-neon` medium | Tester inicial (`gemini-helium` high) dejó fixture de `Julian Casablancas - Instant Crush` con `cover_xl`/`cover_big`/`cover_medium` en `null`, disparando `needsItunesFallback`; Tester escalado corrigió el fixture con `cover_xl` no nulo. Checks completos y Evaluador (`gemini-4-neon` high) en verde. |
| T3 | antigravity `gemini-4-neon` high | 0 | ninguna | Cierre de Gate 2 (O1). Tester omitido (cubierto por `resolve-catalog.node.spec.ts`). `reasons` Map inicializado bajo demanda (`??=`). Checks completos (`lint`, `typecheck`, 543 unit, 3 e2e) y Evaluador (`gemini-4-neon` high) aprobados sin observaciones. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida | 0 | 0 | 1 sola auditoría al final de la rama |
| Rama | `claude-sonnet-5-5` (low) | 3 | 0 | H1 aceptado (mantener propagación 503 si `resolvedTracks.length === 0`); H2 y H3 diferidos |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/agent/nodes/resolve-catalog.node.ts`: construye el `Map` `reasons` en cada lote incluso cuando `CatalogService` ya devuelve `track.reason` -> propuesta: construirlo bajo demanda solo si algún track viene sin `reason`. | sí (T3) |
| T1 | `src/agent/nodes/resolve-catalog.node.ts`: `proposalKey` duplica la normalización de clave de `mergeProposedTracks` en `src/agent/state.ts` -> propuesta: compartir el helper desde `state.ts` si futuros nodos lo necesitan. | no |
| T2 | `src/agent/nodes/resolve-catalog.integration.spec.ts`: falta `toHaveLength(2)` junto a `arrayContaining` en `unresolvedProposals` -> propuesta: acotar longitud exacta para evitar elementos extra inesperados. | no |
| T2 | `src/agent/nodes/resolve-catalog.integration.spec.ts`: la opción `resolveOptions` de `compileTestGraph` no se usa en ningún test -> propuesta: eliminarla o cubrirla si se reutiliza en futuras pruebas. | no |
