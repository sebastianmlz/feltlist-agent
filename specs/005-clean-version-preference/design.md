# Design — 005-clean-version-preference

## Contexto heredado (decisiones previas y arquitectura)

Este contexto proviene de `docs/architecture.md`, `AGENTS.md`, `specs/002-track-matcher/`, `specs/003-itunes-fallback/`, `specs/004-catalog-service/` y el análisis real del catálogo registrado en Engram (`#255`), y debe respetarse en la implementación (el implementador no tiene acceso a Engram):

- **Problema observado en catálogo real:** Con `GET /search?q=<artist> <title>&limit=3` en Deezer, canciones como `Kendrick Lamar - HUMBLE.` y `Dr. Dre - Still D.R.E.` devuelven tanto la versión explícita como la limpia dentro de los resultados. Como `selectBestTrackMatch` desempata por `score` y `compareTrackQuality` (`previewUrl` > `coverUrl` > `isrc` > `album` > `rank` > orden), suele ganar la versión explícita (mayor `rank` o primera posición), haciendo que luego `validate_and_fit` (`#13`) descarte la pista al aplicar el filtro estricto de `allowExplicit: false`.
- **Normalización de ediciones ya existente (`src/catalog/track-normalizer.ts`):** La regex `EDITION` ya reconoce y quita etiquetas delimitadas como `(Clean)`, `(Clean Version)`, `(Explicit)`, `(Radio Edit)` y `(Album Version)`, por lo que `HUMBLE. (Clean)` y `HUMBLE.` normalizan al mismo título base con `score = 1.0`.
- **Versión pedida obligatoria (`004` T5):** `filterRequestedVersion(proposal, candidates)` se ejecuta antes de `selectBestTrackMatch` tanto en `CatalogService` como en `ItunesClient` para impedir que una versión de estudio reemplace a un `En Vivo`/`Remix`/`Acoustic` pedido. Esta precedencia se mantiene intacta.
- **Metadato `explicit` en ambos proveedores:**
  - `DeezerTrack.explicit` es `boolean` (mapeado desde `explicit_lyrics` en `deezer.schema.ts`).
  - `ItunesTrack.explicit` e `ItunesFallbackResult.explicit` son `boolean | null` (mapeados desde `trackExplicitness` en `itunes.schema.ts`: `'explicit' → true`, `'notExplicit' | 'cleaned' → false`, ausente/nulo `→ null`).
- **Regla sin preview y atribución ToS (`004`):** Si ni Deezer ni iTunes aportan un preview usable, la pista se conserva con `previewUrl: null` y `previewSource: 'none'`. `fallbackUsedCount` y `attribution.itunes` (`"provided courtesy of iTunes"`) se activan **solo** si iTunes efectivamente rellenó `previewUrl` o `coverUrl` en al menos un track final.
- **Compatibilidad de tests existentes (`catalog.service.spec.ts`):** Existen aserciones estrictas que verifican `expect(findFallback).toHaveBeenCalledWith(..., undefined)` cuando el llamador no pasa `itunesOptions` ni `allowExplicit`. Por lo tanto, cuando `options.allowExplicit !== false`, `options.itunesOptions` y `options.matchOptions` deben pasar sin envolver en un objeto nuevo.

## Decisiones de diseño

- **Niveles de limpieza (`cleanlinessTier`) en `track-matcher` como mecanismo compartido:**
  - Se define una clasificación determinista de tres niveles sobre `explicit?: boolean | null`:
    - `explicit === false` → nivel `2` (confirmado limpio).
    - `explicit === null || explicit === undefined` → nivel `1` (sin marca).
    - `explicit === true` → nivel `0` (confirmado explícito).
  - En `selectBestTrackMatch(proposal, candidates, options?)`: cuando `options?.preferClean === true`, entre candidatos que ya cumplieron `breakdown.matched === true`, se compara primero el nivel de limpieza y, a igualdad de nivel, se aplican exactamente las reglas vigentes (`score` con `SCORE_EPSILON` y `compareTrackQuality`).
  - *Por qué:*
    1. Evita penalizar `scoreTrackCandidate` (que sigue reportando puntuación pura y mantiene `matched: true` para pistas explícitas cuando son la única opción, garantizando CA-2).
    2. Garantiza que cualquier versión limpia válida venza a una explícita incluso si la explícita tiene mayor `rank`, mayor `score` dentro del umbral o posee `previewUrl` en Deezer mientras la limpia no (CA-1).
    3. Rechaza automáticamente candidatos limpios junk o variantes no pedidas porque siguen debiendo pasar `breakdown.matched === true`.
    4. Conserva el índice real `index` del candidato dentro del arreglo original en `TrackMatchResult` en una sola pasada.
    5. Reutiliza exactamente la misma regla en `deduplicateTracks(tracks, { preferClean: true })` para impedir que un duplicado explícito con mayor `rank` o preview pise a su par limpio dentro del mismo lote.
- **Exclusión estricta de `explicit === true` en `ItunesClient.findFallback` + guardia defensiva en `CatalogService.completeTrack`:**
  - En `ItunesClient.findFallback`, cuando `options.allowExplicit === false`:
    1. Tras `filterRequestedVersion`, se descartan todos los candidatos de iTunes con `track.explicit === true` antes de elegir preview o portada.
    2. Se invoca `selectBestTrackMatch` con `{ ...options.matchOptions, preferClean: true }` para que los candidatos confirmados limpios (`explicit === false`, es decir `'notExplicit'` / `'cleaned'`) prevalezcan sobre los no etiquetados (`explicit === null`).
  - En `CatalogService.completeTrack`, cuando `options.allowExplicit === false`:
    1. Se reenvía `{ ...options.itunesOptions, allowExplicit: false }` a `ItunesClient.findFallback`.
    2. Como defensa en profundidad (cubre mocks o clientes inyectados), si `fallback?.explicit === true`, se descarta el fallback y se retorna `false` sin mutar `track.previewUrl`, `track.coverUrl` ni `track.previewSource`.
  - *Por qué:* Mantiene consistencia total entre tests unitarios con `ItunesClient` mockeado y tests integrados con `ItunesClient` real, impide adjuntar previews explícitos (y portadas explícitas con *Parental Advisory*) a pistas limpias, y conserva la pista con `previewUrl: null` y `previewSource: 'none'` si iTunes solo ofrece la versión explícita.
- **Sin cambios en el comportamiento por defecto (CA-3):**
  - `allowExplicit` se interpreta de forma opt-out estricta (`options.allowExplicit === false`). Si es `undefined` o `true`, `CatalogService`, `ItunesClient`, `selectBestTrackMatch` y `deduplicateTracks` ejecutan exactamente el flujo actual sin crear objetos de opciones innecesarios.
  - `DEEZER_DEFAULT_SEARCH_LIMIT` (`3`) e `ITUNES_DEFAULT_SEARCH_LIMIT` (`3`) no se modifican.

## Contratos e interfaces

### Módulos y archivos afectados

- `src/catalog/track-matcher.types.ts` — Añade `explicit?: boolean | null` a `TrackMatchCandidate` y `DeduplicableTrack`, `preferClean?: boolean` a `TrackMatchOptions` y exporta `TrackDeduplicateOptions`.
- `src/catalog/track-matcher.ts` — Aplica preferencia por nivel de limpieza en `selectBestTrackMatch` y `deduplicateTracks` cuando `preferClean === true`.
- `src/catalog/itunes.types.ts` — Añade `allowExplicit?: boolean` a `ItunesSearchOptions`.
- `src/catalog/itunes.client.ts` — Excluye `explicit === true` y activa `preferClean: true` en `findFallback` cuando `options.allowExplicit === false`.
- `src/catalog/catalog.types.ts` — Añade `allowExplicit?: boolean` a `CatalogResolveOptions`.
- `src/catalog/catalog.service.ts` — Propaga `allowExplicit === false` hacia `selectBestTrackMatch`, `deduplicateTracks` e `ItunesClient.findFallback`, más guardia defensiva en `completeTrack`.
- `src/catalog/index.ts` — No requiere cambios estructurales porque ya re-exporta con `export *` desde `catalog.types.ts`, `itunes.types.ts` y `track-matcher.types.ts`.

### Firmas y tipos exportados

#### `src/catalog/track-matcher.types.ts`

```ts
export interface TrackMatchCandidate {
  artist: string;
  title: string;
  album?: string;
  durationSec?: number;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
  isrc?: string | null;
  /** Indicador opcional de contenido explícito (`false` limpio, `true` explícito, `null`/`undefined` desconocido). */
  explicit?: boolean | null;
}

export interface TrackMatchOptions {
  /** Umbral mínimo de puntuación combinada [0..1] (default: 0.75). */
  minScore?: number;
  /** Piso mínimo de similitud de artista [0..1] (default: 0.75). */
  minArtistScore?: number;
  /** Piso mínimo de similitud de título [0..1] (default: 0.85). */
  minTitleScore?: number;
  /** Si es `true`, prioriza candidatos limpios (`explicit === false`) sobre desconocidos (`null`/`undefined`) y explícitos (`true`) antes de desempatar por score/calidad. */
  preferClean?: boolean;
}

export interface TrackDeduplicateOptions {
  /** Si es `true`, prioriza pistas limpias (`explicit === false`) sobre desconocidas (`null`/`undefined`) y explícitas (`true`) antes de `compareTrackQuality`. */
  preferClean?: boolean;
}

export interface DeduplicableTrack {
  isrc: string | null;
  artist: string;
  title: string;
  album?: string;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
  explicit?: boolean | null;
}
```

#### `src/catalog/track-matcher.ts`

```ts
export function selectBestTrackMatch<T extends TrackMatchCandidate>(
  proposal: TrackProposal,
  candidates: readonly T[],
  options?: TrackMatchOptions,
): TrackMatchResult<T> | null;

export function deduplicateTracks<T extends DeduplicableTrack>(
  tracks: readonly T[],
  options?: TrackDeduplicateOptions,
): T[];
```

Contrato de comportamiento:
- `scoreTrackCandidate` no cambia sus cálculos ni umbrales.
- `selectBestTrackMatch`:
  - Cuando `options?.preferClean === true`: solo compiten candidatos con `breakdown.matched === true`; un nivel de limpieza superior (`false` = `2` > `null`/`undefined` = `1` > `true` = `0`) vence siempre a uno inferior; en empate de nivel, desempata por `breakdown.score` (tolerancia `SCORE_EPSILON`) y luego `compareTrackQuality` (conservando el primero en empate total).
  - Cuando `options?.preferClean` es `false` o `undefined`: idéntico al comportamiento actual.
- `deduplicateTracks`:
  - Mantiene intacta la agrupación transitiva por `normalizeIsrc(isrc)` y `buildTrackFallbackKey(artist, title)` y el orden original de primera aparición del grupo.
  - Cuando `options?.preferClean === true`: elige el ganador de cada grupo comparando primero el nivel de limpieza (`false` > `null`/`undefined` > `true`) y luego `compareTrackQuality`.
  - Cuando `options?.preferClean` es `false` o `undefined`: idéntico al comportamiento actual.

#### `src/catalog/itunes.types.ts` y `src/catalog/itunes.client.ts`

```ts
export interface ItunesSearchOptions {
  /** Cantidad de candidatos a pedir (entero acotado a 1..25; default: 3). */
  limit?: number;
  /** Override opcional del timeout en ms (default: AppConfigService.httpTimeoutMs). */
  timeoutMs?: number;
  /** Override opcional de umbrales pasados a selectBestTrackMatch. */
  matchOptions?: TrackMatchOptions;
  /** Si es `false`, excluye candidatos marcados como explícitos (`explicit === true`) y prioriza los limpios (`explicit === false`). */
  allowExplicit?: boolean;
}
```

Contrato de comportamiento en `ItunesClient.findFallback(query, options?)`:
- Cuando `options?.allowExplicit === false`:
  - Aplica `filterRequestedVersion(proposal, tracks)` y luego filtra `track.explicit !== true`.
  - Ejecuta `selectBestTrackMatch` con `{ ...options.matchOptions, preferClean: true }` tanto para preview como para portada.
  - Mantiene la prioridad de preview sobre portada. Si ningún candidato no explícito aporta el campo faltante, retorna `null`.
- Cuando `options?.allowExplicit` es `undefined` o `true`: idéntico al comportamiento actual.

#### `src/catalog/catalog.types.ts` y `src/catalog/catalog.service.ts`

```ts
export interface CatalogResolveOptions {
  /** Límite de peticiones simultáneas en vuelo (entero acotado a 1..20; default: AppConfigService.catalogConcurrency). */
  concurrency?: number;
  /** Opciones opcionales reenviadas a DeezerClient.searchTracks. */
  deezerOptions?: DeezerSearchOptions;
  /** Opciones opcionales reenviadas a ItunesClient.findFallback. */
  itunesOptions?: ItunesSearchOptions;
  /** Umbrales opcionales pasados a selectBestTrackMatch sobre resultados de Deezer. */
  matchOptions?: TrackMatchOptions;
  /** Si es `false`, prefiere versiones limpias en Deezer/deduplicación y evita adjuntar fallbacks explícitos de iTunes (default: comportamiento actual). */
  allowExplicit?: boolean;
}
```

Contrato de comportamiento en `CatalogService.resolveBatch(proposals, options?)`:
- Si `options?.allowExplicit === false`:
  - **Fase 1 (`searchDeezer`):** llama a `selectBestTrackMatch` con `{ ...options.matchOptions, preferClean: true }` sobre `filterRequestedVersion(query, candidates)` (dentro del `try/catch` existente).
  - **Deduplicación:** llama a `deduplicateTracks(matchedTracks, { preferClean: true })`.
  - **Fase 2 (`completeTrack`):** llama a `itunesClient.findFallback(query, { ...options.itunesOptions, allowExplicit: false })`. Si el resultado retornado tiene `fallback?.explicit === true`, descarta el fallback y retorna `false` (no modifica `previewUrl`, `coverUrl` ni `previewSource`, no suma a `fallbackUsedCount` ni activa `attribution.itunes`).
- Si `options?.allowExplicit` es `undefined` o `true`:
  - Reenvía `options?.matchOptions` y `options?.itunesOptions` sin envolver ni modificar, y llama a `deduplicateTracks(matchedTracks)` sin `preferClean`.

### Códigos de error

- No se introducen ni modifican códigos de error. `CATALOG_UNAVAILABLE` (`503`), `unresolved` (`invalid_proposal`, `not_found`, `no_match`, `deezer_error`) y la degradación silenciosa de iTunes se mantienen sin cambios.

## Pruebas

### Fixtures realistas y pares positivos/opuestos obligatorios

Todas las pruebas deben ser 100% offline usando fixtures realistas (en particular `Kendrick Lamar - HUMBLE.` y `Dr. Dre - Still D.R.E.` junto a colaboraciones, variantes junk y respuestas de iTunes con `trackExplicitness: 'explicit' | 'notExplicit' | 'cleaned' | null`) y cubrir tanto el endurecimiento como los casos válidos que deben seguir pasando:

1. **Matcher y deduplicador (`src/catalog/track-matcher.spec.ts` — CA-1, CA-2, CA-3):**
   - `selectBestTrackMatch` con `preferClean: true`:
     - `Kendrick Lamar - HUMBLE.`: explícito (`rank: 980000`, primero en la lista) vs limpio (`rank: 620000`, segundo) → gana el limpio con su `index` real (`1`).
     - `Dr. Dre - Still D.R.E.`: explícito con `score: 1.0` y `previewUrl` vs limpio con colaborador (`Dr. Dre & Snoop Dogg`, `Still D.R.E. (Clean)`, `score < 1.0`, `previewUrl: null`) → gana el limpio.
     - Múltiples candidatos limpios válidos → desempata por `score` y `compareTrackQuality` (preview/rank).
     - `explicit: false` vs `explicit: null` → gana `explicit: false`; `explicit: null` vs `explicit: true` → gana `explicit: null`.
     - **Caso opuesto (CA-2):** solo existe candidato explícito → retorna el explícito (`explicit: true`).
     - **Caso opuesto (CA-2 / seguridad de matching):** candidato limpio es karaoke/cover o variante no pedida (`Live`) y el explícito es la versión de estudio real → rechaza el junk/live limpio y devuelve el explícito real (`explicit: true`).
     - **Caso opuesto (CA-3):** sin `preferClean` (o `preferClean: false`), en el mismo fixture de `HUMBLE.` y `Still D.R.E.`, sigue ganando el explícito con mayor `rank`/`score`/`previewUrl`.
   - `deduplicateTracks` con `{ preferClean: true }`:
     - Duplicado por `artist::title` (distinto ISRC) entre explícito (mayor `rank`, con `previewUrl`) y limpio (menor `rank`, sin `previewUrl`) → sobrevive el limpio conservando el orden de primera aparición del grupo.
     - **Caso opuesto (CA-3):** sin `{ preferClean: true }`, el mismo par sigue conservando al de mayor calidad (`previewUrl`/`rank`), sin cambios.

2. **Cliente iTunes (`src/catalog/itunes.client.spec.ts` — CA-3, CA-4):**
   - Con `{ allowExplicit: false }`:
     - iTunes devuelve `[explicit ('explicit'), clean ('cleaned')]` o `[explicit, notExplicit]` → selecciona el limpio y devuelve su preview `.m4a`.
     - iTunes devuelve `[unknown (trackExplicitness: null), clean ('notExplicit')]` → prioriza el confirmado limpio (`explicit: false`).
     - iTunes devuelve solo `[unknown (trackExplicitness: null)]` → lo acepta (no está marcado como explícito).
     - **Caso opuesto (CA-4):** iTunes devuelve solo `[explicit ('explicit')]` (faltando `previewUrl`, faltando `coverUrl` o faltando ambos) → retorna `null`.
     - Compatibilidad con versión pedida (`En Vivo`): si se pide `En Vivo` y el único candidato limpio es de estudio mientras el `En Vivo` es explícito, retorna `null` (nunca sustituye por estudio).
   - **Caso opuesto (CA-3):** sin `allowExplicit` o con `{ allowExplicit: true }`, un candidato `trackExplicitness: 'explicit'` con mejor coincidencia/orden sigue seleccionándose normalmente.

3. **Servicio de catálogo (`src/catalog/catalog.service.spec.ts` — CA-1, CA-2, CA-3, CA-4):**
   - **CA-1:** Con `{ allowExplicit: false }`, `HUMBLE.` y `Still D.R.E.` eligen la versión limpia de Deezer aunque la explícita tenga mayor `rank`, mejor `score` o `previewUrl` de Deezer; también preserva la limpia si un duplicado del lote resolvió a explícita.
   - **CA-2:** Con `{ allowExplicit: false }`, si Deezer solo tiene la versión explícita (o la opción limpia es karaoke/live), `resolveBatch` devuelve el track con `explicit: true` en `tracks` (no en `unresolved`), listo para el filtro de `#13`.
   - **CA-3:** Sin `allowExplicit` y con `{ allowExplicit: true }`, los mismos lotes eligen la versión explícita de mayor calidad y reenvían `options.itunesOptions` sin envolver (`undefined` si no se pasó).
   - **CA-4:** Con `{ allowExplicit: false }` y pista limpia sin preview en Deezer:
     - Verifica que `itunesClient.findFallback` recibe `{ ...options.itunesOptions, allowExplicit: false }`.
     - Si `findFallback` (mockeado) retorna un resultado con `explicit: true` → `CatalogService` NO adjunta `previewUrl`, conserva `previewUrl: null`, `previewSource: 'none'`, `fallbackUsedCount: 0`, `missingPreviewCount: 1` y `attribution` sin bloque `itunes`.
     - Si `findFallback` retorna un resultado limpio (`explicit: false`) o sin etiqueta (`explicit: null`) → sí adjunta `previewUrl`, marca `previewSource: 'itunes'`, suma `fallbackUsedCount: 1` y activa `attribution.itunes`.
     - Si `allowExplicit` se omite o es `true` → un fallback con `explicit: true` sí se adjunta como antes.

4. **Integración DI offline (`src/catalog/catalog.module.spec.ts` — CA-1, CA-2, CA-3, CA-4):**
   - Flujo completo con `CatalogService` + `DeezerClient` real + `ItunesClient` real (solo `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` mockeados) ejecutando `resolveBatch(..., { allowExplicit: false })` sobre un lote con:
     - `Kendrick Lamar - HUMBLE.` (Deezer devuelve explícita + limpia sin preview; iTunes devuelve explícita + limpia `'cleaned'` → resuelve limpia con preview limpio de iTunes).
     - `Dr. Dre - Still D.R.E.` (Deezer devuelve explícita + limpia sin preview; iTunes devuelve solo explícita `'explicit'` → resuelve limpia con `previewUrl: null`, `previewSource: 'none'`).
     - Una canción solo disponible en versión explícita en Deezer → resuelve con `explicit: true` (CA-2).
   - Caso opuesto en el mismo escenario sin `allowExplicit`: confirma que el comportamiento por defecto elige las versiones explícitas de mayor ranking/calidad sin regresiones (CA-3).

### Distribución de tests

- **Unitarios (`src/catalog/track-matcher.spec.ts`):** cubre CA-1, CA-2 y CA-3 a nivel de matcher y deduplicador.
- **Unitarios (`src/catalog/itunes.client.spec.ts`):** cubre CA-3 y CA-4 a nivel de cliente iTunes.
- **Unitarios (`src/catalog/catalog.service.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4 a nivel de `CatalogService` con clientes mockeados.
- **Integración DI offline (`src/catalog/catalog.module.spec.ts`):** cubre CA-1..CA-4 de extremo a extremo con `DeezerClient` e `ItunesClient` reales y HTTP mockeado.
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para asegurar cero regresiones en `AppModule`.
- **Mocks / Fakes:** en `catalog.service.spec.ts` se mockean `DeezerClient.searchTracks` e `ItunesClient.findFallback`; en `itunes.client.spec.ts` y `catalog.module.spec.ts` se mockea únicamente la frontera HTTP (`FetchLike` / `DEEZER_FETCH_TOKEN` / `ITUNES_FETCH_TOKEN`) con `Response` reales de Node 22. **Nunca** realizar llamadas reales a Deezer ni a iTunes.
