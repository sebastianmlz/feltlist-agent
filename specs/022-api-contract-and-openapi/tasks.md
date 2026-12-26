# Tasks — 022-api-contract-and-openapi

- Issues: #102, #106, #110, #116, #117
- Rama: feat/022-api-contract-and-openapi

## Tareas

- [ ] **T1 — (#106) Unificar límite de longitud Unicode del prompt en DTO, nodo y OpenAPI**
  - `cubre:` CA-3
  - `archivos:` `src/agent/prompts/plan-and-propose.prompt.ts`, `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/plan-and-propose.node.spec.ts`, `src/playlists/dto/generate-playlist-request.dto.ts`, `openapi/openapi.json`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade pruebas unitarias en `src/agent/nodes/plan-and-propose.node.spec.ts` para `countUnicodeCodePoints` y para prompts mixtos (ASCII, acentos y emojis astrales como `😀`, con espacios iniciales/finales) de `999`, `1000` y `1001` puntos de código Unicode, verificando que `999` y `1000` (incluso cuando `.length` UTF-16 > `1000`) pasan e invocan al LLM, mientras `1001` lanza `DomainException('VALIDATION_ERROR', ..., 400)` sin invocar al LLM.
    - **Implementador:** exporta `countUnicodeCodePoints(value: string): number` en `src/agent/prompts/plan-and-propose.prompt.ts`, adopta `countUnicodeCodePoints(prompt) > MAX_USER_PROMPT_LENGTH` en `src/agent/nodes/plan-and-propose.node.ts`, aclara en `@ApiProperty` de `GeneratePlaylistRequestDto` que los límites `3–1000` son puntos de código Unicode tras `trim`, y regenera `openapi/openapi.json` con `pnpm openapi:export`.

- [ ] **T2 — (#110) Separar reintentos omitidos de intentados en estado, grafo y métricas (`retryOutcome`)**
  - `cubre:` CA-4
  - `archivos:` `src/agent/state.ts`, `src/agent/state.spec.ts`, `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`, `src/agent/playlist.graph.ts`, `src/agent/playlist.graph.spec.ts`, `src/agent/nodes/assemble-response.node.ts`, `src/agent/nodes/assemble-response.node.spec.ts`, `src/playlists/dto/generate-playlist-response.dto.ts`, `src/playlists/playlists.controller.spec.ts`, `test/app.e2e-spec.ts`, `openapi/openapi.json`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza y amplía pruebas en `state.spec.ts`, `fill-gaps.node.spec.ts`, `playlist.graph.spec.ts`, `assemble-response.node.spec.ts`, `playlists.controller.spec.ts` y `test/app.e2e-spec.ts` para verificar que: (a) omitir `fill_gaps` por presupuesto insuficiente deja `retryCount: 0`, `llmCalls: 1`, `retryOutcome: 'skipped_budget'` y detiene el bucle en `routeAfterValidateAndFit`; (b) cuota agotada (`LLM_QUOTA_EXCEEDED`), fallo recuperable o timeout de reintento produce `retryCount: 1`, `llmCalls: 2`, `retryOutcome: 'failed'`; (c) segunda vuelta exitosa produce `retryCount: 1`, `llmCalls: 2`, `retryOutcome: 'succeeded'`; (d) sin reintento necesario produce `retryCount: 0`, `llmCalls: 1`, `retryOutcome: 'not_needed'`, manteniendo el límite máximo de 2 llamadas.
    - **Implementador:** añade `RETRY_OUTCOMES`, `RetryOutcome` y el canal `retryOutcome` en `src/agent/state.ts` (y en `PlaylistResponseMetrics`), actualiza `createFillGapsNode` y `routeAfterValidateAndFit` para desacoplar el control de bucle del contador `retryCount`, propaga `retryOutcome` en `assembleResponse` y `PlaylistMetricsDto` (documentando ambos campos en Swagger), y regenera `openapi/openapi.json` con `pnpm openapi:export`.

- [ ] **T3 — (#102) Exponer cumplimiento parcial y objetivos incumplidos (`fulfillment`) en `assemble_response` y DTO**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/agent/state.ts`, `src/agent/state.spec.ts`, `src/agent/nodes/assemble-response.node.ts`, `src/agent/nodes/assemble-response.node.spec.ts`, `src/agent/playlist.graph.spec.ts`, `src/playlists/dto/generate-playlist-response.dto.ts`, `src/playlists/playlists.controller.spec.ts`, `test/app.e2e-spec.ts`, `openapi/openapi.json`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** añade pruebas en `assemble-response.node.spec.ts`, `playlist.graph.spec.ts`, `state.spec.ts`, `playlists.controller.spec.ts` y `test/app.e2e-spec.ts` cubriendo `resolvePlaylistFulfillment` y `assembleResponse` en éxito completo (`complete`), parcial tras reintento (`insufficient_tracks`, `insufficient_duration`, `duration_exceeds_target`), modo combinado con cantidad cumplida dentro y fuera de tolerancia `±5%` (`duration_outside_tolerance` con `missingTracks: 0`, `durationWithinTolerance: false` y `durationDeltaSec` firmado), y `422 INSUFFICIENT_TRACKS` sin pistas válidas.
    - **Implementador:** define `PLAYLIST_FULFILLMENT_STATUSES`, `FULFILLMENT_REASONS` y `PlaylistFulfillment` en `src/agent/state.ts`, implementa `resolvePlaylistFulfillment` en `src/agent/nodes/assemble-response.node.ts` usando `computeDurationBounds`, agrega `PlaylistFulfillmentDto` y el campo aditivo `fulfillment` en `GeneratePlaylistResponseDto`, y regenera `openapi/openapi.json` con `pnpm openapi:export`.

- [ ] **T4 — (#116, #117) Documentar 429/500/`X-Request-Id`/`Retry-After` en OpenAPI y validar respuestas E2E contra el contrato exportado**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5, CA-6
  - `archivos:` `src/common/error-envelope.dto.ts`, `src/playlists/playlists.controller.ts`, `src/playlists/playlists.controller.spec.ts`, `openapi/openapi.json`, `test/support/openapi-validator.ts`, `test/openapi-contract.e2e-spec.ts`, `test/app.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** añade tests de metadata Swagger en `src/playlists/playlists.controller.spec.ts` (incluyendo `500`), actualiza `test/app.e2e-spec.ts` para verificar `500`, `429` y cabeceras en `openapi/openapi.json`, y crea `test/openapi-contract.e2e-spec.ts` cubriendo validación Supertest contra `openapi/openapi.json` para `200` (con y sin preview, completo, parcial y modo combinado), `400` (incluyendo prompts Unicode de `999`, `1000` y `1001` puntos de código verificando `0` llamadas al LLM), `422`, `429 RATE_LIMITED` (con `retry-after`), `429 LLM_QUOTA_EXCEEDED` (sin `retry-after`), `500 INTERNAL_ERROR`, `503`, `504`, contraste con los ejemplos exportados y pruebas negativas de campos requeridos ausentes indicando la ruta exacta.
    - **Implementador:** actualiza `ErrorDetailDto.details` con `oneOf` (`object | string[]`), documenta en `PlaylistsController.generate` la cabecera `X-Request-Id`, ambas causas de `429` + `Retry-After`, `500 INTERNAL_ERROR` y ejemplos concretos para todas las respuestas, regenera `openapi/openapi.json` con `pnpm openapi:export`, e implementa el validador offline sin dependencias `test/support/openapi-validator.ts`. Verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.
