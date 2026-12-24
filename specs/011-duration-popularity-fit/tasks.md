# Tasks — 011-duration-popularity-fit

- Issue: #68
- Rama: `feat/011-duration-popularity-fit`

## Tareas

- [x] **T1 — Algoritmo puro de ajuste por duración `±5%` y balance de popularidad + pruebas unitarias**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/nodes/duration-popularity-fit.ts`, `src/agent/nodes/duration-popularity-fit.spec.ts`
  - `complejidad:` alta
  - Qué cambia y por qué: Implementa el módulo puro y determinista sin I/O `src/agent/nodes/duration-popularity-fit.ts` con `DURATION_FIT_GAP_REASONS`, `DurationFitGapReason`, `DurationBounds`, `DurationFitOptions`, `FitFilterSummary`, `DurationFitResult`, `DurationAndPopularitySelectionResult`, `computeDurationBounds`, `orderTrackIndicesByPopularity`, `fitTracksToDurationAndPopularity` y `selectTracksByDurationAndPopularity`. Resuelve exactamente subconjuntos dentro de `±5%` (`DURATION_TOLERANCE_RATIO`) siempre que el pool lo permita (evitando trampas voraces), calcula el resultado más cercano y el `missingDurationSec` exacto en déficit (`insufficient_duration`), overshoot (`duration_exceeds_target`) y pool vacío, aplica `popularityBalance` (`hits`, `balanced`, `discovery`) por ranking relativo de `popularityRank` subordinado siempre a duración/cantidad y preservando el orden relativo original del pool, y soporta los 4 modos (`duration-only`, `count-only`, `both` y `default 10–15` / `constraints: null`). Añade `src/agent/nodes/duration-popularity-fit.spec.ts` 100% offline (`globalThis.fetch` bloqueado) cubriendo ajuste exacto, ambos límites `±5%` y `±1 s` fuera de rango, trampa voraz, pool insuficiente, overshoot, empates, los 3 perfiles de popularidad sin romper duración ni cantidad, modo combinado, inmutabilidad/determinismo (`Object.freeze`) y contratos tipados (`expectTypeOf`).

- [x] **T2 — Cableado por defecto en `validate_and_fit`, barrel público e integración offline en `StateGraph`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/index.ts`, `src/agent/nodes/validate-and-fit.node.spec.ts`, `src/agent/nodes/validate-and-fit.integration.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Amplía `GAP_REASONS` en `src/agent/nodes/validate-and-fit.node.ts` con `'insufficient_duration'` y `'duration_exceeds_target'`, conecta `selectTracksByDurationAndPopularity` como estrategia por defecto de `validateAndFit` / `createValidateAndFitNode()` (conservando `selectTracksByCount` exportado y el seam `options.selectTracks`), y re-exporta `./nodes/duration-popularity-fit` en `src/agent/index.ts`. Actualiza `src/agent/nodes/validate-and-fit.node.spec.ts` para los nuevos `GAP_REASONS`, el comportamiento definitivo de modo solo duración en `validateAndFit` y escenarios combinados de filtros duros + duración/popularidad, y amplía `src/agent/nodes/validate-and-fit.integration.spec.ts` con verificaciones de barrel (`expectTypeOf`) y flujos offline en `StateGraph(PlaylistGraphState)` de 1 pase (ajuste `±5%` + popularidad tras filtrado) y 2 pases (recuperación de `missingDurationSec` vía `fill_gaps`).

- [x] **T3 — Cierre de Gate 2: omitir pistas de duración 0 en DP sin cantidad fija y tests de paso directo**
  - `cubre:` CA-1, CA-3, CA-5
  - `archivos:` `src/agent/nodes/duration-popularity-fit.ts`, `src/agent/nodes/duration-popularity-fit.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (O1) En `src/agent/nodes/duration-popularity-fit.ts`, dentro de `chooseSubset` cuando `!count` (modo solo duración sin cantidad fija), omitir pistas saneadas a `duration === 0` para que no se cuelen en el subconjunto elegido al empatar total y score (manteniendo intacto el caso en que todas las pistas del pool tienen `durationSec === 0`). (O2) En `src/agent/nodes/duration-popularity-fit.spec.ts`, añadir test para O1 (pista de `durationSec: 0` antes de pistas válidas no se incluye en el ajuste solo duración, mientras el pool con todas en `0` sigue devolviendo `insufficient_duration`) y 2 tests breves de paso directo para modo combinado con `eligibleTracks.length === targetTrackCount` y modo default `10–15` sin recorte (`length` entre `10` y `15`).
