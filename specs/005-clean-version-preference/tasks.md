# Tasks — 005-clean-version-preference

- Issue: #65
- Rama: feat/005-clean-version-preference

## Tareas

- [x] **T1 — Preferencia de versión limpia en `track-matcher` (`selectBestTrackMatch` y `deduplicateTracks`)**
  - `cubre:` CA-1, CA-2, CA-3
  - `archivos:` `src/catalog/track-matcher.types.ts`, `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Añade `explicit?: boolean | null` a `TrackMatchCandidate` y `DeduplicableTrack`, `preferClean?: boolean` a `TrackMatchOptions` y el tipo `TrackDeduplicateOptions` (`{ preferClean?: boolean }`) como segundo parámetro opcional de `deduplicateTracks`. Cuando `preferClean` es `true`, prioriza candidatos válidos por nivel de limpieza (`explicit === false` > `explicit == null` > `explicit === true`) antes de desempatar por puntuación y `compareTrackQuality`, manteniendo todos los umbrales, el rechazo de junk/variantes no pedidas y la selección del candidato explícito cuando es el único válido. Sin `preferClean` (o `false`), preserva exactamente el comportamiento actual. Añade pruebas unitarias con fixtures realistas (`HUMBLE.`, `Still D.R.E.`, junk limpio, solo explícito, niveles `false`/`null`/`true` y deduplicación).

- [x] **T2 — Exclusión de candidatos explícitos en `ItunesClient.findFallback`**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/catalog/itunes.types.ts`, `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Añade `allowExplicit?: boolean` a `ItunesSearchOptions`. Cuando `options.allowExplicit === false`, `ItunesClient.findFallback` descarta candidatos marcados con `explicit === true` tras `filterRequestedVersion` y activa `preferClean: true` en `selectBestTrackMatch` para priorizar `explicit === false` (`notExplicit`/`cleaned`) sobre `explicit === null`. Si solo existen candidatos explícitos, retorna `null` sin adjuntar preview ni portada explícitos; sin la opción o con `allowExplicit: true`, mantiene intacto el comportamiento actual. Añade pruebas unitarias offline en `itunes.client.spec.ts` cubriendo pares positivos y opuestos.

- [x] **T3 — Opción `allowExplicit` en `CatalogService` e integración offline completa**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/catalog.module.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Añade `allowExplicit?: boolean` a `CatalogResolveOptions`. Cuando `options.allowExplicit === false`, `CatalogService.resolveBatch` activa `preferClean: true` en `selectBestTrackMatch` (Fase 1) y `deduplicateTracks`, propaga `{ ...options.itunesOptions, allowExplicit: false }` a `ItunesClient.findFallback` (Fase 2) y aplica guardia defensiva en `completeTrack` para descartar cualquier fallback marcado `explicit === true` (conservando `previewUrl: null`, `previewSource: 'none'`, `fallbackUsedCount` sin incrementar y sin atribución de iTunes). Cuando `allowExplicit` se omite o es `true`, preserva intacto el comportamiento actual y los argumentos reenviados. Añade pruebas unitarias en `catalog.service.spec.ts` e integración DI offline en `catalog.module.spec.ts` con `HUMBLE.`, `Still D.R.E.`, pista solo explícita y fallback de iTunes limpio vs explícito.

- [x] **T4 — Cierre de auditoría (Gate 2): omitir fallback en pistas explícitas, JSDoc y firma explícita en `compareCandidates`**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.types.ts`, `src/catalog/track-matcher.ts`, `src/catalog/catalog.service.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (H1) Con `allowExplicit: false`, omite el fallback de iTunes para pistas explícitas de Deezer tanto en el filtro de Fase 2 como defensivamente en `completeTrack`, evitando cruzar preview/portada limpia sobre una pista `explicit: true` y ahorrando cuota de iTunes. (H2) Documenta en JSDoc que `allowExplicit: false` prevalece sobre `matchOptions.preferClean` e `itunesOptions.allowExplicit` (el contrato ya cuenta con test en `catalog.service.spec.ts`). (H3) Hace explícito el argumento `scoreDifference` en `compareCandidates` y pasa `0` desde `deduplicateTracks`.
