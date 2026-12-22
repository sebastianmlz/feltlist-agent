# Tasks — 004-catalog-service

- Issue: #9
- Rama: feat/004-catalog-service

## Tareas

- [x] **T1 — Tipos del servicio de catálogo y ejecutor de concurrencia acotada**
  - `cubre:` CA-1, CA-4, CA-5
  - `archivos:` `src/catalog/catalog.types.ts`, `src/catalog/concurrency.ts`, `src/catalog/concurrency.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Define constantes (`CATALOG_DEFAULT_CONCURRENCY`, `CATALOG_MIN_CONCURRENCY`, `CATALOG_MAX_CONCURRENCY`, `PREVIEW_SOURCES`, `CATALOG_PROVIDERS`, `UNRESOLVED_CATALOG_REASONS`, `DEEZER_ATTRIBUTION`, `ITUNES_ATTRIBUTION`) y contratos públicos (`CatalogTrackProposal`, `ResolvedCatalogTrack`, `UnresolvedCatalogProposal`, `CatalogResolutionStats`, `CatalogAttribution`, `CatalogResolveOptions`, `CatalogResolutionResult`). Implementa `normalizeConcurrency` y `mapWithConcurrency` sin dependencias externas con preservación de orden, límite estricto de tareas simultáneas y manejo limpio de errores; añade pruebas unitarias verificando lotes de 25 elementos, pico real de concurrencia (`> 1` y `<= limit`), entradas vacías, valores fuera de rango y propagación segura de errores.

- [x] **T2 — `CatalogService`: orquestación concurrente Deezer-first, deduplicación, fallback condicional a iTunes, stats y atribución**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `@Injectable() CatalogService` con `resolveBatch` en pipeline de dos fases acotadas por `AppConfigService.catalogConcurrency` (Fase 1: `DeezerClient.searchTracks` + `selectBestTrackMatch` tolerando fallos parciales y lanzando `DomainException('CATALOG_UNAVAILABLE', ..., 503)` únicamente si falla el 100% de las búsquedas válidas; deduplicación intermedia con `deduplicateTracks`; Fase 2: `ItunesClient.findFallback` estrictamente para sobrevivientes que necesiten `previewUrl` o `coverUrl`, sin sobrescribir campos existentes de Deezer). Conserva pistas sin preview con `previewUrl: null` y `previewSource: 'none'`, preserva `reason` opcional y `unresolved` ordenados, y calcula `stats` (`proposedCount`, `resolvedCount`, `fallbackUsedCount`, `missingPreviewCount`) y `attribution` ToS. Incluye suite unitaria offline con fixtures realistas y casos opuestos cubriendo lotes de 25 candidatos, concurrencia en ambas fases, fallback parcial/completo/nulo, deduplicación por ISRC y `artist::title` (incluyendo variantes condicionales), errores parciales y caída total.

- [x] **T3 — Módulo NestJS `CatalogModule`, registro en `AppModule`, barrel de `catalog` e integración DI offline**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/catalog/catalog.module.ts`, `src/catalog/index.ts`, `src/app.module.ts`, `src/catalog/catalog.module.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Crea `CatalogModule` registrando y exportando `DeezerClient`, `ItunesClient` y `CatalogService`, importa `CatalogModule` en `AppModule` y re-exporta la nueva API pública en `src/catalog/index.ts`. Añade `catalog.module.spec.ts` validando resolución DI en `CatalogModule` y `AppModule`, exportaciones del barrel y un flujo integrado 100% offline (`CatalogService` + `DeezerClient` + `ItunesClient` reales con únicamente `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` mockeados).

- [x] **T4 — Cierre de auditoría (Gate 2): error handling de Deezer/matcher, validación string, logs con `reason`, recorte de URLs y limpieza de helper de test**
  - `cubre:` CA-2, CA-4, CA-5
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/catalog.module.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (H1) En `searchDeezer`, capturar únicamente `DeezerClientError` como `deezer_error` (re-lanzar errores inesperados para no enmascarar bugs con `503 CATALOG_UNAVAILABLE`). (H2) Envolver `selectBestTrackMatch` dentro de `try/catch` por propuesta para que un fallo puntual registre `Logger.warn` y pase a `unresolved` (`'no_match'`) sin abortar el lote. (H3) Validar `typeof proposal.artist === 'string'` y `typeof proposal.title === 'string'` antes de `.trim()`. (O1) Incluir `error.reason` en `Logger.warn` cuando sea `DeezerClientError`. (O2) Normalizar `previewUrl` y `coverUrl` con `trim() || null` en `searchDeezer` y `completeTrack`. (O3) Eliminar la opción sin uso `maxRequestsPerWindow` de `createOfflineFetchModule` en `catalog.module.spec.ts`. Añadir tests unitarios tanto para los nuevos casos de error/validación como para los casos válidos que deben seguir pasando.

- [x] **T5 — Corrección posterior al merge: versión pedida y búsqueda en iTunes (#62)**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/catalog.service.ts`, `src/catalog/itunes.client.ts`, `src/catalog/track-matcher.ts`, `src/catalog/track-normalizer.ts` y sus specs
  - `complejidad:` media
  - Qué cambia y por qué: (1) Pedir `En Vivo`/`Remix` podía devolver la versión de estudio y, si el lote ya la tenía, la propuesta desaparecía al deduplicar; ahora queda como `no_match`. (2) El normalizador reconoce `Crimen En Vivo en Monterrey`, `... En Directo`, `... MTV Unplugged` sin delimitar y `(Directo)`, para no rechazar versiones en vivo auténticas. (3) iTunes se busca sin etiquetas de remaster o edición (`buildSearchTitle`). Límite conocido: `Live` o `Directo` sueltos al final del título no se reconocen, porque también forman parte de nombres de canciones (`Long Live`).
