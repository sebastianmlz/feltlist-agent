# Design — 003-itunes-fallback

## Contexto heredado y hallazgos validados en vivo

Este contexto proviene de `docs/architecture.md`, `specs/001-deezer-client/`, `specs/002-track-matcher/` (incluido T5 / PR `#57`) y la validación real contra iTunes Search API, y debe respetarse en la implementación:

- **iTunes Search API validada en vivo (`GET https://itunes.apple.com/search?term=<artist>+<title>&media=music&entity=song&limit=3`):**
  - Gratuita y sin API key (~890 ms de latencia observada).
  - Rate limit práctico de **~20 req/min por IP** (responde HTTP `429` al excederlo). Por eso se usa **estrictamente como fallback** cuando Deezer no trae `previewUrl` o `coverUrl`.
  - Responde habitualmente con cabecera `Content-Type: text/javascript; charset=utf-8` y envelope `{ resultCount, results: [...] }`.
  - Cada canción (`wrapperType: "track"`, `kind: "song"`) expone `trackId`, `trackName`, `artistName`, `collectionName`, `previewUrl` (audio `.m4a` de 30 s **sin token de expiración** en `audio-ssl.mzstatic.com`), `artworkUrl100` / `artworkUrl60` / `artworkUrl30` (en `is1-ssl.mzstatic.com`, escalable sustituyendo el tamaño por `600x600bb.jpg`), `trackTimeMillis`, `trackExplicitness` (`"explicit" | "cleaned" | "notExplicit"`) y `trackViewUrl`.
- **Reglas activas del matcher local (`src/catalog/track-matcher.ts` tras T5 / PR `#57`):**
  - Umbrales por defecto: `minArtistScore = 0.75`, `minTitleScore = 0.85`, `minScore = 0.75`.
  - Colaboradores cuyos integrantes completos estén contenidos en el otro crédito obtienen `artistScore >= 0.9` y matchean (ej. `Bob Marley` ↔ `Bob Marley & The Wailers`, `Queen & David Bowie` ↔ `Queen`, `Kendrick Lamar & SZA` ↔ `Kendrick Lamar`, `Daft Punk` ↔ `Daft Punk, Pharrell Williams & Nile Rodgers`).
  - Falsos positivos conocidos quedan bloqueados: prefijos de artista distintos (`Queen` vs `Queen Latifah`, `Prince Royce` vs `Prince`), colaboradores incompatibles (`Queen & David Bowie` vs `Queen & Adam Lambert`), otra canción del mismo artista (`Someone Like You` vs `Someone Like Me`, `Pt. 1` vs `Pt. 2`), variantes junk (`karaoke`, `cover`, `tribute`, `lullaby`, `8-bit` en título, artista o álbum) y variantes condicionales no pedidas (`live`, `en vivo`, `acoustic`, `remix`, `instrumental`, `sped_up`, `slowed`, `demo`).
  - `TrackMatchCandidate` define `durationSec?: number` (no `number | null`), por lo que `ItunesTrack` debe tipar `durationSec?: number` para ser asignable directamente a `selectBestTrackMatch` sin casts en TypeScript estricto.
- **Compatibilidad con `DeezerTrack` (`001`) y `CatalogService` (`#9`):**
  - `DeezerTrack` expone `artist`, `title`, `previewUrl: string | null` y `coverUrl: string | null`, y `deezer.types.ts` ya define `FetchLike`.
  - ToS: nunca descargar ni cachear archivos de audio en el servidor; solo exponer `previewUrl` y `externalUrl` (`trackViewUrl`). La atribución *"provided courtesy of iTunes"* y `previewSource` se ensamblarán en `CatalogService` (`#9`).

## Decisiones de diseño

- **Protección 429 no bloqueante (decisión confirmada):** `ItunesClient` combina dos guardas en memoria sin `sleep`:
  1. **Ventana deslizante local** (default `20` peticiones / `60_000` ms): poda timestamps fuera de ventana y registra `now` **sincrónicamente antes de `await fetchFn(...)`** para evitar carreras bajo concurrencia (`CatalogService` con 5 en vuelo). Al alcanzar el cupo, devuelve `null` al instante sin llamar a `fetch`.
  2. **Cooldown automático tras HTTP 429**: al recibir HTTP `429`, calcula el enfriamiento leyendo `Retry-After` (segundos o HTTP-date, acotado a `[1_000, 300_000]` ms; default `60_000` ms si falta o es inválido) y fija `cooldownUntil = Math.max(cooldownUntil, now + cooldownMs)`. Mientras `now < cooldownUntil`, toda llamada retorna `null` al instante sin llamar a `fetch`.
- **Guard de fallback en la frontera del cliente (decisión confirmada):** `ItunesClient.findFallback(query, options?)` recibe `{ artist, title, previewUrl?, coverUrl? }` (estructuralmente compatible con `DeezerTrack`). Si `previewUrl` y `coverUrl` ya vienen no vacíos (o si falta `artist` o `title`), hace short-circuit devolviendo `null` sin llamar a `fetch` ni consumir cupo. Tras parsear la respuesta de iTunes, descarta los candidatos sin la variante condicional pedida y ejecuta `selectBestTrackMatch` primero sobre los que traen preview (si falta) y después sobre los que traen portada (si falta); así garantiza que solo devuelve un match verificado que efectivamente cubre una carencia de Deezer.
- **Degradación silenciosa uniforme (decisión confirmada):** a diferencia de `DeezerClient` (catálogo principal, que lanza `DeezerClientError`), iTunes es estrictamente fallback opcional. Ante cualquier fallo externo (HTTP 429, 4xx/5xx, timeout por `AbortController`, error de red, JSON inválido o envelope raíz malformado), `ItunesClient` registra `Logger.warn` (con `Logger` de `@nestjs/common`, sin `console.*`) y devuelve `null`, sin reintentos internos ni excepciones que puedan abortar una playlist.
- **Parser puro y escalador de portadas desacoplados (`itunes.schema.ts`):** igual que en `001-deezer-client`, la validación Zod v4 y la normalización viven en funciones puras (`upgradeItunesArtworkUrl`, `parseItunesSearchResponse`) separadas del transporte HTTP. `parseItunesSearchResponse` devuelve `ItunesTrack[] | null` (`null` exclusivamente cuando el envelope raíz no es `{ results: unknown[] }`, distinguiéndolo de `{ results: [] }` que devuelve `[]`).
- **Inyección de reloj y transporte sin mutar globales:** `ItunesClient` acepta `ITUNES_FETCH_TOKEN`, `ITUNES_BASE_URL_TOKEN`, `ITUNES_NOW_TOKEN` y `ITUNES_RATE_LIMIT_OPTIONS_TOKEN` como inyecciones `@Optional()`, reutilizando `FetchLike` de `deezer.types.ts` y `AppConfigService.httpTimeoutMs` sin leer `process.env`.
- **Sin `CatalogModule` todavía:** `ItunesClient` se decora con `@Injectable()` y se exporta desde `src/catalog/index.ts`; el registro de `CatalogModule` en `AppModule` corresponde a `#9` (`004-catalog-service`).

## Contratos e interfaces

### Módulos y archivos

- `src/catalog/itunes.types.ts` — Constantes, tokens DI, tipos públicos (`ItunesFallbackQuery`, `ItunesSearchOptions`, `ItunesRateLimitOptions`, `ItunesTrack`, `ItunesFallbackResult`, `NowLike`) y helper puro `needsItunesFallback`.
- `src/catalog/itunes.schema.ts` — Esquemas Zod v4, `upgradeItunesArtworkUrl` y `parseItunesSearchResponse`.
- `src/catalog/itunes.client.ts` — Clase `@Injectable() ItunesClient` con `findFallback`.
- `src/catalog/index.ts` — Re-exporta la API pública de `itunes.types.ts`, `itunes.schema.ts` e `itunes.client.ts` junto a Deezer y Track Matcher.

### Constantes, tokens y tipos (`src/catalog/itunes.types.ts`)

```ts
import type { TrackMatchOptions } from './track-matcher.types';

export const ITUNES_DEFAULT_BASE_URL = 'https://itunes.apple.com';
export const ITUNES_DEFAULT_SEARCH_LIMIT = 3;
export const ITUNES_MAX_SEARCH_LIMIT = 25;
export const ITUNES_TARGET_ARTWORK_SIZE = '600x600bb.jpg';

export const ITUNES_DEFAULT_MAX_REQUESTS_PER_WINDOW = 20;
export const ITUNES_DEFAULT_WINDOW_MS = 60_000;
export const ITUNES_DEFAULT_COOLDOWN_MS = 60_000;
export const ITUNES_MIN_COOLDOWN_MS = 1_000;
export const ITUNES_MAX_COOLDOWN_MS = 300_000;

export const ITUNES_FETCH_TOKEN = Symbol('ITUNES_FETCH_TOKEN');
export const ITUNES_BASE_URL_TOKEN = Symbol('ITUNES_BASE_URL_TOKEN');
export const ITUNES_NOW_TOKEN = Symbol('ITUNES_NOW_TOKEN');
export const ITUNES_RATE_LIMIT_OPTIONS_TOKEN = Symbol('ITUNES_RATE_LIMIT_OPTIONS_TOKEN');

export type NowLike = () => number;

export interface ItunesRateLimitOptions {
  /** Máximo de peticiones permitidas por ventana deslizante (entero >= 1; default: 20). */
  maxRequestsPerWindow?: number;
  /** Duración de la ventana deslizante en ms (> 0; default: 60_000). */
  windowMs?: number;
  /** Cooldown por defecto tras HTTP 429 si falta o es inválido Retry-After (> 0; default: 60_000). */
  defaultCooldownMs?: number;
}

export interface ItunesFallbackQuery {
  artist: string;
  title: string;
  /** Preview de Deezer ya resuelto; si previewUrl y coverUrl están presentes no se consulta iTunes. */
  previewUrl?: string | null;
  /** Portada de Deezer ya resuelta; si previewUrl y coverUrl están presentes no se consulta iTunes. */
  coverUrl?: string | null;
}

export interface ItunesSearchOptions {
  /** Cantidad de candidatos a pedir (entero acotado a 1..25; default: 3). */
  limit?: number;
  /** Override opcional del timeout en ms (default: AppConfigService.httpTimeoutMs). */
  timeoutMs?: number;
  /** Override opcional de umbrales pasados a selectBestTrackMatch. */
  matchOptions?: TrackMatchOptions;
}

export interface ItunesTrack {
  itunesTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec?: number;
  explicit: boolean | null;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string | null;
}

export interface ItunesFallbackResult {
  itunesTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec?: number;
  explicit: boolean | null;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string | null;
}

export function needsItunesFallback(
  target: Pick<ItunesFallbackQuery, 'previewUrl' | 'coverUrl'>,
): boolean;
```

### Esquemas Zod y funciones puras (`src/catalog/itunes.schema.ts`)

```ts
export function upgradeItunesArtworkUrl(rawUrl: string | null | undefined): string | null;
export function parseItunesSearchResponse(payload: unknown): ItunesTrack[] | null;
```

Contrato de comportamiento:
- `upgradeItunesArtworkUrl`:
  - Valida que el string recortado sea URL HTTP(S) válida (`/^https?:\/\//i` y `URL.canParse`). Si no, retorna `null`.
  - Si `url.pathname` termina en un segmento de dimensión de Apple (`/\d+x\d+(?:bb|sr|cc|bf|ac)?(?:-\d+)?\.(?:jpg|jpeg|png|webp)$/i`), reemplaza dicho segmento por `600x600bb.jpg` preservando origen, prefijo de ruta y query/hash.
  - Si es una URL HTTP(S) válida sin ese patrón de dimensión, retorna la URL recortada sin romperla.
- `parseItunesSearchResponse`:
  - Valida el envelope raíz `{ results: z.array(z.unknown()), resultCount: z.number().optional() }`. Si falla, devuelve `null`.
  - Recorre `results[]` y valida cada ítem:
    - Exige `wrapperType === undefined || wrapperType === 'track'` y `kind === undefined || kind === 'song'` (descarta `music-video`, `podcast`, etc.).
    - `trackId`: entero positivo o string numérico entero positivo (`/^0*[1-9]\d*$/`) → `String(trackId)`.
    - `trackName` y `artistName`: `z.string().trim().min(1)`.
    - `collectionName`: `z.string().trim().nullish()` → `album` (default `''`).
    - `trackTimeMillis`: `z.number().finite().positive().nullish()` → `durationSec: Math.round(ms / 1000)` (omitido / `undefined` si falta o no es positivo).
    - `trackExplicitness`: `'explicit'` → `true`; `'notExplicit'` / `'cleaned'` → `false`; otro/ausente → `null`.
    - `previewUrl`: URL HTTP(S) válida cuyo `url.pathname.toLowerCase().endsWith('.m4a')` → string normalizado o `null` (descarta `.m4v`, vacíos o esquemas no HTTP(S)).
    - `coverUrl`: prioriza `artworkUrl100` > `artworkUrl60` > `artworkUrl30`, pasando cada candidato por `upgradeItunesArtworkUrl` hasta obtener el primero no nulo (o `null`).
    - `trackViewUrl`: URL HTTP(S) válida → `externalUrl` o `null`.
    - Ítems individuales inválidos se omiten silenciosamente sin abortar el resto.

### Cliente HTTP (`src/catalog/itunes.client.ts`)

```ts
@Injectable()
export class ItunesClient {
  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Optional() @Inject(ITUNES_FETCH_TOKEN) fetchFn?: FetchLike,
    @Optional() @Inject(ITUNES_BASE_URL_TOKEN) baseUrl?: string,
    @Optional() @Inject(ITUNES_NOW_TOKEN) nowFn?: NowLike,
    @Optional()
    @Inject(ITUNES_RATE_LIMIT_OPTIONS_TOKEN)
    rateLimitOptions?: ItunesRateLimitOptions,
  );

  async findFallback(
    query: ItunesFallbackQuery,
    options?: ItunesSearchOptions,
  ): Promise<ItunesFallbackResult | null>;
}
```

Contrato de comportamiento de `findFallback`:
1. Verifica `needsPreview = !hasText(query.previewUrl)` y `needsCover = !hasText(query.coverUrl)`. Si ambos son `false`, retorna `null` sin llamar a `fetch` ni tocar el rate limiter.
2. Verifica que `query.artist.trim()` y `query.title.trim()` sean no vacíos; si alguno está vacío, retorna `null` sin llamar a `fetch` ni tocar el rate limiter.
3. Evalúa protección 429 usando `now = this.nowFn()`:
   - Si `now < cooldownUntil` → `logger.warn(...)` y retorna `null`.
   - Elimina de la ventana deslizante los timestamps `<= now - windowMs`.
   - Si `timestamps.length >= maxRequestsPerWindow` → `logger.warn(...)` y retorna `null`.
   - Registra `timestamps.push(now)` sincrónicamente antes del `await fetchFn(...)`.
4. Construye `GET <baseUrl sin '/' final>/search` con `URLSearchParams({ term: `${artist} ${title}`, media: 'music', entity: 'song', limit: String(limit) })` y ejecuta una única solicitud con `AbortController` (`options?.timeoutMs` o `config.httpTimeoutMs`), limpiando el timer siempre en `finally`.
5. Ante `response.status === 429`: calcula el cooldown desde `Retry-After` (segundos o HTTP-date acotado a `[1_000, 300_000]` ms; default `defaultCooldownMs`), actualiza `cooldownUntil`, llama `logger.warn(...)` y retorna `null`.
6. Ante `!response.ok`, error de `response.json()`, timeout/abort, error de red o `parseItunesSearchResponse(payload) === null`: llama `logger.warn(...)` y retorna `null` sin lanzar.
7. Descarta los candidatos cuyo `scoreTrackCandidate(...).missingRequestedVariants` no esté vacío: la grabación ya está elegida y otra versión no puede prestarle su preview ni su portada. El matcher de `002` no cambia (allí la variante ausente solo resta `0.10`).
8. Si falta `previewUrl`, ejecuta `selectBestTrackMatch` sobre los candidatos con `previewUrl`. Si no hay match (o no faltaba) y falta `coverUrl`, lo ejecuta sobre los candidatos con `coverUrl`. Ambas pasadas usan `options?.matchOptions`. Si no hay match, retorna `null`; si hay match, devuelve `ItunesFallbackResult` con los campos del candidato ganador.

### Códigos de error

- Ninguno propagado al llamador: `ItunesClient.findFallback` nunca lanza excepciones de dominio ni de red; degrada siempre a `null` dejando trazabilidad vía `Logger.warn`.

## Pruebas

### Fixtures realistas y casos opuestos obligatorios

Las suites deben incluir fixtures basados en respuestas reales típicas de iTunes Search API (`Content-Type: text/javascript; charset=utf-8`, `resultCount`, `wrapperType: "track"`, `kind: "song"`, URLs de `audio-ssl.mzstatic.com/.../*.plus.aac.p.m4a`, `is1-ssl.mzstatic.com/.../100x100bb.jpg` y `music.apple.com/...`), cubriendo explícitamente **pares positivos y sus casos opuestos**:

1. **Respuestas reales típicas de iTunes (`itunes.schema.spec.ts`):**
   - Respuesta estándar completa de `Daft Punk` — `Harder, Better, Faster, Stronger` (`trackId: 697195787`, `collectionName: "Discovery"`, `artworkUrl100` → `600x600bb.jpg`, `previewUrl` `.m4a`, `trackTimeMillis: 224693` → `durationSec: 225`, `trackExplicitness: "notExplicit"` → `explicit: false`).
   - Respuesta mixta con canción válida + `kind: "music-video"` (con `.m4v`) + ítem malformado (`trackId: 0` o sin `artistName`) → conserva solo la canción válida.
   - Escalado de portadas: `100x100bb.jpg`, `100x100bb.png`, `100x100-75.jpg`, `100x100bb-85.jpg`, fallback a `artworkUrl60`/`artworkUrl30`, idempotencia de `600x600bb.jpg`, preservación de URL HTTP(S) sin patrón de tamaño y rechazo (`null`) de URLs inválidas/no-HTTP(S).
   - `previewUrl`: acepta `.m4a` y `.m4a?token=1`, rechaza `.m4v` y strings vacíos devolviendo `null`.
2. **Casos válidos con colaboradores y ediciones benignas que SÍ matchean (`itunes.client.spec.ts`):**
   - `Bob Marley` / `Three Little Birds` ↔ iTunes `Bob Marley & The Wailers` / `Three Little Birds` (preview `.m4a` + portada `600x600bb.jpg`).
   - `Queen & David Bowie` / `Under Pressure` ↔ iTunes `Queen` / `Under Pressure (feat. David Bowie)`.
   - `Kendrick Lamar & SZA` / `All The Stars` ↔ iTunes `Kendrick Lamar` / `All The Stars (with SZA)`.
   - `Daft Punk` / `Get Lucky` ↔ iTunes `Daft Punk, Pharrell Williams & Nile Rodgers` / `Get Lucky (Radio Edit)`.
   - `Soda Stereo` / `De Musica Ligera` ↔ iTunes `Soda Stereo` / `De Música Ligera (Remasterizado 2007)`.
   - `alt-J` / `Breezeblocks` ↔ iTunes `alt-J` / `Breezeblocks` (query plana con guion, sin comillas).
   - Variante condicional solicitada: `Soda Stereo` / `De Música Ligera (En Vivo)` ↔ iTunes `Soda Stereo` / `De Música Ligera (En Vivo)` → **sí matchea**.
3. **Casos opuestos (baja confianza, artist mismatch, junk, variantes no pedidas y match inútil) que SÍ se rechazan devolviendo `null` (`itunes.client.spec.ts`):**
   - Artist mismatch por prefijo: `Queen` / `Bohemian Rhapsody` vs iTunes `Queen Latifah` / `Bohemian Rhapsody` → `null`.
   - Artist mismatch con colaborador distinto: `Queen & David Bowie` / `Under Pressure` vs iTunes `Queen & Adam Lambert` / `Under Pressure` → `null`.
   - Artist mismatch: `Prince Royce` / `Darte un Beso` vs iTunes `Prince` / `Darte un Beso` → `null`.
   - Otra canción del mismo artista: `Adele` / `Someone Like You` vs iTunes `Adele` / `Someone Like Me` → `null`.
   - Parte numerada distinta: `Pink Floyd` / `Another Brick in the Wall, Pt. 2` vs iTunes `Pink Floyd` / `Another Brick in the Wall, Pt. 1` → `null`.
   - Variantes junk: `Queen` / `Bohemian Rhapsody` vs iTunes `Queen Tribute Band` / `Bohemian Rhapsody (Karaoke Version)` y `Radiohead` / `Creep` vs álbum `Lullaby Renditions of Radiohead` → `null`.
   - Variante condicional no solicitada: `Soda Stereo` / `De Música Ligera` vs iTunes `Soda Stereo` / `De Música Ligera (En Vivo)` → `null`.
   - Variante condicional pedida ausente: `De Música Ligera (En Vivo)` vs `De Música Ligera`, `Levitating (Remix)` vs `Levitating` → `null` (y su opuesto: con ambas en la respuesta, elige la pedida).
   - Faltan ambos campos: un match con preview gana a uno exacto que solo trae portada; si el candidato con preview no matchea, se acepta el que solo trae portada.
   - Match válido pero sin el campo faltante: Deezer ya tiene `coverUrl` y solo falta `previewUrl`, e iTunes devuelve el track exacto pero con `previewUrl` ausente → `null` (y su opuesto: cuando hay dos candidatos exactos, uno sin `previewUrl` y otro con `previewUrl`, elige el que aporta el campo faltante).

### Distribución de tests

- **Unitarios (`src/catalog/itunes.schema.spec.ts`):** cubre CA-2 y parte de CA-5 (fixtures reales de iTunes, `upgradeItunesArtworkUrl`, validación `.m4a`, `explicit`, `durationSec`, descarte de `music-video` e ítems malformados, `results: []` → `[]`, envelope inválido → `null`, `needsItunesFallback`).
- **Unitarios (`src/catalog/itunes.client.spec.ts`):** cubre CA-1, CA-2, CA-3, CA-4 y CA-5:
  - Short-circuit del guard de fallback cuando ambos `previewUrl` y `coverUrl` vienen presentes (y cuando falta `artist` o `title`), verificando `fetch` 0 llamadas y sin consumir cupo.
  - Construcción de URL plana (`term`, `media=music`, `entity=song`, `limit` default 3 y acotado `1..25`), `baseUrl` con/sin `/` final, `Content-Type: text/javascript; charset=utf-8` y limpieza de timers de `AbortController`.
  - Fixtures de matching positivo (colaboradores, remasters, diacríticos, `alt-J`, variante pedida) y negativo (artist mismatch, otra canción, partes distintas, junk, variante no pedida, candidato sin campo faltante).
  - Degradación silenciosa uniforme con `Logger.warn` spied: HTTP 429, HTTP 403/500/503, timeout en `fetch` y en `response.json()`, error de red, JSON corrupto y envelope malformado (1 intento, sin reintentos, siempre `null`).
  - Protección activa contra 429 usando `ITUNES_NOW_TOKEN` determinista:
    - Ventana deslizante (ej. `maxRequestsPerWindow: 3, windowMs: 60_000`): las primeras 3 llaman a `fetch`, la 4ta (y llamadas concurrentes sobre el cupo) retorna `null` sin llamar a `fetch`, y al avanzar el reloj más allá de `windowMs` vuelve a permitir peticiones.
    - Cooldown tras HTTP 429: sin `Retry-After` usa `defaultCooldownMs` (`60_000` ms); con `Retry-After` numérico (`"15"`, `"0"` acotado a `1_000` ms, `"9999"` acotado a `300_000` ms) y HTTP-date respeta la ventana acotada; durante el cooldown devuelve `null` sin llamar a `fetch` y tras vencer reanuda normalmente.
  - Resolución por NestJS `Test.createTestingModule` con tokens DI y fallback por defecto a `globalThis.fetch`; verificación de re-exportaciones desde `src/catalog/index.ts`.
- **E2E (`test/*.e2e-spec.ts`):** no aplica en esta feature (no expone endpoints HTTP).
- **Mocks / Fakes:** se mockean exclusivamente el transporte (`ITUNES_FETCH_TOKEN` con `vi.fn<FetchLike>()` y `Response` reales de Node 22) y el reloj (`ITUNES_NOW_TOKEN`). **Nunca** realizar llamadas reales a `itunes.apple.com`.
