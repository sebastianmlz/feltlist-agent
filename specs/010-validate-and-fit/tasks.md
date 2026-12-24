# Tasks — 010-validate-and-fit

- Issue: #13
- Rama: `feat/010-validate-and-fit`

## Tareas

- [ ] **T1 — Filtros duros, selección por cantidad, reporte de brechas y pruebas unitarias**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/validate-and-fit.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `VALIDATE_AND_FIT_NODE_NAME`, `GAP_REASONS`, los tipos exportados (`GapReason`, `FilterTracksResult`, `FilterRejectionSummary`, `TrackSelectionResult`, `TrackSelectorFn`, `ValidateAndFitNodeOptions`, `ValidateAndFitResult`, `ValidateAndFitNodeFn`), los helpers puros `filterEligibleTracks` (filtro estricto de `explicit === true` cuando `allowExplicit === false` y filtro determinista de `excludedArtists` reutilizando `normalizeArtist` y `splitArtistMembers` de `@/catalog` más créditos `feat./ft./with` sin falsos positivos por subcadena) y `selectTracksByCount` (cantidad exacta `targetTrackCount`, rango por defecto `10–15`, preservación sin truncado en modo solo `targetDurationSec` y fallback seguro con `constraints: null`), además de `validateAndFit` y la factory `createValidateAndFitNode(options?)` con seam `options.selectTracks` para `#68`. Añade `src/agent/nodes/validate-and-fit.node.spec.ts` cubriendo pureza/determinismo/inmutabilidad con cero I/O, rechazo 100% explícito (all-explicit), rechazo por artistas excluidos y doble infracción, preservación de pistas con `previewUrl: null`, bordes exactos de `targetTrackCount` y default `10–15`, pool insuficiente con `missingTracks` exacto y todos los `GAP_REASONS`, modo solo duración, `constraints: null`, seam `options.selectTracks` y contratos tipados con `expectTypeOf`.

- [ ] **T2 — Exportaciones en barrel `src/agent/index.ts` e integración offline con `StateGraph`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/index.ts`, `src/agent/nodes/validate-and-fit.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Re-exporta `./nodes/validate-and-fit.node` en `src/agent/index.ts`. Añade `src/agent/nodes/validate-and-fit.integration.spec.ts` compilando un `StateGraph(PlaylistGraphState)` real en memoria 100% offline (`globalThis.fetch` bloqueado y restaurado en `afterEach`) conectando `createValidateAndFitNode()` bajo `VALIDATE_AND_FIT_NODE_NAME`: verifica el camino de 1 pase satisfecho (0 reintentos), el ciclo de 2 pases con `fill_gaps` recuperando brechas exactas de `missingTracks` y sobrescribiendo `validatedTracks`/`rejectedTracks`/`gapReport` tras `mergeResolvedTracks` (`preferClean: true`), el escenario all-explicit que alcanza `MAX_LLM_RETRIES` sin lanzar `INSUFFICIENT_TRACKS`, y todas las exportaciones de valores y tipos en `src/agent/index.ts` con `expectTypeOf`.
