# Métricas — 003-itunes-fallback

## Tareas

| Tarea | Implementador | Rechazos | Escalamiento | Notas |
| --- | --- | :-: | --- | --- |
| T1 | codex (gpt-6.3-astra medium) | 0 | ninguno | aprobado sin observaciones |
| T2 | codex (gpt-6.3-astra medium) | 0 | ninguno | aprobado con 1 observación menor |
| T3 | codex (gpt-6.3-astra medium) | 0 | ninguno | aprobado con 1 observación menor |
| T4 | codex (gpt-6.3-astra medium) | 0 | ninguno | aprobado con 1 observación menor |
| T5 | Claude Opus 5.6 | 0 | ninguno | Fuera del flujo de agentes, a pedido del usuario: corrige dos fallos detectados después del merge. Evaluado por Gemini Neon High: aprobado con 1 observación menor. |

## Auditorías

| Ronda | Auditor | Hallazgos | Tomados | Notas |
| --- | --- | :-: | :-: | --- |
| Spec | omitida | 0 | 0 | Omitida para ahorrar cuota (1 sola auditoría al final). |
| Rama | Sonnet 5.5 Low | 3 | 1 | Tomado #2 (`explicit`/`durationSec` en `ItunesFallbackResult`); #1 (mantener filtro antes de matching) y #3 (`it.each`) omitidos por decisión del usuario. |

## Observaciones del evaluador

| Tarea | Observación | ¿Se tomó? |
| --- | --- | :-: |
| T2 | `src/catalog/itunes.client.ts`: el bloque `catch` descarta la excepción y solo registra `iTunes search failed` -> propuesta: incluir el detalle del error en `Logger.warn` para distinguir error de red de JSON corrupto en producción. | Sí (T4) |
| T3 | `src/catalog/itunes.client.ts`: `retryAfterMs` evalúa header sin trim apoyándose en `Headers.get` -> propuesta: aplicar `header?.trim()` para blindar el helper ante mocks sin `Headers` real. | Sí (T4) |
| T4 | `src/catalog/itunes.types.ts`: `ItunesFallbackResult` duplica los 9 campos idénticos de `ItunesTrack` -> propuesta: declararlo como alias o extensión de `ItunesTrack` para evitar deriva. | No |
| T5 | `src/catalog/itunes.client.ts`: el prefiltro puntúa cada candidato con `scoreTrackCandidate` y `selectBestTrackMatch` lo vuelve a puntuar -> propuesta: usar `extractTrackVariants` directamente. | No (3 candidatos por defecto, costo inapreciable) |
