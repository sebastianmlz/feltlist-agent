# Design — 001-deezer-client

## Contexto validado en vivo (hallazgos previos)

Estos hallazgos provienen de la validación real contra Deezer Public API y deben respetarse en la implementación:

- `GET https://api.deezer.com/search?q=<artist>+<title>&limit=3` **devuelve `isrc` directamente** en cada ítem de `data[]`. No se realizan llamadas adicionales a `/track/{id}`.
- La sintaxis entrecomillada (`artist:"..." track:"..."`) falla con 0 resultados para artistas como `alt-J`. Debe usarse siempre una query plana `<artist> <title>` codificada con `URLSearchParams`.
- Cada ítem de `data[]` expone `id`, `title`, `isrc`, `link`, `duration` (segundos), `rank`, `explicit_lyrics`, `preview` (`.mp3` de 30 s con token firmado `hdnea=exp=...` de ~15 min de TTL; puede venir vacío `""`), `artist.name`, `album.title`, `album.cover_xl` (1000 px), `album.cover_big` (500 px) y `album.cover_medium` (250 px).
- El campo `bpm` no es fiable (`0` en pruebas reales) y queda fuera del contrato.
- Deezer puede responder **HTTP 200 OK** con un cuerpo de error `{ "error": { "type": "Exception", "message": "Quota limit exceeded", "code": 4 } }`.
- ToS: nunca descargar ni cachear audio en el servidor; solo exponer `previewUrl` y `externalUrl` hacia Deezer.

## Decisiones de diseño

- **Errores tipados vs resultados vacíos:** `DeezerClient.searchTracks` lanza `DeezerClientError` ante cualquier fallo de red, timeout, HTTP no-2xx, JSON inválido o `{ error }` de Deezer, y reserva `[]` exclusivamente para resultados legítimamente vacíos (`data: []`, query vacía, o `data[]` donde ningún ítem pasa validación). Esto permite a `CatalogService` (`#9`) distinguir "canción no encontrada" de una caída/cuota del proveedor (`CATALOG_UNAVAILABLE`).
- **Fetch nativo inyectable sin librerías HTTP extra:** Node 22 provee `fetch` y `AbortController` nativos. `DeezerClient` acepta `DEEZER_FETCH_TOKEN` y `DEEZER_BASE_URL_TOKEN` como inyecciones `@Optional()` (por defecto `(input, init) => globalThis.fetch(input, init)` y `'https://api.deezer.com'`), evitando mutar globales en los tests y evitando errores de binding `Illegal invocation`.
- **Un solo intento, sin reintentos internos:** `DeezerClient` ejecuta una única solicitud HTTP con `AbortController` usando `AppConfigService.httpTimeoutMs` (sin `process.env` directo). La concurrencia acotada y las políticas de resiliencia pertenecen a `#9` y `#16`.
- **Validación estructural en dos niveles con Zod v4:**
  1. Primero se valida el envelope raíz (`error` de Deezer o `data: z.array(z.unknown())`). Si no coincide ninguno, se lanza `DeezerClientError('INVALID_RESPONSE', ...)`.
  2. Luego se valida cada elemento de `data[]` individualmente con el esquema de ítem; los ítems inválidos se descartan silenciosamente para que un registro roto de Deezer no arruine los otros candidatos válidos.
- **Normalización defensiva de campos:**
  - `deezerTrackId` como `string` (`String(id)`) para compatibilidad JSON/OpenAPI y futura persistencia.
  - `isrc` como `string | null` (vacío/ausente → `null`), preservando tracks sin ISRC para el fallback `artist::title` de `#7`.
  - `previewUrl` como `string | null` (vacío/ausente/no-HTTP(S) → `null`), habilitando el fallback a iTunes de `#8`/`#9`.
  - `coverUrl` con prioridad estricta `album.cover_xl` > `album.cover_big` > `album.cover_medium` > `null` (ignorando strings vacíos o no-HTTP(S)).
  - `explicit` proviene obligatoriamente de `explicit_lyrics: boolean` (sin default permisivo a `false` cuando falta) para no comprometer el filtro estricto "nada explícito".
- **Sin `CatalogModule` todavía:** `DeezerClient` se decora con `@Injectable()` y se exporta desde `src/catalog/index.ts`. El registro de `CatalogModule` en NestJS queda para `#9` (`004-catalog-service`), manteniendo esta feature acotada.

## Contratos e interfaces

### Módulos y archivos

- `src/catalog/deezer.types.ts` — Tipos de dominio, constantes, tokens DI y clase `DeezerClientError`.
- `src/catalog/deezer.schema.ts` — Esquemas Zod v4 para respuesta/error/ítem de Deezer y función pura `parseDeezerSearchResponse`.
- `src/catalog/deezer.client.ts` — Clase `@Injectable() DeezerClient` con `searchTracks`.
- `src/catalog/index.ts` — Barrel público de `src/catalog/` (re-exporta `DeezerClient`, tipos, constantes, tokens y `parseDeezerSearchResponse`).

### Firmas exportadas y tipos (`src/catalog/deezer.types.ts`)

```ts
export const DEEZER_DEFAULT_BASE_URL = 'https://api.deezer.com';
export const DEEZER_DEFAULT_SEARCH_LIMIT = 3;
export const DEEZER_MAX_SEARCH_LIMIT = 25;
export const DEEZER_QUOTA_ERROR_CODE = 4;

export const DEEZER_FETCH_TOKEN = Symbol('DEEZER_FETCH_TOKEN');
export const DEEZER_BASE_URL_TOKEN = Symbol('DEEZER_BASE_URL_TOKEN');

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface DeezerSearchQuery {
  artist: string;
  title: string;
}

export interface DeezerSearchOptions {
  /** Cantidad de candidatos a pedir (entero acotado a 1..25; default: 3). */
  limit?: number;
  /** Override opcional del timeout en ms (default: AppConfigService.httpTimeoutMs). */
  timeoutMs?: number;
}

export interface DeezerTrack {
  deezerTrackId: string;
  isrc: string | null;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  rank: number;
  explicit: boolean;
  previewUrl: string | null;
  coverUrl: string | null;
  externalUrl: string;
}

export const DEEZER_ERROR_REASONS = [
  'TIMEOUT',
  'RATE_LIMITED',
  'HTTP_ERROR',
  'API_ERROR',
  'NETWORK_ERROR',
  'INVALID_RESPONSE',
] as const;

export type DeezerClientErrorReason = (typeof DEEZER_ERROR_REASONS)[number];

export interface DeezerClientErrorOptions {
  statusCode?: number;
  deezerCode?: number;
  cause?: unknown;
}

export class DeezerClientError extends Error {
  readonly reason: DeezerClientErrorReason;
  readonly statusCode?: number;
  readonly deezerCode?: number;

  constructor(
    reason: DeezerClientErrorReason,
    message: string,
    options?: DeezerClientErrorOptions,
  );
}
```

### Esquemas Zod y parser (`src/catalog/deezer.schema.ts`)

- `deezerApiErrorPayloadSchema`: valida `{ error: { type?: string, message: string, code?: number } }`.
- `deezerSearchEnvelopeSchema`: valida `{ data: z.array(z.unknown()), total?: z.number() }`.
- `deezerRawTrackSchema`: valida cada ítem de `data[]`:
  - `id`: `z.union([z.number().int().positive(), z.string().regex(/^\d+$/)])` → `String(id)`
  - `isrc`: `z.string().nullable().optional()` → trim, vacío a `null`
  - `title`: `z.string().trim().min(1)`
  - `artist`: `z.object({ name: z.string().trim().min(1) })`
  - `album`: `z.object({ title: z.string().nullable().optional(), cover_xl: z.string().nullable().optional(), cover_big: z.string().nullable().optional(), cover_medium: z.string().nullable().optional() }).nullable().optional()` → `album` usa `title.trim()` o `''` si falta; `coverUrl` selecciona el primer valor HTTP(S) válido en orden `cover_xl` > `cover_big` > `cover_medium` > `null`.
  - `duration`: `z.number().int().nonnegative()`
  - `rank`: `z.number().int().nonnegative().nullable().optional()` → default `0`
  - `explicit_lyrics`: `z.boolean()`
  - `preview`: `z.string().nullable().optional()` → trim, valor HTTP(S) válido o `null`
  - `link`: `z.string().trim()` con validación HTTP(S) (`http://` o `https://`)
- Firma exportada:
  ```ts
  export function parseDeezerSearchResponse(payload: unknown): DeezerTrack[];
  ```
  - Si `payload` matchea `deezerApiErrorPayloadSchema`: lanza `DeezerClientError` con `reason = error.code === 4 ? 'RATE_LIMITED' : 'API_ERROR'` y `deezerCode: error.code`.
  - Si `payload` no matchea `deezerSearchEnvelopeSchema`: lanza `DeezerClientError('INVALID_RESPONSE', ...)`.
  - Recorre `data`, normaliza los ítems válidos y omite los inválidos.

### Cliente HTTP (`src/catalog/deezer.client.ts`)

```ts
@Injectable()
export class DeezerClient {
  constructor(
    private readonly config: AppConfigService,
    @Optional() @Inject(DEEZER_FETCH_TOKEN) fetchFn?: FetchLike,
    @Optional() @Inject(DEEZER_BASE_URL_TOKEN) baseUrl?: string,
  );

  async searchTracks(
    query: DeezerSearchQuery,
    options?: DeezerSearchOptions,
  ): Promise<DeezerTrack[]>;
}
```

Comportamiento de `searchTracks`:
1. Construye `plainQuery = [query.artist.trim(), query.title.trim()].filter((p) => p.length > 0).join(' ')`. Si está vacío, retorna `[]` sin invocar `fetchFn`.
2. Normaliza `limit`: si `options?.limit` es finito, acota a `1..25` con `Math.trunc`; si no, usa `3`.
3. Construye URL `<baseUrl sin '/' final>/search` con `URLSearchParams({ q: plainQuery, limit: String(limit) })`.
4. Crea `AbortController` y programa `setTimeout(() => controller.abort(), effectiveTimeoutMs)` donde `effectiveTimeoutMs` es `options?.timeoutMs` (si finito y `> 0`) o `this.config.httpTimeoutMs`. Limpia siempre el timer en `finally`.
5. Invoca `fetchFn(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal })`.
6. Mapeo de errores:
   - Rechazo con `AbortError` o `controller.signal.aborted === true` → `DeezerClientError('TIMEOUT', ..., { cause })`.
   - Cualquier otro rechazo de `fetchFn` → `DeezerClientError('NETWORK_ERROR', ..., { cause })`.
   - `response.status === 429` → `DeezerClientError('RATE_LIMITED', ..., { statusCode: 429 })`.
   - `!response.ok` → `DeezerClientError('HTTP_ERROR', ..., { statusCode: response.status })`.
   - `response.json()` falla → `DeezerClientError('INVALID_RESPONSE', ..., { statusCode: response.status, cause })`.
   - Delega el JSON a `parseDeezerSearchResponse(payload)` (que propaga `RATE_LIMITED` / `API_ERROR` / `INVALID_RESPONSE` o retorna `DeezerTrack[]`).

### Códigos de error

- A nivel de cliente (`src/catalog/`): `DeezerClientError` con `reason` en `DEEZER_ERROR_REASONS` (`TIMEOUT`, `RATE_LIMITED`, `HTTP_ERROR`, `API_ERROR`, `NETWORK_ERROR`, `INVALID_RESPONSE`).
- No lanza `DomainException` directamente: la traducción a `CATALOG_UNAVAILABLE` (`src/common/errors.ts`) corresponde a la capa de orquestación (`#9` / `#12`), manteniendo `DeezerClient` desacoplado de HTTP de entrada.

## Pruebas

- **Unitarios (`src/catalog/deezer.schema.spec.ts`):** cubre CA-2 y parte de CA-3/CA-4:
  - Extracción completa de todos los campos de `DeezerTrack` (incluyendo `id` numérico y string, `isrc` válido, `explicit_lyrics` `true`/`false`, `preview` con token `hdnea=exp=...`).
  - Normalización de `isrc` vacío/ausente a `null` y `preview` vacío/ausente/no-HTTP(S) a `null`.
  - Prioridad de `coverUrl`: `cover_xl` > `cover_big` > `cover_medium` > `null` (incluyendo fallback cuando `cover_xl` es `""`).
  - `rank` ausente → `0` y `album.title` ausente → `''`.
  - Respuesta vacía `{ data: [] }` → `[]`.
  - Mezcla de ítems válidos y malformados en `data[]` (falta `title`, falta `artist.name`, `explicit_lyrics` no booleano, `link` inválido) → devuelve solo los válidos.
  - Payload `{ error: { code: 4, message: 'Quota limit exceeded', type: 'Exception' } }` → `DeezerClientError` con `reason: 'RATE_LIMITED'` y `deezerCode: 4`.
  - Otros payloads `{ error: { code: 300, ... } }` → `DeezerClientError` con `reason: 'API_ERROR'` y `deezerCode: 300`.
  - Envelope raíz inválido (`null`, `{}`, `{ data: 'bad' }`) → `DeezerClientError` con `reason: 'INVALID_RESPONSE'`.
- **Unitarios (`src/catalog/deezer.client.spec.ts`):** cubre CA-1, CA-2, CA-3 y CA-4:
  - Construcción de URL con query plana (incluyendo `alt-J` y caracteres unicode/símbolos), sin comillas de campo, `limit=3` por defecto, `limit` personalizado y acotado (`0` → `1`, `99` → `25`), cabecera `Accept: application/json`, y `baseUrl` personalizado con o sin `/` final.
  - Query vacía/solo espacios → retorna `[]` sin invocar `fetch`.
  - Query con solo `artist` o solo `title` → consulta limpia sin espacios extra.
  - Manejo de respuesta exitosa 200 devolviendo `DeezerTrack[]` normalizados y respuesta 200 con `data: []` devolviendo `[]`.
  - Timeout con `AbortController` (usando fake timers de Vitest o promesa abortable) → aborta el `signal`, limpia timer y lanza `DeezerClientError('TIMEOUT')`, respetando tanto `AppConfigService.httpTimeoutMs` como `options.timeoutMs`.
  - HTTP 429 → `DeezerClientError('RATE_LIMITED', { statusCode: 429 })`.
  - HTTP 500/503 → `DeezerClientError('HTTP_ERROR', { statusCode })`.
  - Error de red → `DeezerClientError('NETWORK_ERROR', { cause })`.
  - JSON corrupto en HTTP 200 → `DeezerClientError('INVALID_RESPONSE', { statusCode: 200 })`.
  - HTTP 200 con `{ error: { code: 4, ... } }` y otro `{ error }` → `RATE_LIMITED` y `API_ERROR` respectivamente, verificando que `fetch` se invoca exactamente 1 vez (sin reintentos).
  - Resolución mediante NestJS `Test.createTestingModule` inyectando `AppConfigService` y `DEEZER_FETCH_TOKEN`.
- **E2E (`test/*.e2e-spec.ts`):** no aplica en esta feature (no expone endpoints HTTP; el endpoint público llega en `#15`).
- **Mocks / Fakes:** se mockea únicamente la frontera HTTP inyectando `FetchLike` vía `DEEZER_FETCH_TOKEN` / constructor con `vi.fn<FetchLike>()` y `Response` reales de Node 22. **Nunca** realizar llamadas reales a `api.deezer.com`.
