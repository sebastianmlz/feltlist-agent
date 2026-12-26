# Tasks — 021-filtering-and-clean-policy

- Issues: #100, #101
- Rama: feat/021-filtering-and-clean-policy

## Tareas

- [x] **T1 — (#100) Extracción compartida de artistas acreditados en artista y título y filtro en `validate_and_fit`**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/catalog/track-normalizer.ts`, `src/catalog/track-normalizer.spec.ts`, `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/validate-and-fit.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** añade pruebas unitarias en `src/catalog/track-normalizer.spec.ts` para `normalizeArtistKey` y `extractCreditedArtists` (créditos `feat.`, `ft.`, `featuring`, `(with <Nombre>)`, varios invitados, acentos, sufijos de edición/remaster tras el crédito y falsos positivos como `Canción para Bruno`, `Walking with Bruno`, `Defeat Bruno`, `Stay (With Me)`, `Luz (feat. Bruno Mars)`); añade pruebas en `src/agent/nodes/validate-and-fit.node.spec.ts` verificando que `filterEligibleTracks` y `validateAndFit` rechazan invitados excluidos en `track.title` (`feat.`, `ft.`, varios invitados, acentos) y conservan los falsos positivos, manteniendo intactas las aserciones `expectTypeOf`.
    - **Implementador:** exporta `CreditedTrackInput`, `normalizeArtistKey` y `extractCreditedArtists` en `src/catalog/track-normalizer.ts` y reemplaza la extracción privada de `src/agent/nodes/validate-and-fit.node.ts` por la regla compartida inspeccionando `{ artist: track.artist, title: track.title }`.

- [x] **T2 — (#100) Adopción en evaluadores (`src/evals/`) y verificación de no reintroducción en reintento (`fill_gaps`)**
  - `cubre:` CA-1, CA-2
  - `archivos:` `src/evals/evaluators.ts`, `src/evals/evaluators.spec.ts`, `src/agent/playlist.graph.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - **Tester:** añade pruebas en `src/evals/evaluators.spec.ts` cubriendo `excludedArtists` con `feat.`, `ft.`, varios invitados, acentos y falso positivo en `track.title` (además de `seedArtists` acreditado en título); añade un test en `src/agent/playlist.graph.spec.ts` con dobles locales de LLM y catálogo verificando que si el pase 1 rechaza un track con invitado excluido en título y el reintento `fill_gaps` propone otro track con el mismo invitado en título (`ft.`), `finalPlaylist.tracks` no reintroduce al invitado.
    - **Implementador:** reemplaza `creditedArtists` privado en `src/evals/evaluators.ts` por `extractCreditedArtists(track)` y `normalizeArtistKey` importados desde `@/catalog/track-normalizer`.

- [x] **T3 — (#101) Exigir clasificación limpia conocida para previews de iTunes en playlists limpias (`ItunesClient` y `CatalogService`)**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`, `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/catalog.module.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué:
    - **Tester:** actualiza los dos casos de `005` en `src/catalog/itunes.client.spec.ts` y `src/catalog/catalog.service.spec.ts` que antes permitían `previewUrl` con `explicit: null` bajo `allowExplicit: false`; añade cobertura para los 5 valores de `trackExplicitness` (`'explicit'`, `'cleaned'`, `'notExplicit'`, `null` y `'unknown'`), verificación de `previewUrl: null` / `previewSource: 'none'` sin audio elegible, fallback de `coverUrl` por separado sin filtrar audio desconocido, defensa en profundidad en `CatalogService.completeTrack` e integración DI offline en `src/catalog/catalog.module.spec.ts`.
    - **Implementador:** endurece `ItunesClient.findFallback` para exigir `track.explicit === false` al seleccionar `previewUrl` cuando `allowExplicit === false` y devolver `{ ...bestCover, previewUrl: null }` cuando se elija una portada con `explicit !== false`; endurece `CatalogService.completeTrack` para aplicar `previewUrl` solo cuando `allowExplicit !== false || fallback.explicit === false`, conservando la pista de Deezer y permitiendo `coverUrl` por separado. Verifica en verde `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`.
