# Tasks — 014-assemble-response

- Issue: #22
- Rama: feat/014-assemble-response

## Tareas

- [x] **T1 — Implementar nodo `assemble_response` y sus helpers puros**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/agent/nodes/assemble-response.node.ts`, `src/agent/nodes/assemble-response.node.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: crea `assemble-response.node.ts` con `ASSEMBLE_RESPONSE_NODE_NAME`, `MAX_COVER_COLLAGE_URLS`, `extractCoverCollageUrls`, `resolveFinalAttribution`, `computeLatencyMs`, `assembleResponse` y `createAssembleResponseNode`, ensamblando `AssembledPlaylist` con collage único (máx. 4), totales exactos, atribución ToS Deezer/iTunes, métricas (`latencyMs`, `resolvedCount`), preservación de pistas sin preview y error `DomainException('INSUFFICIENT_TRACKS', ..., 422, details)` únicamente cuando `validatedTracks.length === 0`. Incluye pruebas unitarias completas.

- [ ] **T2 — Conectar `assemble_response` en `playlist.graph.ts`, re-exportar y probar el grafo de 5 nodos**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/playlist.graph.ts`, `src/agent/index.ts`, `src/agent/playlist.graph.spec.ts`, `src/agent/agent.module.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: conecta `assemble_response` como 5.º y último nodo en `compilePlaylistGraph` (`validate_and_fit` → `[fill_gaps | assemble_response]` → `END`), actualiza `PostValidationRoute`, `routeAfterValidateAndFit` y `PlaylistGraphOptions` (`assembleResponse` + propagación de `now`), re-exporta el nodo desde `src/agent/index.ts`, y actualiza/amplía las pruebas unitarias del grafo y de integración DI offline cubriendo 0-retry, 1-retry, playlist parcial y `INSUFFICIENT_TRACKS`.
