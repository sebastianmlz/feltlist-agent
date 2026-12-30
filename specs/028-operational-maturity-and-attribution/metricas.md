# Métricas — 028-operational-maturity-and-attribution

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Neon medium | 0 | Codex `usageLimitReached` → Neon medium | Tester `gemini-4-neon` actualizó 2 aserciones legadas en `agent.module.spec.ts` |
| T2 | Neon medium | 0 | Codex `usageLimitReached` → Neon medium | Evaluador `gemini-4-neon` medium aprobó; `combined-fit-event-loop.e2e-spec.ts` flakeó bajo carga paralela (>200ms) y pasó aislado |
| T3 | Neon medium | 0 | Codex `usageLimitReached` → Neon medium | Evaluador `gemini-4-neon` medium aprobó; `pnpm openapi:export` y snapshot OpenAPI en verde; `combined-fit-event-loop.e2e-spec.ts` superó 200ms en Windows bajo carga local (438ms–654ms) |
| T4 | Neon medium | 0 | ninguno | |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Codex Astra | 0 | 0 | |
| Rama | Codex Astra | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/agent/agent.module.spec.ts` fue modificado fuera de la lista inicial de T1 de forma justificada porque ahora `finalPlaylist.tracks` omite `coverSource` mientras `validatedTracks` lo conserva. | sí |
| T2 | Probar liberación asíncrona de una operación activa durante la ventana de settle (`SHUTDOWN_DRAIN_SETTLE_MS`) tras expirar el timeout de drenaje. | no |
| T3 | `src/playlists/playlists.service.spec.ts` conserva un comentario de respaldo de fase TDD rojo en el test de timeout de drenaje. | no |
