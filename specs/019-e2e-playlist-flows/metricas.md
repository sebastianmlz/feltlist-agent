# Métricas — 019-e2e-playlist-flows

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | gemini-4-neon (medium) | 0 | fallback cuota Codex → gemini-4-neon (medium) | Codex gpt-6.3-astra (medium) alcanzó límite hasta 04:09Z |
| T2 | ninguno (solo tests) | 0 | ninguno | Tests de CA-2, CA-3, CA-4 pasaron al primer intento sin cambios en `src/` |
| T3 | ninguno (solo tests) | 0 | ninguno | Tests de CA-5, CA-6, CA-7 y CA-8 pasaron al primer intento sin cambios en `src/`, harness ni fixtures |
| T4 | ninguno (solo tests) | 0 | ninguno | Cierre Gate 2 hallazgo #1: verificación de propagación de prompt al LLM en CA-2/CA-3/CA-4 y comentario de frontera en `describe` |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | |
| Rama | claude-sonnet-5-5 (low) | 3 | 1 | Tomado hallazgo #1 (media): verificar propagación del prompt al LLM en CA-2/CA-3/CA-4 |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | Envolver `vi.restoreAllMocks()` en `finally` dentro de `afterEach` en `test/playlists.e2e-spec.ts` | no |
| T2 | Extraer un helper local breve (p. ej. `configureSinglePassScenario`) si en T3 sigue creciendo la repetición de setup de handlers en `test/playlists.e2e-spec.ts` | no |
| T3 | `test/playlists.e2e-spec.ts` usa `toBeGreaterThanOrEqual(1)` en `fallbackUsedCount` → `toBe(1)` haría más estricta la aserción (solo 1 pista usa preview de iTunes y la otra degrada a `none`) | no |
| T4 | Se podría extraer un helper pequeño para evitar repetir la aserción de `planUserMessage` en CA-2, CA-3 y CA-4 | no |
