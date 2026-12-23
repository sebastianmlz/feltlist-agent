# Requirements — 002-track-matcher

## Objetivo

Implementar el normalizador, evaluador de similitud y deduplicador determinista local (`src/catalog/track-normalizer.ts`, `src/catalog/track-matcher.ts`) para verificar candidatos devueltos por búsquedas planas de Deezer e iTunes contra el `{ artist, title }` propuesto por el LLM, evitando que covers, karaokes, versiones no deseadas o canciones duplicadas entren en una playlist.

## Alcance

- **Incluye:**
  - Normalización determinista de texto musical: descomposición Unicode y eliminación de diacríticos (incluyendo letras latinas especiales como `ø`, `æ`, `œ`, `ß`, `ł`, `đ`, y preservación de scripts no latinos), casing, puntuación y conectores (`&`, `+`), prefijo inicial `The` en artistas, sufijos de colaboración (`feat.`, `ft.`, `featuring`, `(with ...)`), y etiquetas benignas de edición (`Remastered`, `2011 Remaster`, `Radio Edit`, `Album Version`, `Original Mix`, `Deluxe`, `Explicit`, `Clean`).
  - Detección de variantes **junk** (penalizadas siempre: `karaoke`, `tribute`, `cover`, `lullaby`, `eight_bit`) y variantes **condicionales** (penalizadas solo si la propuesta no las solicita: `live`, `acoustic`, `remix`, `instrumental`, `sped_up`, `slowed`, `demo`; incluye `en vivo`, `ao vivo`, `en directo` y `acústico`).
  - Scoring difuso y selección determinista (`scoreTrackCandidate`, `selectBestTrackMatch`) sobre candidatos genéricos (`TrackMatchCandidate`, compatible directamente con `DeezerTrack` y el futuro `ItunesTrack`), con rechazo limpio (`null`) por debajo de los umbrales de confianza y desempate por calidad de metadatos.
  - Deduplicación determinista y pura (`deduplicateTracks`) por `isrc` normalizado **y** por clave fallback normalizada `artist::title`, conservando un único track ganador por canción (sin mezclar campos entre distintos IDs) según prioridad de calidad (`previewUrl` > `coverUrl` > `isrc` > `album` no vacío > mayor `rank` > orden original).
  - Exportación pública desde `src/catalog/index.ts` y suite de pruebas unitarias 100% determinista y offline (`src/catalog/track-normalizer.spec.ts`, `src/catalog/track-matcher.spec.ts`).
- **No incluye (para después):**
  - Cliente HTTP de iTunes Search API (`#8` — `003-itunes-fallback`).
  - `CatalogService` con cola de concurrencia, fallback condicional a iTunes y atribución (`#9` — `004-catalog-service`).
  - Filtrado de contenido explícito, duración `±5%` o balance de popularidad (`#13` — `validate_and_fit`).
  - Dependencias npm externas de fuzzy matching o llamadas de red.

## Criterios de aceptación

- **CA-1 (Normalización y detección de variantes):** Dado un artista, título o ISRC con acentos/diacríticos Unicode (incluyendo `ø`, `æ`, `œ`, `ß`, scripts no latinos), puntuación/símbolos, diferencias de mayúsculas, variaciones de `feat.`/`ft.`/`featuring`/`(with ...)`, prefijo `The` en artista o etiquetas benignas de edición (`Remastered`, `2011 Remaster`, `Radio Edit`, `Deluxe`, `Explicit`, `Clean`), cuando se invocan las funciones de normalización y extracción de variantes, entonces producen claves canónicas consistentes e idempotentes, normalizan el ISRC (sin guiones ni espacios, en mayúsculas, o `null` si vacío), generan claves fallback `artist::title[::<variantes condicionales>]`, detectan variantes junk y condicionales sin falsos positivos en títulos/artistas legítimos (ej. `Live Forever`, `Under Cover of Darkness`, `Sleeping With Sirens`), y nunca vacían un texto cuyo único contenido sea una palabra de etiqueta.
- **CA-2 (Selección de estudio, variantes condicionales y rechazo por baja confianza):** Dado un `{ artist, title }` propuesto y una lista de candidatos de Deezer o iTunes, cuando se invoca `scoreTrackCandidate` o `selectBestTrackMatch`, entonces selecciona la versión de estudio (o remaster benigno) por encima de versiones `karaoke`, `cover`, `tribute`, `lullaby`, `8-bit` o variantes no-estudio no solicitadas (`live`, `acoustic`, `remix`, `instrumental`, `sped up`, `slowed`), permite y prioriza una variante condicional únicamente cuando la propuesta la solicita explícitamente (penalizando siempre las variantes junk), desempata puntuaciones iguales por calidad de metadatos, y devuelve `null` de forma limpia cuando ningún candidato cumple los umbrales de confianza (`minScore`, `minArtistScore`, `minTitleScore`) o cuando la propuesta o la lista de candidatos están vacías.
- **CA-3 (Deduplicación por ISRC y `artist::title` preservando calidad):** Dado un arreglo de tracks resueltos con duplicados por `isrc` (insensible a casing/guiones/espacios) o por clave fallback normalizada `artist::title` (incluyendo original vs remaster con distinto ISRC y pares donde uno tiene `isrc` y el otro `isrc: null`), cuando se invoca `deduplicateTracks`, entonces devuelve un nuevo arreglo sin mutar la entrada, manteniendo el orden relativo de primera aparición y conservando exactamente un único track ganador (sin mezclar campos entre distintos IDs) elegido por prioridad estricta: `previewUrl` presente > `coverUrl` presente > `isrc` presente > `album` no vacío > mayor `rank` (`rank ?? popularityRank ?? 0`) > orden original.
- **CA-4 (Cobertura unitaria offline y exportación pública):** Dada la suite unitaria en `src/catalog/track-normalizer.spec.ts` y `src/catalog/track-matcher.spec.ts`, cuando se ejecuta `pnpm test`, entonces cubre unicode, scripts no latinos, puntuación, variaciones de `feat.`, remasters, karaoke/cover/tribute/lullaby/8-bit, live/acoustic/remix/instrumental/sped up/slowed, rechazo por umbral, desempate por calidad, deduplicación por ISRC y `artist::title`, y verifica que la API pública se re-exporta desde `src/catalog/index.ts`, sin llamadas HTTP ni dependencias externas.

## Casos límite y errores

- **Propuesta vacía o solo espacios** (`artist` o `title` vacío tras normalizar): `scoreTrackCandidate` devuelve `score: 0, matched: false`; `selectBestTrackMatch` devuelve `null`.
- **Lista de candidatos vacía (`[]`):** `selectBestTrackMatch` devuelve `null`; `deduplicateTracks([])` devuelve `[]`.
- **Opciones inválidas en `TrackMatchOptions`** (`NaN`, `Infinity`, negativos o `> 1`): se acotan/sanitizan al rango válido `[0, 1]` o recurren a los defaults seguros (`0.75`, `0.75`, `0.85`).
- **Títulos y artistas con falsos amigos:**
  - `Live Forever` (Oasis) o `Live and Let Die` (Wings) NO deben marcarse como variante `live`.
  - `Under Cover of Darkness` (The Strokes) o `Undercover Martyn` (Two Door Cinema Club) NO deben marcarse como variante `cover`.
  - `Tribute` (Tenacious D) como título completo NO debe quedar vacío ni marcarse falsamente como álbum tributo.
  - `Sleeping With Sirens` NO debe truncarse por la palabra `With` fuera de paréntesis/corchetes.
  - `The The` NO debe quedar vacío al normalizar el prefijo `The`.
- **Colaboradores:** `Bob Marley` y `Bob Marley & The Wailers`, o `Queen & David Bowie` y `Queen`, SÍ coinciden; `Queen` y `Queen Latifah` NO.
- **Otra canción del mismo artista:** `Someone Like You` / `Someone Like Me` y `Pt. 1` / `Pt. 2` NO coinciden.
- **Álbum homónimo:** `Lullaby` (The Cure) en el álbum `Lullaby` NO se marca como junk.
- **Nombres de solo símbolos:** `÷` y `!!!` coinciden únicamente consigo mismos.
- **Scripts no latinos** (japonés, coreano, cirílico, griego, árabe): se preservan sus letras, marcas y números Unicode (`\p{L}\p{M}\p{N}`) sin borrarlos al eliminar puntuación.
- **ISRC con formato variable o ausente:** `"us-rc1-76-07839"`, `" USRC17607839 "` y `"USRC17607839"` normalizan todos a `"USRC17607839"`; `""`, `"   "` o `null` normalizan a `null`.
- **Duplicado transitivo puente:** si un tercer track comparte `isrc` con un track previo y `artist::title` con otro track previo, todos se consolidan en un único ganador en la posición del primero visto sin dejar duplicados residuales.
- **Track sin clave deducible** (`isrc: null` y `artist` o `title` vacío tras normalizar): `buildTrackFallbackKey` devuelve `null`; `deduplicateTracks` conserva el track sin fusionarlo falsamente con otros registros vacíos.
- **`rank` / `popularityRank` ausente, negativo o no finito (`NaN`, `Infinity`):** se trata como `0` en la comparación de calidad.
