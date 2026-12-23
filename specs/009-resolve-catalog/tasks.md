# Tasks — 009-resolve-catalog

- Issue: #12
- Rama: `feat/009-resolve-catalog`

## Tareas

- [x] **T1 — Nodo LangGraph `resolve_catalog`, pre-filtrado entre pases y pruebas unitarias**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/resolve-catalog.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `RESOLVE_CATALOG_NODE_NAME`, `PERMANENT_UNRESOLVED_REASONS`, `CatalogResolver`, `ResolveCatalogNodeOptions`, `ResolveCatalogNodeFn`, el helper puro `selectProposalsToResolve` y la factory funcional `createResolveCatalogNode(catalogResolver, options?)` en `src/agent/nodes/resolve-catalog.node.ts`. Deduplica `state.pendingProposals` y filtra propuestas ya resueltas (respetando la excepción cuando `allowExplicit === false` y el track previo es `explicit: true`) o fallidas definitivamente (`not_found`, `no_match`, `invalid_proposal`, dejando reintentables las `deezer_error`), hace short-circuit con `0` llamadas devolviendo `{ pendingProposals: [] }` si no queda nada pendiente, reenvía `allowExplicit` (omitido si `state.constraints` es `null`) y `options.resolveOptions` a `CatalogResolver.resolveBatch`, asegura el `reason` del LLM en cada pista resuelta sin mutar resultados, limpia `pendingProposals: []`, degrada `CATALOG_UNAVAILABLE` con `Logger.warn` en reintentos con `state.resolvedTracks.length > 0` y propaga intactos los errores de pase 1 u otros errores. Añade `resolve-catalog.node.spec.ts` cubriendo pase inicial, pre-filtrado/reintento, fallos parciales, degradación en retry vs propagación en pase 1, short-circuit vacío, `allowExplicit`, preservación de `reason` y contratos de tipos con `expectTypeOf`.

- [x] **T2 — Exportaciones en barrel `src/agent/index.ts` e integración offline con `StateGraph` y `CatalogService` real**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/index.ts`, `src/agent/nodes/resolve-catalog.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Re-exporta `./nodes/resolve-catalog.node` en `src/agent/index.ts`. Añade `src/agent/nodes/resolve-catalog.integration.spec.ts` compilando un `StateGraph(PlaylistGraphState)` real en memoria 100% offline (`globalThis.fetch` bloqueado y restaurado en `afterEach`) conectando `createResolveCatalogNode` con `CatalogService` + `DeezerClient` + `ItunesClient` reales vía `CatalogModule` (mockeando solo `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` con `Response` reales): verifica el ciclo de 2 pases (`pase 1 → fill_gaps → pase 2`), `allowExplicit: false` con preferencia limpia (`HUMBLE.`), preservación de `reason` del LLM, pre-filtrado sin llamadas HTTP repetidas en pase 2, reintento exitoso de `deezer_error`, fusión sin duplicados de ISRC, acumulación de `unresolvedProposals`, preservación de `attribution.itunes` y `metrics.fallbackUsedCount` entre pases, degradación ante `CATALOG_UNAVAILABLE` en pase 2 frente a propagación `503` en pase 1, y verificación de todas las exportaciones públicas del barrel con `expectTypeOf`.

- [x] **T3 — Cierre de Gate 2: construir el mapa de respaldo `reasons` bajo demanda**
  - `cubre:` CA-1, CA-4
  - `archivos:` `src/agent/nodes/resolve-catalog.node.ts`
  - `complejidad:` baja
  - `implementador:` requerido
  - Qué cambia y por qué: (O1) En `src/agent/nodes/resolve-catalog.node.ts`, construir el `Map` de respaldo `reasons` únicamente cuando al menos un track devuelto por `CatalogResolver.resolveBatch` no traiga `reason` no vacío, evitando asignaciones innecesarias en el camino normal donde `CatalogService` ya lo incluye. Los tests existentes de `resolve-catalog.node.spec.ts` cubren tanto el camino con `reason` presente como el respaldo sin `reason`.
