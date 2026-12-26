# Métricas — 017-rate-limiting-and-cors

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Astra medium | 0 | ninguno | Evaluador aprobado (gemini-4-neon medium); nota imp: test /health hace 2 requests con limite 2 (considerar 3 en T2). |
| T2 | Astra medium | 0 | ninguno | Evaluador aprobado (gemini-4-neon medium); test /health reforzado a 3 requests. |
| T3 | Astra medium | 0 | ninguno | Evaluador aprobado (gemini-4-neon medium); skipIf OPTIONS y TRUST_PROXY_HOPS configurables. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Sonnet 5.5 Low | 0 | 0 | Opcional |
| Rama | Sonnet 5.5 Low | 3 | 2 | Hallazgos 1 (skipIf OPTIONS) y 2 (TRUST_PROXY_HOPS) tomados en T3; hallazgo 3 omitido por usuario. |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T3 | En `.env.example` los comentarios de `TRUST_PROXY_HOPS` están en español mientras el resto del archivo está en inglés. | no |
