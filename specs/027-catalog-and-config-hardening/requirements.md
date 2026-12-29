# Requirements — 027-catalog-and-config-hardening

## Objetivo

Endurecer cuatro fronteras críticas de validación y normalización del catálogo y la configuración HTTP (issues `#111`, `#112`, `#113` y `#114`):

1. Distinguir resultados vacíos legítimos de respuestas de Deezer con todos sus ítems corruptos y contabilizar descartes parciales sin exponer payloads (`#111`).
2. Validar el formato ISO 3901 de los ISRC antes de usarlos como identidad en deduplicación, respuesta HTTP y evaluación (`#112`).
3. Definir y aplicar una política determinista para pistas con duración `0` (desconocida), evitando tratarlas como pistas con duración verificada (`#113`).
4. Validar y canonicalizar `CORS_ORIGINS` en el arranque rechazando entradas ambiguas y documentando ejemplos válidos (`#114`).

## Alcance

- **Incluye:**
  - Separación entre `data: []` (vacío) y `data` no vacío con todos los elementos inválidos en `parseDeezerSearchResponse`, con conteo de ítems descartados en lotes mixtos (métrica + log estructurado sin volcar payloads) y propagación a `503 CATALOG_UNAVAILABLE` sin segunda llamada a Gemini cuando todo el proveedor falla por formato (`#111`).
  - Validación ISO 3901 (`^[A-Z]{2}[A-Z0-9]{3}\d{7}$`) en `normalizeIsrc`, conservación de pistas con `isrc: null` ante placeholders o valores inválidos, normalización en ingesta/ensamblado y alineación de `PlaylistTrackDto`, `openapi/openapi.json` y `evaluateNoDuplicates` (`#112`).
  - Política de rechazo de pistas con `durationSec <= 0` (duración desconocida) en selección de catálogo (`CatalogService`) y validación/ajuste (`validate_and_fit`, `selectTracksByCount`, `fitTracksToDurationAndPopularity`, `selectTracksByDurationAndPopularity`), con registro de causa del descarte (`unknown_duration` / `all_tracks_unknown_duration`) (`#113`).
  - Validación y canonicalización de `CORS_ORIGINS` en `src/config/env.schema.ts`, pruebas de preflight E2E con orígenes canonicalizados y documentación de ejemplos válidos en `.env.example` y `README.md` (`#114`).
- **No incluye (para después):**
  - Cambios al formato o algoritmo de matching de iTunes (`itunes.schema.ts`) más allá de mantener su comportamiento actual.
  - Consulta a fuentes secundarias para rellenar duraciones faltantes (`durationSec === 0`) cuando Deezer reporta `0`.
  - Soporte de patrones wildcard o subdominios dinámicos en `CORS_ORIGINS`.

## Criterios de aceptación

- **CA-1 (`#111` — Separación de `data` vacío vs lote inválido y conteo de descartes en Deezer):**
  - Dado un payload de búsqueda de Deezer con `data: []`, cuando se parsea la respuesta, entonces retorna una lista vacía sin lanzar error y `CatalogService` clasifica la propuesta como `not_found`.
  - Dado un payload de Deezer con `data` no vacío donde **todos** los elementos incumplen el esquema, cuando se parsea la respuesta, entonces lanza `DeezerClientError('INVALID_RESPONSE', ...)` y `CatalogService` clasifica la propuesta como `deezer_error` (métrica `invalid_output`).
  - Dado un payload de Deezer mixto (ítems válidos e inválidos en `data`), cuando `DeezerClient` procesa la respuesta, entonces conserva las pistas válidas y contabiliza la cantidad exacta de ítems descartados mediante `PipelineMetricsRecorder.recordDegradation` (`reason: 'invalid_output'`, `count`) y log estructurado (`code: 'INVALID_RESPONSE_ITEMS'`, `count`), sin volcar ningún payload ni dato crudo de los ítems.
  - Dado un flujo completo donde todas las búsquedas de Deezer fallan por formato (`data` no vacío con todos los elementos inválidos), cuando corre `CatalogService` / grafo de playlists, entonces responde `503 CATALOG_UNAVAILABLE` y no realiza una segunda llamada a Gemini (`fill_gaps` no se ejecuta).

- **CA-2 (`#112` — Validación ISO 3901 de ISRC antes de deduplicar y alineación DTO/evaluador):**
  - Dado un ISRC con separadores o minúsculas pero formato ISO 3901 válido (p. ej. `us-rc1-76-07839`, `GB DUW 00 00059`), cuando se normaliza con `normalizeIsrc`, entonces devuelve la cadena canónica de 12 caracteres en mayúsculas (`USRC17607839`, `GBDUW0000059`).
  - Dado un ISRC marcador o inválido (p. ej. `N/A`, `UNKNOWN`, `NONE`, `000000000000`, `US-123`, `USRC1760783X`), cuando se ingesta en `parseDeezerSearchResponse` o se normaliza con `normalizeIsrc`, entonces devuelve `null` y conserva la pista con `isrc: null`.
  - Dadas dos canciones distintas cuyos datos crudos comparten el mismo marcador inválido (p. ej. ambas con `N/A` o `000000000000`), cuando pasan por `groupTracksByIdentity` / `deduplicateTracks`, entonces NO se fusionan; mientras que duplicados reales (mismo ISRC válido con o sin separadores, o misma clave fallback artista/título) sí se deduplican.
  - Dado el contrato HTTP y los evaluadores offline, cuando se revisa `PlaylistTrackDto.isrc` (y `openapi/openapi.json`) y `evaluateNoDuplicates`, entonces el DTO documenta el patrón ISO 3901 nullable y el evaluador no marca como duplicadas canciones distintas con marcadores inválidos pero sí detecta duplicados reales por ISRC válido normalizado.

- **CA-3 (`#113` — Política determinista para pistas con duración `0`):**
  - Dada una pista de Deezer con `duration: 0`, cuando se parsea en `deezer.schema.ts`, entonces se acepta como metadato incompleto (no dispara `INVALID_RESPONSE` de CA-1) y se trata como duración desconocida en las etapas de catálogo y validación.
  - Dado un lote de candidatos de Deezer para una propuesta, cuando existen candidatos con `durationSec === 0` y candidatos con `durationSec > 0`, entonces `CatalogService` ignora los de duración `0` al elegir el mejor match; si los únicos candidatos compatibles con la propuesta tienen `durationSec === 0`, la propuesta queda sin resolver con motivo `unknown_duration` y se registra degradación (`reason: 'unknown_duration'`) y log estructurado (`code: 'UNKNOWN_DURATION'`).
  - Dado un pool de `ResolvedCatalogTrack` en `validate_and_fit` que contiene pistas con `durationSec <= 0` (o no finita), cuando corre `filterEligibleTracks` o cualquiera de los selectores (`selectTracksByCount`, `fitTracksToDurationAndPopularity`, `selectTracksByDurationAndPopularity`), entonces ninguna pista de duración `0` es seleccionada ni contada como pista de duración verificada en:
    - selección solo por cantidad (explícita o rango por defecto `10–15`),
    - selección solo por duración (incluso cuando la suma del pool válido queda por debajo de `minDurationSec`),
    - selección combinada (cantidad + duración),
    - pool completo con ceros.
  - Dado un pool donde todas las pistas resueltas tienen `durationSec === 0`, cuando corre `validate_and_fit`, entonces devuelve `validatedTracks: []`, `gapReport.satisfied = false` y `gapReport.reason = 'all_tracks_unknown_duration'` (o `'all_tracks_filtered'` si además hubo rechazos por contenido explícito o artista excluido), registrando la degradación `unknown_duration`; si `assemble_response` recibe `validatedTracks: []`, responde `422 INSUFFICIENT_TRACKS` propagando ese motivo.

- **CA-4 (`#114` — Validación, canonicalización y documentación de `CORS_ORIGINS`):**
  - Dada la variable `CORS_ORIGINS`, cuando `parseEnv` la procesa, entonces:
    - acepta orígenes `http:` y `https:`, normalizando mayúsculas de esquema/host, eliminando barra final única en raíz (`https://app.example/` → `https://app.example`) y puertos por defecto (`http://app.example:80` → `http://app.example`, `https://app.example:443` → `https://app.example`), preservando puertos no estándar (`http://localhost:3000` → `http://localhost:3000`) y deduplicando entradas equivalentes en orden;
    - rechaza (fail-fast con mensaje legible citando `CORS_ORIGINS`) listas vacías, esquemas no HTTP(S), rutas distintas de raíz (`/app`, `//`), credenciales (`user:pass@`, `user@`, `@`), query (`?`, incluso `?` vacío), fragmentos (`#`, incluso `#` vacío), wildcards (`*`) y listas mixtas donde al menos una entrada sea inválida.
  - Dado un servidor configurado con `CORS_ORIGINS` que incluye barra final o puerto por defecto (p. ej. `https://app.example:443/`), cuando recibe un preflight `OPTIONS` con `Origin: https://app.example`, entonces responde `204` con `Access-Control-Allow-Origin: https://app.example`, mientras que un origen no listado es rechazado.
  - Dado `.env.example` y `README.md`, entonces documentan el formato y ejemplos válidos de `CORS_ORIGINS`.

## Casos límite y errores

- **Deezer `data` con `null`, primitivos o campos faltantes:** si coexisten con al menos un ítem válido, se descartan y contabilizan sin fallar la búsqueda; si todos los ítems de `data` son inválidos y `data.length > 0`, se lanza `DeezerClientError('INVALID_RESPONSE')`.
- **Deezer `data` con un único ítem válido de `duration: 0`:** NO es `INVALID_RESPONSE` (`503`); es metadato de duración desconocida (`unknown_duration` → `422 INSUFFICIENT_TRACKS` si no hay pistas válidas tras el flujo completo).
- **Deezer devuelve error parcial de formato (solo algunas propuestas fallan con `INVALID_RESPONSE`):** se degradan solo esas propuestas como `deezer_error` y se conservan las demás pistas válidas; `503 CATALOG_UNAVAILABLE` aplica únicamente cuando fallan **todas** las propuestas válidas del lote.
- **ISRC con guiones, espacios o minúsculas vs placeholders:** `us-rc1-76-07839` y `USRC17607839` representan la misma identidad; `N/A`, `UNKNOWN`, `000000000000`, `---` se convierten en `null` y jamás enlazan canciones distintas.
- **Pista con `durationSec: 0` mezclada con `explicit: true` o artista excluido:** si una pista viola múltiples reglas, `filterEligibleTracks` contabiliza cada causa aplicable y la agrega una sola vez a `rejectedTracks`; `resolveGapReason` reporta `'all_tracks_filtered'` cuando hay más de una causa de rechazo con pool vacío.
- **`CORS_ORIGINS` con `?`, `#` o `@` vacíos:** entradas como `https://app.example?`, `https://app.example#` o `https://@app.example` (que `new URL()` podría normalizar silenciosamente) deben rechazarse explícitamente como ambiguas.
- **Todas las pruebas corren 100% offline con dobles locales** (nunca llamadas reales a Gemini, Deezer o iTunes).
