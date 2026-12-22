# Métricas — 002-track-matcher

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |
| T2 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |
| T3 | Codex GPT-6.3 Astra Medium | 0 | ninguno | |
| T4 | Codex GPT-6.3 Astra Medium | 0 | ninguno | Cierre de auditoría (#1, #2, #3) y observación T1 (`EDITION`). |
| T5 | Claude Opus 5.6 | 0 | ninguno | Fuera del flujo de agentes, a pedido del usuario: corrige una regresión de T4 detectada después del merge. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida | 0 | 0 | Omitida para ahorrar cuota (1 sola auditoría al final). |
| Rama | Sonnet 5.5 Low | 4 | 3 | Tomados #1 (`Queen`/`Queen Latifah`), #2 (variantes condicionales en clave fallback) y #3 (`With` en títulos); #4 omitido por decisión del usuario. |
| T5 (PR #57) | Gemini Helium Medium | 3 | 2 | Tomados #1 (`(Commentary)`/`(Reprise)`) y #2 (trade-off documentado); #3 omitido: la guarda `(With ...)` actual ya es la opción conservadora. |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T1 | En `src/catalog/track-normalizer.ts`, `EDITION` solo contempla `(?:\d{4} )?remaster(?:ed)?(?: \d{4})?`; propuesta: tolerar modificadores opcionales como `digital`, `version` o `edition`. | Sí (T4) |
| T2 | `src/catalog/track-matcher.spec.ts`: 4 fixtures de `junkVariants` en `selectBestTrackMatch` heredan `artist: 'Daft Punk'` en vez de `'Queen'`; propuesta: fijar `artist: 'Queen'` para aislar el filtro junk. | no |
| T2 | `src/catalog/track-matcher.spec.ts`: la sanitización de umbrales negativos (`-0.5`, `-Infinity`) no se aísla con los tres umbrales negativos sobre un candidato de baja puntuación sin junk; propuesta: agregar ese caso y verificar `matched: false`. | no |
| T4 | `src/catalog/track-normalizer.ts`: `stripCredits` evalúa final antes de quitar bloques de edición/variante y no limpia créditos tipo `Stay (with Justin Bieber) (Radio Edit)`; propuesta: quitar bloques de edición/variante antes de evaluar final. | no |
| T4 | `src/catalog/track-normalizer.ts`: `stripCredits` exige mayúscula inicial en guest y rompe invariancia de casing o nombres con dígito como `(with 21 Savage)`; propuesta: tolerar dígitos iniciales si se busca mayor cobertura. | no |
