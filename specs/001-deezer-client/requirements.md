# Requirements — 001-deezer-client

## Objetivo

Implementar el cliente HTTP de la **Deezer Public API** (`src/catalog/deezer.client.ts`) para buscar candidatos de canciones mediante consultas planas, extraer metadatos verificados (incluido `isrc` directamente desde `/search`) y clasificar errores de transporte o del proveedor de forma tipada y determinista.

## Alcance

- **Incluye:**
  - Cliente inyectable `DeezerClient` (`@Injectable()`) en `src/catalog/` usando `fetch` nativo de Node 22+ e inyectable vía token DI para testing offline.
  - Consulta a `GET /search?q=<artist> <title>&limit=3` con query plana (sin sintaxis entrecomillada), `limit` configurable (`1..25`, default `3`) y timeout por petición con `AbortController` basado en `AppConfigService.httpTimeoutMs`.
  - Validación y normalización con Zod v4 de la respuesta de Deezer (`/search`) hacia `DeezerTrack[]`: `deezerTrackId`, `isrc`, `title`, `artist`, `album`, `durationSec`, `rank`, `explicit`, `previewUrl`, `coverUrl`, `externalUrl`.
  - Manejo de resultados vacíos, ítems parcialmente malformados dentro de `data[]`, payloads `{ error }` de Deezer (incluido HTTP 200), HTTP 429/5xx, timeouts y fallos de red mediante `DeezerClientError`.
  - Pruebas unitarias 100% offline con respuestas HTTP mockeadas y exportación pública desde `src/catalog/index.ts`.
- **No incluye (para después):**
  - Matching difuso, normalización de títulos/artistas y deduplicación por ISRC (`#7` — `002-track-matcher`).
  - Fallback a iTunes Search API cuando falte preview o portada (`#8` — `003-itunes-fallback`).
  - Cola de concurrencia acotada, `CatalogService`, `CatalogModule` y registro en `AppModule` (`#9` — `004-catalog-service`).
  - Reintentos internos, caché de resultados o descarga/almacenamiento de archivos de audio (prohibido por ToS).
  - Llamadas a `/track/{id}` (innecesarias porque `/search` devuelve `isrc` directo) o extracción de `bpm`.

## Criterios de aceptación

- **CA-1 (Consulta plana y timeout configurable):** Dado un `DeezerSearchQuery` con `artist` y/o `title` no vacíos (incluyendo artistas con guiones o símbolos como `alt-J`), cuando se llama a `DeezerClient.searchTracks(query, options?)`, entonces realiza una única petición `GET <baseUrl>/search?q=<artist> <title>&limit=<limit>` con query plana (sin sintaxis `artist:"..." track:"..."`), `limit=3` por defecto (acotado al rango `1..25`), cabecera `Accept: application/json`, y `AbortController` configurado con `options?.timeoutMs` o `AppConfigService.httpTimeoutMs`, limpiando siempre el temporizador al terminar.
- **CA-2 (Extracción y normalización de metadatos + ISRC):** Dado un payload JSON válido de Deezer `/search` con arreglo `data`, cuando se parsea la respuesta, entonces cada track válido se transforma en `DeezerTrack` con `deezerTrackId` (`string`), `isrc` (`string | null`, convirtiendo vacío a `null` sin descartar el track), `title`, `artist`, `album`, `durationSec`, `rank`, `explicit`, `previewUrl` (`string | null`, convirtiendo vacío a `null`), `coverUrl` (`string | null`, priorizando `album.cover_xl` > `album.cover_big` > `album.cover_medium` > `null`) y `externalUrl`; los ítems individuales malformados dentro de `data[]` se omiten silenciosamente sin fallar el resto de la lista.
- **CA-3 (Resultados vacíos y manejo tipado de errores):** Dado una query vacía/solo espacios o una respuesta válida con `data: []`, cuando se llama a `searchTracks`, entonces devuelve `[]` (sin invocar `fetch` si la query está vacía). Dado un timeout (`AbortController`), error de red, respuesta HTTP 429, error HTTP no-2xx, cuerpo JSON inválido, envelope raíz malformado o payload de error de Deezer (`{ error: { code, message, type } }`, incluso con HTTP 200), entonces no realiza reintentos internos y lanza `DeezerClientError` con el `reason` exacto (`TIMEOUT`, `NETWORK_ERROR`, `RATE_LIMITED`, `HTTP_ERROR`, `API_ERROR` o `INVALID_RESPONSE`), `statusCode`/`deezerCode` cuando corresponda y `cause`.
- **CA-4 (Cobertura unitaria offline e inyectabilidad):** Dada la suite unitaria en `src/catalog/*.spec.ts`, cuando se ejecuta `pnpm test`, entonces valida todas las rutas felices, casos límite y errores del parser Zod y de `DeezerClient` (incluyendo inyección de dependencias NestJS con `DEEZER_FETCH_TOKEN`) sin realizar ninguna petición HTTP real.

## Casos límite y errores

- **Query vacía o con solo espacios** (`{ artist: '  ', title: '' }`): retorna `[]` de inmediato sin llamar a `fetch`.
- **Solo artista o solo título informado:** construye la query plana solo con la parte no vacía, sin espacios iniciales ni finales extra.
- **Artistas con caracteres especiales** (ej. `alt-J`, `AC/DC`, `Björk`, `Sigur Rós`): codificados correctamente vía `URLSearchParams`, nunca envueltos en comillas de campo (`artist:"..."`).
- **Deezer devuelve HTTP 200 con `{ error: { type, message, code } }`:** si `code === 4` (Quota limit exceeded) lanza `DeezerClientError('RATE_LIMITED', ..., { deezerCode: 4 })`; para cualquier otro código lanza `DeezerClientError('API_ERROR', ..., { deezerCode })`.
- **HTTP 429 Too Many Requests:** lanza `DeezerClientError('RATE_LIMITED', ..., { statusCode: 429 })`.
- **HTTP 4xx/5xx (distintos de 429):** lanza `DeezerClientError('HTTP_ERROR', ..., { statusCode })`.
- **Timeout (`AbortController`):** aborta la solicitud al expirar `timeoutMs`, limpia el `setTimeout` en `finally` y lanza `DeezerClientError('TIMEOUT', ..., { cause })`.
- **Error de red (`fetch` rechaza sin abort):** lanza `DeezerClientError('NETWORK_ERROR', ..., { cause })`.
- **JSON inválido o envelope raíz sin `data` array ni `error`:** lanza `DeezerClientError('INVALID_RESPONSE', ...)`.
- **Campos faltantes o vacíos en un track:**
  - `isrc: ""` o ausente → `isrc: null` (se conserva el track para el fallback `artist::title` de `#7`).
  - `preview: ""` o ausente → `previewUrl: null` (habilita el fallback a iTunes en `#8`/`#9`).
  - Sin `cover_xl`, `cover_big` ni `cover_medium` → `coverUrl: null`.
  - Ítem malformado (sin `id`, `title`, `artist.name`, `duration`, `explicit_lyrics` o `link` válidos) → se omite del resultado sin abortar los demás ítems válidos.
- **`limit` fuera de rango o no entero:** se acota de forma segura a `1..25` (o `3` si se omite / no es finito).
