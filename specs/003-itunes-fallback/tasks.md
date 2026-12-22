# Tasks — 003-itunes-fallback

- Issue: #8
- Rama: feat/003-itunes-fallback

## Tareas

- [x] **T1 — Tipos de dominio, helper `needsItunesFallback`, escalador de portadas y parser Zod de iTunes**
  - `cubre:` CA-1, CA-2, CA-5
  - `archivos:` `src/catalog/itunes.types.ts`, `src/catalog/itunes.schema.ts`, `src/catalog/itunes.schema.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Define constantes, tokens DI (`ITUNES_FETCH_TOKEN`, `ITUNES_BASE_URL_TOKEN`, `ITUNES_NOW_TOKEN`, `ITUNES_RATE_LIMIT_OPTIONS_TOKEN`), interfaces (`ItunesFallbackQuery`, `ItunesSearchOptions`, `ItunesRateLimitOptions`, `ItunesTrack`, `ItunesFallbackResult`), `needsItunesFallback`, `upgradeItunesArtworkUrl` y `parseItunesSearchResponse` con Zod v4. Las pruebas unitarias usan fixtures realistas de respuestas típicas de iTunes Search API (incluyendo `artworkUrl100`/`60`/`30` escalados a `600x600bb.jpg`, `.m4a` vs `.m4v`, `kind: "music-video"` descartado, ítems malformados omitidos y envelope inválido).

- [x] **T2 — Cliente HTTP `ItunesClient`: guard de fallback, consulta plana, matching local y degradación silenciosa**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `@Injectable() ItunesClient` con `findFallback`: short-circuit cuando `previewUrl` y `coverUrl` ya vienen poblados (o falta `artist`/`title`), consulta plana `GET /search?term=...&media=music&entity=song&limit=<limit>` protegida por `AbortController` (`AppConfigService.httpTimeoutMs`), filtrado a candidatos que aporten al menos un campo faltante, validación obligatoria con `selectBestTrackMatch` y degradación silenciosa uniforme (`Logger.warn` + `null`) ante HTTP 429, 4xx/5xx, timeout (en `fetch` y `response.json()`), red, JSON corrupto o envelope malformado. Las pruebas cubren fixtures realistas con casos positivos de colaboradores/ediciones benignas (`Bob Marley & The Wailers`, `Queen & David Bowie`, `Kendrick Lamar & SZA`, `Daft Punk, Pharrell Williams & Nile Rodgers`, `Soda Stereo` remaster y variante `En Vivo` pedida) y casos opuestos rechazados (`Queen Latifah`, `Queen & Adam Lambert`, `Prince`, `Someone Like Me`, `Pt. 1` vs `Pt. 2`, junk `karaoke`/`tribute`/`lullaby`, `En Vivo` no pedido y candidato sin el campo faltante).

- [x] **T3 — Protección activa contra HTTP 429 (ventana deslizante + cooldown `Retry-After`), DI de NestJS y barrel de `catalog`**
  - `cubre:` CA-1, CA-4, CA-5
  - `archivos:` `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`, `src/catalog/index.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Agrega en `ItunesClient` la ventana deslizante no bloqueante en memoria (20 req / 60 s por defecto, con registro sincrónico antes del `await fetch` para seguridad bajo concurrencia y sin consumir cupo en short-circuits) y el cooldown automático tras HTTP 429 respetando `Retry-After` (segundos o HTTP-date acotado a `1_000..300_000` ms, default `60_000` ms) con recuperación automática al vencer la ventana/cooldown. Añade tests deterministas con `ITUNES_NOW_TOKEN`, pruebas de resolución NestJS DI (con tokens y fallback a `globalThis.fetch`) y re-exporta la API pública en `src/catalog/index.ts`.

- [x] **T4 — Cierre de hallazgo de auditoría (#2) y observaciones de evaluación (T2, T3)**
  - `cubre:` CA-2, CA-4, CA-5
  - `archivos:` `src/catalog/itunes.types.ts`, `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (1) Expone `explicit` y `durationSec` en `ItunesFallbackResult` (`itunes.types.ts`) y los propaga desde el track ganador en `ItunesClient.findFallback`. (2) En el `catch` de `ItunesClient`, incluye el detalle del error (`error instanceof Error ? error.message : String(error)`) en `Logger.warn` para distinguir fallos de red de JSON corrupto. (3) Aplica `header?.trim()` en `retryAfterMs` para blindar el parsing ante mocks sin `Headers` real. Añade tests unitarios para los 3 cambios (sin romper los 235 existentes).

- [x] **T5 — Corrección posterior al merge: preview de otra versión y preview perdido**
  - `cubre:` CA-1, CA-3
  - `archivos:` `src/catalog/itunes.client.ts`, `src/catalog/itunes.client.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (1) `findFallback` aceptaba la versión de estudio cuando se pedía `En Vivo`/`Remix`, así que podía asignar el preview de otra grabación; ahora descarta candidatos sin la variante pedida, sin tocar el matcher de `002`. (2) Con `previewUrl` y `coverUrl` faltantes, un match exacto que solo traía portada ganaba a otro válido con preview; ahora se busca primero entre los que traen preview. También alinea `ItunesFallbackResult` en `design.md` con T4 (`explicit`, `durationSec`).
