# Métricas — 024-concurrency-and-provider-rate-limits

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | gemini-4-neon (medium) | 0 | Tester → neon medium | Codex `gpt-6.3-astra` alcanzó límite de cuota en intento 1; fallback a `gemini-4-neon`. Ajuste de `httpTimeoutMs` en test y `DEEZER_ERROR_REASONS` en `deezer.schema.spec.ts`. |
| T2 | gemini-4-neon (medium) | 0 | ninguno | Tester (`gemini-helium` high) agregó 3 tests CA-5 en rojo; Implementador (`gemini-4-neon` medium) mapeó `COOLDOWN_ACTIVE` a degradación `cooldown_active` sin `recordProviderCall`; Evaluador (`gemini-4-neon` medium) aprobó sin observaciones. |
| T3 | gemini-4-neon (medium) | 0 | Tester → neon medium | Implementador completó T3 en intento 1 (Codex en límite de cuota desde T1); Tester escaló a `gemini-4-neon` medium para corregir `expectTypeOf` en 3 specs de nodos y `as const` en `playlist.graph.spec.ts` (no cuenta como rechazo). Evaluador (`gemini-4-neon` medium) aprobó. |
| T4 | gemini-4-neon (medium) | 0 | ninguno | Tester (`gemini-4-neon` medium) creó/amplió 4 archivos de tests y luego corrigió variable `geminiBudget` sin uso en `src/playlists/playlists.service.spec.ts` (no cuenta como rechazo). Implementador (`gemini-4-neon` medium) completó T4 en intento 1 (Codex en límite de cuota desde T1), regeneró `openapi/openapi.json` y actualizó `docs/architecture.md`. Evaluador (`gemini-4-neon` medium) aprobó. |
| T5 | gemini-4-neon (medium) | 0 | ninguno | Tester (`gemini-helium` high) agregó tests en rojo en `playlist.graph.spec.ts` y `deezer.client.spec.ts`, pasó `parseRetryAfterMs` a import estático y reemplazó `setTimeout(25)` por `vi.waitFor` en `concurrency-and-rate-limits.e2e-spec.ts`. Implementador (`gemini-4-neon` medium) completó T5 en intento 1 (Codex en límite de cuota desde T1). Evaluador (`gemini-4-neon` medium) aprobó con 1 observación no bloqueante. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida (ahorro de cuota) | 0 | 0 | Auditoría única al final de la rama |
| Rama | claude-sonnet-5-5 (low) | 6 | 1 | 3 medias, 3 bajas, 0 bloqueantes; tomado ajuste de aborto previo a `tryConsume` (Aud #2 / Eval T3) + 3 observaciones del evaluador en T5 |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | `src/catalog/deezer.client.ts`: acotar `defaultCooldownMs` a `[minCooldownMs, maxCooldownMs]` | sí (T5) |
| T1 | `src/catalog/deezer.client.spec.ts`: usar import estático para `parseRetryAfterMs` | sí (T5) |
| T3 | `src/agent/nodes/plan-and-propose.node.ts` y `src/agent/nodes/fill-gaps.node.ts`: chequear `signal.throwIfAborted` antes de `geminiBudget.tryConsume()` para no gastar un slot si la petición ya se canceló | sí (T5) |
| T4 | `test/concurrency-and-rate-limits.e2e-spec.ts`: espera fija de 25 ms tras abortar el cliente 2 en lugar de esperar el drenaje del limitador | sí (T5) |
| T5 | `src/agent/nodes/fill-gaps.node.ts`: `signal?.throwIfAborted()` está dentro de `if (geminiBudget)` -> propuesta: moverlo justo antes del `if` para mantener simetría con `plan-and-propose.node.ts` | no |
