# Design — 004-catalog-service

## Contexto heredado (decisiones previas y arquitectura)

Este contexto proviene de `docs/architecture.md`, `AGENTS.md`, `specs/001-deezer-client/`, `specs/002-track-matcher/`, `specs/003-itunes-fallback/` y Engram (`#217`, `#218`, `#249`), y debe respetarse en la implementación (el implementador no tiene acceso a Engram):

- **Configuración existente (`src/config/`):** `AppConfigModule` es `@Global()` y exporta `AppConfigService`, que ya expone `catalogConcurrency: number` (env `CATALOG_CONCURRENCY`, entero `1..20`, default `5`) y `httpTimeoutMs: number` (default `8000`). Nunca leer `process.env` fuera de `src/config/`.
- **Cliente primario (`src/catalog/deezer.client.ts`):** `DeezerClient.searchTracks(query, options?)` ejecuta `GET /search?q=<artist> <title>&limit=3` (query plana, ISRC directo), devuelve `DeezerTrack[]` (`[]` si no hay resultados) y lanza `DeezerClientError` (`TIMEOUT`, `RATE_LIMITED`, `HTTP_ERROR`, `API_ERROR`, `NETWORK_ERROR`, `INVALID_RESPONSE`) ante fallos del proveedor. `DeezerTrack` expone `deezerTrackId`, `isrc: string | null`, `title`, `artist`, `album`, `durationSec`, `rank`, `explicit`, `previewUrl: string | null`, `coverUrl: string | null` y `externalUrl`.
- **Matcher y deduplicador (`src/catalog/track-matcher.ts`):**
  - `selectBestTrackMatch(proposal, candidates, options?)` valida candidatos contra umbrales (`minArtistScore: 0.75`, `minTitleScore: 0.85`, `minScore: 0.75`), rechaza variantes junk (`karaoke`, `cover`, `tribute`, `lullaby`, `8-bit`) y variantes condicionales no pedidas, y desempata por `compareTrackQuality`.
  - `deduplicateTracks(tracks)` deduplica sin mutar por `isrc` normalizado y clave fallback `artist::title` (conservando variantes condicionales distintas como estudio vs `En Vivo`), eligiendo un único ganador por calidad (`previewUrl` > `coverUrl` > `isrc` > `album` > `rank ?? popularityRank` > orden original) sin mezclar campos entre IDs distintos.
- **Cliente de respaldo (`src/catalog/itunes.client.ts`):** `ItunesClient.findFallback(query, options?)` recibe `{ artist, title, previewUrl?, coverUrl? }` (compatible directamente con `DeezerTrack`), aplica `needsItunesFallback`, respeta su protección interna 429 (ventana deslizante `20 req / 60 s` + cooldown tras HTTP `429`), exige matching local sin perder variantes condicionales pedidas, prioriza preview sobre portada y degrada silenciosamente a `null` (`Logger.warn`).
- **Errores de dominio (`src/common/errors.ts`):** `DomainException` ya soporta `ERROR_CODES` incluyendo `'CATALOG_UNAVAILABLE'` y es formateado globalmente por `HttpExceptionFilter`.
- **Contrato v1.0.0 (`docs/architecture.md`) y ToS:** cada track del contrato público expone `isrc`, `deezerTrackId`, `title`, `artist`, `album`, `durationSec`, `explicit`, `popularityRank`, `coverUrl`, `previewUrl`, `previewSource` (`"deezer" | "itunes" | "none"`), `externalUrl` y `reason` (cuando viene del LLM). ToS: nunca descargar ni cachear audio en servidor; atribución visible a Deezer con enlace al track y *"provided courtesy of iTunes"* cuando aplique.
- **Módulo NestJS diferido a esta feature:** tanto `001-deezer-client` como `003-itunes-fallback` dejaron explícitamente el registro de `CatalogModule` en `AppModule` para `#9` (`004-catalog-service`).

## Decisiones de diseño

- **Pipeline en 2 fases con deduplicación intermedia (decisión confirmada):** `CatalogService.resolveBatch` ejecuta:
  1. **Fase 1 (Deezer + matching):** resuelve todas las propuestas válidas con `mapWithConcurrency(..., concurrency)` invocando `deezerClient.searchTracks` + `selectBestTrackMatch`.
  2. **Deduplicación:** ejecuta `deduplicateTracks` sobre los tracks matcheados antes de consultar iTunes.
  3. **Fase 2 (fallback condicional a iTunes):** identifica los tracks sobrevivientes que cumplen `needsItunesFallback(track)` y ejecuta `mapWithConcurrency(..., concurrency)` invocando `itunesClient.findFallback`.
  - *Por qué:* iTunes tiene un rate limit estricto de ~20 req/min por IP. Deduplicar antes de Fase 2 evita consultar iTunes dos veces por duplicados del mismo tema y elimina por completo llamadas a iTunes cuando un duplicado tiene preview/portada en Deezer (gana en `compareTrackQuality`). Además, como iTunes solo rellena `previewUrl`/`coverUrl` sin cambiar `isrc`, `artist` ni `title`, deduplicar antes mantiene la misma identidad de canciones y alinea al 100% `stats` y `attribution` con `tracks[]`. Como Fase 2 corre tras Fase 1, las peticiones en vuelo nunca superan `concurrency` en ninguna fase ni de forma combinada.
- **Fallos parciales tolerados vs caída total con `CATALOG_UNAVAILABLE` (decisión confirmada):** si una consulta a `DeezerClient.searchTracks` falla con `DeezerClientError` (u otro error), se registra `Logger.warn` y la propuesta entra en `unresolved` con `reason: 'deezer_error'` sin abortar el resto del lote. Solo cuando el **100% de las consultas válidas a Deezer** del lote fallan (`validCount > 0 && deezerErrorCount === validCount`), `resolveBatch` lanza `DomainException('CATALOG_UNAVAILABLE', 'Music catalog provider (Deezer) is currently unavailable', HttpStatus.SERVICE_UNAVAILABLE, { attemptedCount, failedCount })`. Así, `#12` y `#15` obtienen `503 CATALOG_UNAVAILABLE` ante caída global de Deezer sin perder resiliencia ante fallos parciales aislados.
- **Atribución ToS a nivel de lote y contrato limpio por track (decisión confirmada):** cada `ResolvedCatalogTrack` respeta exactamente los campos del contrato v1.0.0 de `docs/architecture.md` (`externalUrl` apunta al track en Deezer; `previewSource` es `'deezer' | 'itunes' | 'none'`). La atribución de proveedores vive en `CatalogResolutionResult.attribution`:
  - `deezer`: `{ name: 'Deezer', url: 'https://www.deezer.com' }` (siempre presente).
  - `itunes?`: `{ name: 'iTunes', notice: 'provided courtesy of iTunes', url: 'https://www.apple.com/itunes/' }` (presente **únicamente** cuando `fallbackUsedCount > 0`, es decir, cuando al menos un track final efectivamente tomó `previewUrl` o `coverUrl` de iTunes).
  - `providers`: `[]` si `tracks.length === 0`, `['deezer']` si `tracks.length > 0 && fallbackUsedCount === 0`, y `['deezer', 'itunes']` si `fallbackUsedCount > 0`.
- **Preservación de `reason` y reporte tipado de `unresolved` para `#12` (decisión confirmada):** `CatalogTrackProposal` extiende `TrackProposal` con `reason?: string`. Si viene definido, se conserva en el `ResolvedCatalogTrack` resultante. Cada propuesta que no produjo match se devuelve en `unresolved` (en su orden original de entrada) con `{ proposal, reason }` donde `reason` es `'invalid_proposal' | 'not_found' | 'no_match' | 'deezer_error'`. Los duplicados fusionados por `deduplicateTracks` **no** se agregan a `unresolved` (sí se resolvieron).
- **Cola de concurrencia propia sin dependencias npm (`src/catalog/concurrency.ts`):** un pool de `workerCount = Math.min(effectiveConcurrency, items.length)` corrutinas compartiendo un índice atómico en JS single-thread es compacto (~35 líneas), 100% tipado con TypeScript estricto (`noUncheckedIndexedAccess`), preserva el orden de resultados y evita fricción ESM/CJS de librerías externas en NestJS CommonJS.
- **Inyección DI explícita (`@Inject`):** igual que `DeezerClient` e `ItunesClient`, `CatalogService` decora explícitamente cada parámetro del constructor con `@Inject(...)` para total compatibilidad con SWC en Vitest y NestJS v11.

## Contratos e interfaces

### Módulos y archivos

- `src/catalog/catalog.types.ts` — Constantes de concurrencia/atribución y tipos públicos (`PreviewSource`, `CatalogProvider`, `UnresolvedCatalogReason`, `CatalogTrackProposal`, `ResolvedCatalogTrack`, `UnresolvedCatalogProposal`, `CatalogResolutionStats`, `CatalogAttribution`, `CatalogResolveOptions`, `CatalogResolutionResult`).
- `src/catalog/concurrency.ts` — Función pura asíncrona `mapWithConcurrency` y helper de normalización de concurrencia.
- `src/catalog/catalog.service.ts` — Clase `@Injectable() CatalogService` con `resolveBatch`.
- `src/catalog/catalog.module.ts` — Módulo NestJS `@Module() CatalogModule` registrando y exportando `DeezerClient`, `ItunesClient` y `CatalogService`.
- `src/catalog/index.ts` — Re-exporta `CatalogModule`, `CatalogService`, `mapWithConcurrency` y toda la API pública de `catalog.types.ts` junto a Deezer, Track Matcher e iTunes.
- `src/app.module.ts` — Importa `CatalogModule` junto a `AppConfigModule` y `HealthModule`.

### Constantes y tipos (`src/catalog/catalog.types.ts`)

```ts
import type { DeezerSearchOptions } from './deezer.types';
import type { ItunesSearchOptions } from './itunes.types';
import type { TrackMatchOptions, TrackProposal } from './track-matcher.types';

export const CATALOG_DEFAULT_CONCURRENCY = 5;
export const CATALOG_MIN_CONCURRENCY = 1;
export const CATALOG_MAX_CONCURRENCY = 20;

export const PREVIEW_SOURCES = ['deezer', 'itunes', 'none'] as const;
export type PreviewSource = (typeof PREVIEW_SOURCES)[number];

export const CATALOG_PROVIDERS = ['deezer', 'itunes'] as const;
export type CatalogProvider = (typeof CATALOG_PROVIDERS)[number];

export const UNRESOLVED_CATALOG_REASONS = [
  'invalid_proposal',
  'not_found',
  'no_match',
  'deezer_error',
] as const;
export type UnresolvedCatalogReason = (typeof UNRESOLVED_CATALOG_REASONS)[number];

export const DEEZER_ATTRIBUTION = {
  name: 'Deezer',
  url: 'https://www.deezer.com',
} as const;

export const ITUNES_ATTRIBUTION = {
  name: 'iTunes',
  notice: 'provided courtesy of iTunes',
  url: 'https://www.apple.com/itunes/',
} as const;

export interface CatalogDeezerAttribution {
  name: 'Deezer';
  url: 'https://www.deezer.com';
}

export interface CatalogItunesAttribution {
  name: 'iTunes';
  notice: 'provided courtesy of iTunes';
  url: 'https://www.apple.com/itunes/';
}

export interface CatalogAttribution {
  providers: readonly CatalogProvider[];
  deezer: CatalogDeezerAttribution;
  itunes?: CatalogItunesAttribution;
}

export interface CatalogTrackProposal extends TrackProposal {
  /** Razón opcional generada por el LLM para explicar la selección de la canción. */
  reason?: string;
}

export interface ResolvedCatalogTrack {
  isrc: string | null;
  deezerTrackId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  explicit: boolean;
  popularityRank: number;
  coverUrl: string | null;
  previewUrl: string | null;
  previewSource: PreviewSource;
  externalUrl: string;
  reason?: string;
}

export interface UnresolvedCatalogProposal {
  proposal: CatalogTrackProposal;
  reason: UnresolvedCatalogReason;
}

export interface CatalogResolutionStats {
  proposedCount: number;
  resolvedCount: number;
  fallbackUsedCount: number;
  missingPreviewCount: number;
}

export interface CatalogResolveOptions {
  /** Límite de peticiones simultáneas en vuelo (entero acotado a 1..20; default: AppConfigService.catalogConcurrency). */
  concurrency?: number;
  /** Opciones opcionales reenviadas a DeezerClient.searchTracks. */
  deezerOptions?: DeezerSearchOptions;
  /** Opciones opcionales reenviadas a ItunesClient.findFallback. */
  itunesOptions?: ItunesSearchOptions;
  /** Umbrales opcionales pasados a selectBestTrackMatch sobre resultados de Deezer. */
  matchOptions?: TrackMatchOptions;
}

export interface CatalogResolutionResult {
  tracks: ResolvedCatalogTrack[];
  unresolved: UnresolvedCatalogProposal[];
  stats: CatalogResolutionStats;
  attribution: CatalogAttribution;
}
```

### Ejecutor de concurrencia (`src/catalog/concurrency.ts`)

```ts
export function normalizeConcurrency(
  value: number | undefined,
  fallback = CATALOG_DEFAULT_CONCURRENCY,
): number;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]>;
```

Contrato de comportamiento:
- `normalizeConcurrency`: si `value` es finito y `> 0`, aplica `Math.trunc(value)` y lo acota a `[CATALOG_MIN_CONCURRENCY, CATALOG_MAX_CONCURRENCY]` (`1..20`); si no, sanitiza `fallback` con las mismas reglas (cayendo finalmente a `CATALOG_DEFAULT_CONCURRENCY = 5`).
- `mapWithConcurrency`:
  - Si `items.length === 0`, retorna `[]` sin invocar `worker`.
  - Lanza exactamente `Math.min(normalizeConcurrency(concurrency), items.length)` workers concurrentes.
  - Cada worker toma el siguiente índice disponible, ejecuta `await worker(item, index)` y guarda el resultado en `results[index]`, preservando exactamente el orden de `items`.
  - Si un worker rechaza, deja de tomar nuevos índices (`aborted = true`), espera a que terminen los workers ya en vuelo (evitando rechazos no manejados) y relanza el primer error ocurrido.

### Servicio de catálogo (`src/catalog/catalog.service.ts`)

```ts
@Injectable()
export class CatalogService {
  constructor(
    @Inject(DeezerClient) private readonly deezerClient: DeezerClient,
    @Inject(ItunesClient) private readonly itunesClient: ItunesClient,
    @Inject(AppConfigService) private readonly config: AppConfigService,
  );

  async resolveBatch(
    proposals: readonly CatalogTrackProposal[],
    options?: CatalogResolveOptions,
  ): Promise<CatalogResolutionResult>;
}
```

Contrato de comportamiento de `resolveBatch`:
1. Calcula `proposedCount = proposals.length`. Si `proposedCount === 0`, retorna resultado vacío con `stats` en `0` y `attribution: { providers: [], deezer: DEEZER_ATTRIBUTION }`.
2. Calcula `concurrency = normalizeConcurrency(options?.concurrency, this.config.catalogConcurrency)`.
3. Valida cada propuesta: las que tengan `!proposal.artist.trim() || !proposal.title.trim()` se marcan con `reason: 'invalid_proposal'` sin llamar a Deezer ni iTunes. Si no hay ninguna propuesta válida, retorna de inmediato `tracks: []`, todas en `unresolved`, sin lanzar `CATALOG_UNAVAILABLE`.
4. **Fase 1 (Deezer + matching):** ejecuta `mapWithConcurrency` sobre las propuestas válidas con límite `concurrency`:
   - Llama `this.deezerClient.searchTracks({ artist, title }, options?.deezerOptions)`.
   - Ante error (ej. `DeezerClientError`): registra `this.logger.warn(...)` con artista, título y motivo/mensaje, y marca la propuesta como `unresolved` (`'deezer_error'`).
   - Ante `candidates.length === 0`: marca como `unresolved` (`'not_found'`).
   - Descarta con `filterRequestedVersion` los candidatos sin la variante condicional pedida (el matcher de `002` solo les resta `0.10`) y ejecuta `selectBestTrackMatch({ artist, title }, ..., options?.matchOptions)` sobre el resto. Si retorna `null`, marca como `unresolved` (`'no_match'`).
   - Si hay match, proyecta `DeezerTrack` a un registro con `popularityRank: candidate.rank`, `previewSource: candidate.previewUrl?.trim() ? 'deezer' : 'none'` y `reason` solo si vino definido en la propuesta.
5. Si el 100% de las propuestas válidas falló con error de Deezer (`deezerErrorCount === validProposals.length`), lanza `new DomainException('CATALOG_UNAVAILABLE', 'Music catalog provider (Deezer) is currently unavailable', HttpStatus.SERVICE_UNAVAILABLE, { attemptedCount: validProposals.length, failedCount: deezerErrorCount })`.
6. Reconstruye `unresolved` respetando el orden original de `proposals`.
7. **Deduplicación:** aplica `deduplicateTracks` sobre los tracks matcheados (en su orden original de aparición). Los duplicados descartados no pasan a `unresolved`.
8. **Fase 2 (iTunes fallback condicional):** filtra los índices de los tracks sobrevivientes que cumplen `needsItunesFallback(track)` y ejecuta `mapWithConcurrency` sobre esos índices con límite `concurrency`:
   - Llama `this.itunesClient.findFallback({ artist: track.artist, title: track.title, previewUrl: track.previewUrl, coverUrl: track.coverUrl }, options?.itunesOptions)` dentro de `try/catch` defensivo (`Logger.warn` → `null` si lanza).
   - Sin sobrescribir campos ya presentes de Deezer:
     - Si faltaba `previewUrl` y `fallback?.previewUrl?.trim()` existe: asigna `previewUrl = fallback.previewUrl`, `previewSource = 'itunes'` y marca `usedItunes = true`.
     - Si faltaba `coverUrl` y `fallback?.coverUrl?.trim()` existe: asigna `coverUrl = fallback.coverUrl` y marca `usedItunes = true` (manteniendo `previewSource` en `'deezer'` o `'none'` según corresponda).
     - Si al finalizar no hay `previewUrl`, conserva el track con `previewUrl: null` y `previewSource: 'none'`.
9. Calcula `stats` (`proposedCount`, `resolvedCount: tracks.length`, `fallbackUsedCount`, `missingPreviewCount`) y `attribution`:
   - `tracks.length === 0` → `{ providers: [], deezer: DEEZER_ATTRIBUTION }`.
   - `fallbackUsedCount === 0` → `{ providers: ['deezer'], deezer: DEEZER_ATTRIBUTION }`.
   - `fallbackUsedCount > 0` → `{ providers: ['deezer', 'itunes'], deezer: DEEZER_ATTRIBUTION, itunes: ITUNES_ATTRIBUTION }`.

### Módulo NestJS (`src/catalog/catalog.module.ts`)

```ts
@Module({
  providers: [DeezerClient, ItunesClient, CatalogService],
  exports: [DeezerClient, ItunesClient, CatalogService],
})
export class CatalogModule {}
```

Y en `src/app.module.ts`: agregar `CatalogModule` al arreglo `imports`.

### Códigos de error

- `CATALOG_UNAVAILABLE` (`DomainException`, HTTP `503 Service Unavailable`): lanzado exclusivamente cuando el 100% de las búsquedas válidas a Deezer en un lote falla con error del proveedor (`DeezerClientError` o fallo inesperado de `DeezerClient`).
- Fallos parciales de Deezer y cualquier fallo/ausencia en iTunes se degradan sin lanzar excepción, con trazabilidad vía `Logger.warn`.

## Pruebas

### Fixtures realistas y casos opuestos obligatorios

Las pruebas deben usar fixtures realistas de canciones (múltiples artistas, colaboraciones, remasters, variantes condicionales, previews `.mp3` con `hdnea=exp=...` de Deezer y `.m4a` + portadas `600x600bb.jpg` de iTunes) cubriendo explícitamente **pares positivos y sus casos opuestos**:

1. **Concurrencia acotada (`concurrency.spec.ts` y `catalog.service.spec.ts`):**
   - Lote de **25 candidatos** con `CATALOG_CONCURRENCY = 5`: verifica que `maxInFlight === 5` (realmente concurrente, `> 1`, y nunca `> 5`), que el orden de salida coincide con el orden original aunque las promesas resuelvan en orden invertido/variable, y que `options.concurrency` (ej. `3`) sobreescribe el valor de `AppConfigService`.
   - Caso opuesto: lote con menos elementos que el límite (ej. 2 elementos con concurrencia `5` → `maxInFlight <= 2`), concurrencia `1` (estrictamente secuencial `maxInFlight === 1`), concurrencia inválida (`0`, `-3`, `NaN`, `99` → normalizada a default / acotada a `20`), y error en un worker de `mapWithConcurrency` deteniendo nuevas tareas sin rechazos no manejados.
2. **Fallback condicional a iTunes y `previewSource` (`catalog.service.spec.ts`):**
   - Track completo de Deezer (`previewUrl` + `coverUrl`) → **0 llamadas** a `ItunesClient.findFallback`, `previewSource: 'deezer'`, `fallbackUsedCount: 0`, `attribution` solo Deezer (`providers: ['deezer']`, sin `itunes`).
   - Falta solo `previewUrl` (Deezer trae `coverUrl`) → llama a iTunes; usa `previewUrl` de iTunes, conserva `coverUrl` de Deezer, `previewSource: 'itunes'`, `fallbackUsedCount: 1`, `attribution.itunes.notice === 'provided courtesy of iTunes'`.
   - Falta solo `coverUrl` (Deezer trae `previewUrl`) → llama a iTunes; conserva `previewUrl` de Deezer (`previewSource: 'deezer'`) aunque iTunes también devuelva `previewUrl`, adopta `coverUrl` de iTunes, `fallbackUsedCount: 1`, `attribution.providers` incluye `'itunes'`.
   - Faltan ambos y iTunes devuelve solo `coverUrl` (`previewUrl: null`) → conserva el track con `previewUrl: null`, `previewSource: 'none'`, `coverUrl` de iTunes, `fallbackUsedCount: 1`, `missingPreviewCount: 1`, `attribution` incluye `'itunes'`.
   - Falta `previewUrl` y iTunes devuelve `null` (429 / cooldown / sin match) → conserva el track con `previewUrl: null`, `previewSource: 'none'`, `fallbackUsedCount: 0`, `missingPreviewCount: 1`, y `attribution` **no** incluye `'itunes'`.
   - Caso opuesto defensivo: si `itunesClient.findFallback` lanza excepción inesperada → se captura con `Logger.warn`, el track sobrevive con `previewSource: 'none'` y el lote termina normalmente.
   - Concurrencia en Fase 2: lote donde 10 tracks carecen de preview con concurrencia `3` → `maxItunesInFlight <= 3` y `> 1`.
3. **Deduplicación por ISRC y `artist::title` (`catalog.service.spec.ts`):**
   - Duplicado por mismo `isrc` (distinto casing/guiones) → sobrevive 1 único track; `resolvedCount` refleja la lista deduplicada y `unresolved` no incluye el duplicado.
   - Duplicado por distinto `isrc` con mismo `artist::title` (ej. original con preview en Deezer vs `2011 Remaster` sin preview en Deezer) → gana el track con preview en Deezer y **no se llama a iTunes** (0 llamadas).
   - Dos propuestas resolviendo al mismo track sin preview en Deezer → deduplicado antes de Fase 2, `itunesClient.findFallback` se llama **1 sola vez** (no 2).
   - Caso opuesto: `Soda Stereo - De Música Ligera` (estudio) y `Soda Stereo - De Música Ligera (En Vivo)` (live) → **no** se fusionan, ambos sobreviven.
4. **Matching, `reason`, `unresolved` y errores de Deezer (`catalog.service.spec.ts`):**
   - `reason` del LLM preservado en cada track resuelto; omitido cuando no vino en la propuesta.
   - Mezcla en un mismo lote: propuesta válida resuelta + propuesta inválida (`artist: '   '`) → `'invalid_proposal'` + Deezer `[]` → `'not_found'` + Deezer devuelve solo junk/mismatch (`Karaoke` / `Queen Latifah`) → `'no_match'` (sin llamar a iTunes) + Deezer lanza `DeezerClientError('TIMEOUT')` → `'deezer_error'` (`Logger.warn`, no aborta el lote). Verifica orden determinista en `unresolved`.
   - Caída total de Deezer (100% de las consultas válidas lanzan `DeezerClientError('RATE_LIMITED')` o `'NETWORK_ERROR'`) → lanza `DomainException` con `code: 'CATALOG_UNAVAILABLE'` y `getStatus() === 503`.
   - Caso opuesto: lote con 1 error de Deezer + 1 `not_found` (`[]`) → **no** lanza `CATALOG_UNAVAILABLE` (Deezer respondió en 1 consulta); lote con solo propuestas inválidas → **no** lanza `CATALOG_UNAVAILABLE` y 0 llamadas a Deezer.
   - Lote vacío `[]` → 0 llamadas, `stats` en `0`, `attribution.providers: []`.
5. **Módulo NestJS, integración DI offline y barrel (`catalog.module.spec.ts`):**
   - Resolución de `CatalogService`, `DeezerClient` e `ItunesClient` desde `CatalogModule` y desde `AppModule` con `Test.createTestingModule`.
   - Flujo integrado offline usando `CatalogService` + `DeezerClient` real + `ItunesClient` real inyectando únicamente `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` con respuestas HTTP `Response` realistas (validando concurrencia, matching, deduplicación, fallback `.m4a`/`600x600bb.jpg`, `previewSource`, `stats` y `attribution` de extremo a extremo sin red).
   - Verificación de todas las exportaciones públicas desde `src/catalog/index.ts`.

### Distribución de tests

- **Unitarios (`src/catalog/concurrency.spec.ts`):** cubre CA-1 y CA-5 (`normalizeConcurrency`, `mapWithConcurrency` con 25 elementos, verificación de pico de concurrencia, preservación de orden, casos límite y rechazo limpio).
- **Unitarios (`src/catalog/catalog.service.spec.ts`):** cubre CA-1, CA-2, CA-3, CA-4 y CA-5 (orquestación completa de `CatalogService` con fakes inyectados de `DeezerClient` e `ItunesClient`, incluyendo lote de 25 tracks, concurrencia, fallback condicional, deduplicación previa a iTunes, `previewSource`, `stats`, `attribution`, `unresolved`, `reason`, fallos parciales y `CATALOG_UNAVAILABLE`).
- **Integración DI offline (`src/catalog/catalog.module.spec.ts`):** cubre CA-5 (`CatalogModule`, `AppModule`, barrel `src/catalog/index.ts` y flujo integrado con `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` mockeados).
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para confirmar que importar `CatalogModule` en `AppModule` no introduce regresiones; no se agregan endpoints HTTP en esta feature (llegan en `#15`).
- **Mocks / Fakes:** en `catalog.service.spec.ts` se mockean `DeezerClient.searchTracks` y `ItunesClient.findFallback`; en `catalog.module.spec.ts` se mockea únicamente la frontera HTTP vía `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` con `Response` reales de Node 22. **Nunca** realizar llamadas reales a `api.deezer.com` ni a `itunes.apple.com`.
