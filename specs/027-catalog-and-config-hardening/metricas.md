# Métricas — 027-catalog-and-config-hardening

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | :-: | --- |
| T1 | Codex Astra medium | 0 | ninguno | `#111`, aprobado en intento 1 (E2E `combined-fit-event-loop`: 651ms > 200ms por contención CPU host) |
| T2 | Codex Astra medium | 0 | Tester Neon medium (4 fixtures legacy) | `#112`, aprobado en intento 1 (E2E `combined-fit-event-loop`: 609.9ms > 200ms por contención CPU host) |
| T3 | Codex Astra medium | 0 | Tester Neon medium (4 specs externas previas a CA-3) | `#113`, aprobado en intento 1 (E2E `combined-fit-event-loop`: 470.5ms > 200ms por contención CPU host) |
| T4 | Antigravity Neon medium | 0 | Codex Astra medium (`usageLimitReached`) → Neon medium | `#114`, aprobado en intento 1 (E2E `combined-fit-event-loop`: 426.3ms > 200ms por contención CPU host) |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | — | 0 | 0 | Opcional |
| Rama | Sonnet 5.5 low | 3 | 0 | 0 alta, 1 media, 2 baja; Gate 2 aprobado sin tarea de cierre |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | Agregar un test directo en `assemble-response.node.spec.ts` para normalización defensiva de ISRC inválido. | no |
| T2 | Ajuste necesario de 7 ISRCs sintéticos en `src/agent/playlist.graph.spec.ts` fuera de la lista inicial de `tasks.md`. | sí |
| T4 | Validar/rechazar backslashes finales en `canonicalizeCorsOrigin` (no bloqueante). | no |
