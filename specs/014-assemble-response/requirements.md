# Requirements — 014-assemble-response

## Objetivo

Implementar el 5.º y último nodo determinista del grafo agéntico (`assemble_response` en `src/agent/nodes/assemble-response.node.ts`) y conectarlo en `src/agent/playlist.graph.ts` para construir el contrato final v1.0.0 (`AssembledPlaylist`) con collage de portadas, duración total, atribución ToS (Deezer / iTunes), métricas de ejecución y preservación de pistas sin preview, fallando con `INSUFFICIENT_TRACKS` solo cuando no queda ninguna pista válida.

## Alcance

- **Incluye:**
  - Nodo determinista `assemble_response` (`src/agent/nodes/assemble-response.node.ts`) y helpers puros exportados (`extractCoverCollageUrls`, `resolveFinalAttribution`, `computeLatencyMs`, `assembleResponse`, `createAssembleResponseNode`).
  - Ensamblado completo de `AssembledPlaylist` en `state.finalPlaylist`: `title`, `moodSummary`, `coverCollageUrls` (hasta 4 URLs únicas de portada en orden de aparición), `totalDurationSec`, `trackCount`, `constraintsApplied`, `attribution` (Deezer / iTunes), `metrics` (`llmCalls`, `retryCount`, `resolvedCount`, `fallbackUsedCount`, `latencyMs`) y `tracks[]`.
  - Preservación íntegra de pistas válidas sin preview (`previewUrl: null`, `previewSource: 'none'`).
  - Error de dominio `DomainException('INSUFFICIENT_TRACKS', ..., 422, details)` únicamente cuando `validatedTracks.length === 0`.
  - Conexión de `assemble_response` como nodo final en `compilePlaylistGraph` (`src/agent/playlist.graph.ts`), actualizando `PostValidationRoute` y `routeAfterValidateAndFit` para completar los 5 nodos del grafo (`plan_and_propose` → `resolve_catalog` → `validate_and_fit` → `[fill_gaps | assemble_response]` → `END`) y re-exportación en `src/agent/index.ts`.
  - Pruebas unitarias del nodo y pruebas de ejecución completa del grafo de 5 nodos (100% offline con mocks/fakes de `LlmProvider` y `CatalogService` / `CatalogResolver`).
- **No incluye (para después):**
  - Endpoint HTTP `POST /playlists/generate`, DTOs de Swagger y regeneración de `openapi/openapi.json` (`#15`).
  - Timeout global del grafo y política de presupuesto end-to-end (`#71`).
  - Suite de evaluaciones de calidad del agente (`#70`).
  - Refresco on-demand de URLs de preview de Deezer ni persistencia de historial (Fase 2).

## Criterios de aceptación

- **CA-1 (Collage único y totales exactos):** Dado un estado con pistas válidas en `validatedTracks` (incluyendo portadas repetidas del mismo álbum, portadas `null`/vacías y más de 4 pistas), cuando se ejecuta `assemble_response`, entonces `finalPlaylist.coverCollageUrls` contiene hasta 4 URLs únicas no vacías en orden de primera aparición, `finalPlaylist.trackCount` coincide con `validatedTracks.length`, `finalPlaylist.totalDurationSec` es la suma exacta de `durationSec` de las pistas ensambladas y `finalPlaylist.tracks` preserva cada pista (incluyendo aquellas con `previewUrl: null` y `previewSource: 'none'`).
- **CA-2 (Atribución ToS y métricas de respuesta):** Dado un estado que usó Deezer o Deezer + iTunes (ya sea reflejado en `state.attribution` —incluyendo fallback solo de `coverUrl`— o en `previewSource === 'itunes'` de alguna pista final) y con métricas acumuladas en `state.metrics` y `state.retryCount`, cuando se ejecuta `assemble_response`, entonces `finalPlaylist.attribution` incluye siempre `deezer` (`DEEZER_ATTRIBUTION`) en `providers` y agrega `'itunes'` + `ITUNES_ATTRIBUTION` (`notice: 'provided courtesy of iTunes'`) cuando iTunes participó (omitiendo `itunes` si no se usó), y `finalPlaylist.metrics` reporta `llmCalls`, `retryCount`, `resolvedCount` (`Math.max(state.resolvedTracks.length, validatedTracks.length)`), `fallbackUsedCount` y `latencyMs` no negativo calculado desde `startedAtMs`.
- **CA-3 (Grafo completo de 5 nodos end-to-end):** Dado `compilePlaylistGraph` / `PlaylistGraphRunner` con `LlmProvider` y `CatalogService` (`CatalogResolver`) mockeados, cuando se ejecuta tanto el camino feliz sin reintento (`llmCalls === 1`, `retryCount === 0`) como el camino de recuperación en 1 reintento (`fill_gaps`, `llmCalls === 2`, `retryCount === 1`) y el camino con brecha parcial tras el reintento (donde aún quedan `>= 1` pistas válidas), entonces `routeAfterValidateAndFit` enruta a `assemble_response`, el grafo termina en `END` con `state.finalPlaylist` poblado y consistente con el estado final, sin llamadas de red reales.
- **CA-4 (Error `INSUFFICIENT_TRACKS` solo ante 0 pistas válidas y cobertura unitaria):** Dado un estado donde `validatedTracks` está vacío (`length === 0`) —ya sea por 100% `not_found`, todas las pistas filtradas por explícitas o artista excluido, o ejecución del grafo completo tras agotar el reintento con 0 pistas válidas—, cuando se ejecuta `assemble_response`, entonces lanza `DomainException` con `code: 'INSUFFICIENT_TRACKS'`, HTTP `422` (`HttpStatus.UNPROCESSABLE_ENTITY`) y `details` diagnósticos seguros (`reason`, `resolvedCount`, `rejectedCount`, `unresolvedCount`, `retryCount`); en cambio, si hay al menos 1 pista válida aunque `gapReport.satisfied === false`, ensambla y devuelve `finalPlaylist` sin lanzar error.

## Casos límite y errores

- **0 pistas válidas (`validatedTracks.length === 0`):** lanza `DomainException('INSUFFICIENT_TRACKS', 'Could not assemble a playlist with any valid tracks', 422, details)`. Si `gapReport` es `null` o no trae `reason`, `details.reason` usa `'no_resolved_tracks'`.
- **Playlist parcial válida (`validatedTracks.length >= 1` y `gapReport.satisfied === false`):** **no** lanza `INSUFFICIENT_TRACKS`; devuelve la mejor playlist ensamblada con sus métricas y restricciones aplicadas.
- **Pistas sin preview (`previewUrl: null`, `previewSource: 'none'`):** se conservan intactas en `finalPlaylist.tracks` y cuentan normalmente en `trackCount`, `totalDurationSec` y `coverCollageUrls`.
- **Portadas nulas, vacías o repetidas:** `coverUrl: null` o cadenas solo con espacios se ignoran; URLs duplicadas (p. ej. varias canciones del mismo álbum) se deduplican; si ninguna pista tiene portada, `coverCollageUrls` es `[]`; si hay más de 4 portadas únicas, se devuelven exactamente las primeras 4.
- **Reloj y `latencyMs`:** si `startedAtMs <= 0`, no finito, o el reloj inyectado retrocede (`now < startedAtMs`), `latencyMs` se acota a `0` (nunca negativo ni `NaN`).
- **Inmutabilidad:** `assemble_response` no muta `state.validatedTracks`, `state.constraints` ni `state.attribution`.
- **Estado mínimo en tests unitarios aislados:** si `state.constraints` es `null` en una invocación unitaria directa, `constraintsApplied` usa un valor por defecto seguro (`{ allowExplicit: true, popularityBalance: 'balanced', moodTags: [] }`); `title` y `moodSummary` se recortan con `trim()`.
