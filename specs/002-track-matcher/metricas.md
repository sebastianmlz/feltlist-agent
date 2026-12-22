# Métricas — 002-track-matcher

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |
| T2 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |
| T3 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | Sonnet 5.5 Low | 0 | 0 | Opcional (omitida salvo pedido del usuario) |
| Rama | Sonnet 5.5 Low | 0 | 0 | |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | En `src/catalog/track-normalizer.ts`, `EDITION` solo contempla `(?:\d{4} )?remaster(?:ed)?(?: \d{4})?`; propuesta: tolerar modificadores opcionales como `digital`, `version` o `edition`. | no |
| T2 | `src/catalog/track-matcher.spec.ts`: 4 fixtures de `junkVariants` en `selectBestTrackMatch` heredan `artist: 'Daft Punk'` en vez de `'Queen'`; propuesta: fijar `artist: 'Queen'` para aislar el filtro junk. | no |
| T2 | `src/catalog/track-matcher.spec.ts`: la sanitización de umbrales negativos (`-0.5`, `-Infinity`) no se aísla con los tres umbrales negativos sobre un candidato de baja puntuación sin junk; propuesta: agregar ese caso y verificar `matched: false`. | no |
