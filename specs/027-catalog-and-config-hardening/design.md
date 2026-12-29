# Design — 027-catalog-and-config-hardening

## Decisiones de diseño

1. **Separar `data: []` de lote totalmente inválido en Deezer sin romper la firma pública existente (`#111`):**
   - `parseDeezerSearchResponseWithStats(payload: unknown): DeezerSearchParseResult` encapsula el parseo y retorna `{ tracks, discardedCount }`.
   - Si `envelope.data.data.length > 0 && tracks.length === 0`, lanza `new DeezerClientError('INVALID_RESPONSE', 'Invalid Deezer search response: all items in data were invalid')`.
   - `parseDeezerSearchResponse(payload: unknown): DeezerTrack[]` se mantiene como wrapper directo (`parseDeezerSearchResponseWithStats(payload).tracks`) para conservar compatibilidad con callers y tests existentes.
   - `DeezerClient` inyecta opcionalmente `@Optional() @Inject(PIPELINE_METRICS_TOKEN) private readonly metrics?: PipelineMetricsRecorder` y usa `new Logger(DeezerClient.name)`. Cuando `discardedCount > 0` en un lote mixto, registra `this.metrics?.recordDegradation({ stage: 'resolve_catalog', provider: 'deezer', reason: 'invalid_output', count: discardedCount })` y emite `this.logger.warn(formatStructuredLog({ event: 'provider_degradation', stage: 'resolve_catalog', provider: 'deezer', code: 'INVALID_RESPONSE_ITEMS', count: discardedCount }))`, sin serializar nunca el payload ni campos del ítem inválido.
   - Cuando todo el proveedor falla por formato, `DeezerClient` lanza `INVALID_RESPONSE`, `CatalogService.searchDeezer` lo clasifica como `deezer_error` y `CatalogService.resolveBatch` lanza `DomainException('CATALOG_UNAVAILABLE', ..., 503)` cuando `failedCount === valid.length`. En pase 1 (`state.resolvedTracks.length === 0`), `resolve_catalog` propaga la excepción y el grafo termina sin invocar `fill_gaps` (1 sola llamada a Gemini).

2. **Validación ISO 3901 estricta en `normalizeIsrc` y propagación en toda la tubería (`#112`):**
   - ISO 3901 define 12 caracteres tras quitar espacios y guiones: 2 letras de país + 3 alfanuméricos de registrante + 2 dígitos de año + 5 dígitos de designación (`ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/`).
   - `normalizeIsrc` devuelve la cadena canónica en mayúsculas si cumple `ISRC_PATTERN`, o `null` en caso contrario (rechazando `N/A`, `UNKNOWN`, `NONE`, `000000000000`, longitudes inválidas, etc.).
   - `parseDeezerSearchResponseWithStats` aplica `normalizeIsrc(track.isrc)` al construir `DeezerTrack`, conservando siempre la pista con `isrc: null` si el dato es inválido.
   - `assembleResponse` normaliza defensivamente `isrc: normalizeIsrc(track.isrc)` para garantizar que ningún valor placeholder llegue al payload HTTP aunque provenga de un resolver mockeado.
   - `groupTracksByIdentity` y `compareTrackQuality` ya consumen `normalizeIsrc`, por lo que `deduplicateTracks` y `evaluateNoDuplicates` quedan alineados automáticamente.
   - `PlaylistTrackDto.isrc` añade `pattern`, `example` y `description` en `@ApiProperty` y se regenera `openapi/openapi.json` con `pnpm openapi:export`.

3. **Política de duración desconocida (`durationSec <= 0`) en dos capas complementarias (`#113`):**
   - **No rechazar `duration: 0` en `deezer.schema.ts`:** `duration: 0` es un dato incompleto del catálogo, no una ruptura del contrato JSON de Deezer. Rechazarlo en el parser lo confundiría con `INVALID_RESPONSE` (`#111`) y produciría `503 CATALOG_UNAVAILABLE` en lugar de degradación de pista / `422 INSUFFICIENT_TRACKS`.
   - **Capa 1 — `CatalogService`:** tras obtener `candidates` de Deezer y filtrar versión pedida (`filterRequestedVersion`), separar candidatos con duración verificada (`Number.isFinite(c.durationSec) && c.durationSec > 0`). Si existe al menos uno con duración válida, `selectBestTrackMatch` corre sobre los candidatos con duración verificada (permitiendo que gane una versión válida si Deezer devolvió una entrada de `0 s` y otra de `210 s`). Si no se logra match con duración verificada pero sí había un match con `durationSec <= 0`, `searchDeezer` registra `recordProviderResult(this.metrics, { stage: 'resolve_catalog', provider: 'deezer', outcome: 'degraded', reason: 'unknown_duration', durationMs })`, emite log estructurado `code: 'UNKNOWN_DURATION'` y devuelve `{ proposal, reason: 'unknown_duration' }`.
   - **Capa 2 — `validate_and_fit` y selectores puros:** `filterEligibleTracks` rechaza cualquier pista con `!Number.isFinite(track.durationSec) || track.durationSec <= 0`, la añade a `rejectedTracks` e incrementa `rejectedUnknownDurationCount`. `validateAndFit` / `createValidateAndFitNode` registra `metrics?.recordDegradation({ stage: 'validate_and_fit', provider: 'deezer', reason: 'unknown_duration', count })` y log estructurado (`code: 'UNKNOWN_DURATION'`, `count`) cuando `rejectedUnknownDurationCount > 0`.
   - Defensivamente, `selectTracksByCount`, `fitTracksToDurationAndPopularity` y `selectTracksByDurationAndPopularity` excluyen pistas con `durationSec <= 0` incluso si se invocan directamente sin pasar por `filterEligibleTracks` (incluyendo la rama `poolSum < bounds.minDurationSec` en `fitTracksToDurationAndPopularity` y la rama combinada `count && duration` en `selectTracksByDurationAndPopularity`).
   - Si el pool resultante queda vacío únicamente por duración desconocida, `gapReport.reason` es `'all_tracks_unknown_duration'` (y `'all_tracks_filtered'` si coexistió con rechazos por `explicit` o `excludedArtists`).

4. **Canonicalización estricta de `CORS_ORIGINS` en `env.schema.ts` (`#114`):**
   - Helper exportado `canonicalizeCorsOrigin(raw: string): string | null` (o validación interna reutilizable en `src/config/env.schema.ts`).
   - Reglas de aceptación para cada entrada tras `trim()`:
     1. Rechazar si contiene `?` o `#` (evita aceptar silenciosamente `https://app.example?` o `https://app.example#`).
     2. Rechazar si el segmento de autoridad (entre `://` y el primer `/`) contiene `@` (evita `user:pass@`, `user@` y `@` vacío).
     3. Parsear con `new URL(entry)`; exigir `parsed.protocol === 'http:' || parsed.protocol === 'https:'`, `parsed.username === ''`, `parsed.password === ''`, `parsed.pathname === '/'` (permite origen sin barra o con una sola barra final `/` en raíz; rechaza `/api`, `//`, etc.), `parsed.search === ''`, `parsed.hash === ''`, y `parsed.origin !== 'null'`.
     4. Retornar `parsed.origin` (esquema y host en minúsculas, sin barra final, sin puerto por defecto `:80`/`:443`, conservando puertos explícitos como `:3000`).
   - En `envSchema`: dividir por `,`, limpiar espacios y descartar segmentos vacíos; si queda vacío o **cualquier** entrada falla `canonicalizeCorsOrigin`, agregar issue en `CORS_ORIGINS` con mensaje claro (fail-fast); si todas son válidas, deduplicar preservando el orden de aparición.
   - `createCorsOptions` en `src/common/cors.ts` mantiene comparación exacta sobre `requestOrigin` (una petición con `Origin: https://app.example/` sigue siendo rechazada).

5. **Notas de contexto del codebase para el Implementador (sin acceso a Engram):**
   - **No modificar** las interfaces `CatalogResolveOptions` ni `ResolveCatalogNodeOptions`: existen aserciones de tipo exacto en `src/catalog/concurrency.spec.ts` y en specs de `resolve-catalog.node` que fallarían si se agregan campos nuevos a esas interfaces.
   - En tests de DI offline con `CatalogModule`, inyectar tokens opcionales de Deezer/iTunes (`DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`) y nunca permitir llamadas a `globalThis.fetch`.

## Contratos e interfaces

- **Módulos / archivos:**
  - `src/common/structured-log.ts`
  - `src/common/pipeline-metrics.ts`
  - `src/catalog/deezer.schema.ts`, `src/catalog/deezer.client.ts`, `src/catalog/index.ts`
  - `src/catalog/track-normalizer.ts`, `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`
  - `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/duration-popularity-fit.ts`, `src/agent/nodes/assemble-response.node.ts`
  - `src/playlists/dto/generate-playlist-response.dto.ts`, `openapi/openapi.json`
  - `src/config/env.schema.ts`, `.env.example`, `README.md`

- **Firmas exportadas / DTOs / Zod schemas:**

  1. **Observabilidad (`src/common/structured-log.ts`, `src/common/pipeline-metrics.ts`):**
     - `StructuredLogEntry`: añadir campo opcional `count?: number;` (serializado como entero no negativo en `formatStructuredLog` si es finito y `>= 0`).
     - `DEGRADATION_REASONS`: añadir `'unknown_duration'`.

  2. **Parser y cliente Deezer (`src/catalog/deezer.schema.ts`, `src/catalog/deezer.client.ts`):**
     ```ts
     export interface DeezerSearchParseResult {
       tracks: DeezerTrack[];
       discardedCount: number;
     }

     export function parseDeezerSearchResponseWithStats(payload: unknown): DeezerSearchParseResult;
     export function parseDeezerSearchResponse(payload: unknown): DeezerTrack[];
     ```
     - Re-exportar `parseDeezerSearchResponseWithStats` y `type DeezerSearchParseResult` desde `src/catalog/index.ts`.
     - `DeezerClient` añade parámetro opcional al final del constructor:
       `@Optional() @Inject(PIPELINE_METRICS_TOKEN) private readonly metrics?: PipelineMetricsRecorder`.

  3. **Normalización ISRC y DTO (`src/catalog/track-normalizer.ts`, `src/playlists/dto/generate-playlist-response.dto.ts`):**
     ```ts
     export const ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
     export function isValidIsrc(value: string): boolean;
     export function normalizeIsrc(isrc: string | null | undefined): string | null;
     ```
     - `PlaylistTrackDto.isrc`:
       ```ts
       @ApiProperty({
         type: String,
         nullable: true,
         pattern: '^[A-Z]{2}[A-Z0-9]{3}\\d{7}$',
         example: 'USUG11000432',
         description:
           'Normalized ISO 3901 ISRC identifier (12 characters without separators), or null when unavailable or invalid.',
       })
       isrc!: string | null;
       ```

  4. **Política de duración `0` (`src/catalog/catalog.types.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/duration-popularity-fit.ts`):**
     - `UNRESOLVED_CATALOG_REASONS`: añadir `'unknown_duration'`.
     - `PERMANENT_UNRESOLVED_REASONS`: incluir `'unknown_duration'`.
     - `GAP_REASONS`: añadir `'all_tracks_unknown_duration'`.
     - `FilterTracksResult`: añadir `rejectedUnknownDurationCount: number;` (y `FilterRejectionSummary` / `FitFilterSummary` incluyen `rejectedUnknownDurationCount?: number` para compatibilidad con callers existentes).
     - Helper puro de verificación de duración válida: `Number.isFinite(track.durationSec) && track.durationSec > 0`.

  5. **CORS (`src/config/env.schema.ts`):**
     ```ts
     export function canonicalizeCorsOrigin(raw: string): string | null;
     ```
     - Usada por `envSchema` sobre `CORS_ORIGINS` (devuelve `string[]` canonicalizado y deduplicado preservando orden).

- **Códigos de error:**
  - `503 CATALOG_UNAVAILABLE`: cuando todas las búsquedas de Deezer del lote fallan (incluyendo `INVALID_RESPONSE` por `data` no vacío con todos los ítems incompatibles).
  - `422 INSUFFICIENT_TRACKS`: cuando `validatedTracks` queda vacío en `assemble_response` (con `details.reason: 'all_tracks_unknown_duration'` si todas las pistas resueltas tenían `durationSec <= 0`).
  - Error de arranque (`Error('Invalid environment configuration: ...')`): cuando `CORS_ORIGINS` está vacío o contiene al menos un origen inválido o ambiguo.

## Pruebas

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/catalog/deezer.schema.spec.ts` (CA-1, CA-2, CA-3): `data: []` vacío, lote mixto con `discardedCount`, lote no vacío totalmente inválido (`INVALID_RESPONSE`), normalización/rechazo de ISRCs en ingesta, conservación de `duration: 0` sin disparar `INVALID_RESPONSE`.
  - `src/catalog/deezer.client.spec.ts` (CA-1): conteo de descartes en métricas y log estructurado sin volcar payload ante lotes mixtos; propagación de `INVALID_RESPONSE` cuando todos los ítems son inválidos.
  - `src/catalog/catalog.service.spec.ts` (CA-1, CA-3): `CATALOG_UNAVAILABLE` cuando todo el lote falla por payload inválido; descarte de candidatos `durationSec === 0` priorizando candidatos con duración válida y motivo `unknown_duration` cuando solo coinciden pistas de `0 s`.
  - `src/agent/playlist.graph.spec.ts` (CA-1): ante fallo total de formato en Deezer, propaga `CATALOG_UNAVAILABLE` y verifica `llmProvider.generateStructured` llamado exactamente 1 vez (sin `fill_gaps`).
  - `src/catalog/track-normalizer.spec.ts` y `src/catalog/track-matcher.spec.ts` (CA-2): marcadores repetidos (`N/A`, `UNKNOWN`, `000000000000`) en canciones distintas no se fusionan; ISRC válido con guiones/espacios/minúsculas se normaliza y deduplica; duplicados reales siguen fusionándose.
  - `src/evals/evaluators.spec.ts` (CA-2): `evaluateNoDuplicates` aprueba canciones distintas con marcadores inválidos repetidos y detecta duplicados reales por ISRC válido con separadores.
  - `src/agent/nodes/validate-and-fit.node.spec.ts` y `src/agent/nodes/duration-popularity-fit.spec.ts` (CA-3): cobertura explícita de pistas con `durationSec === 0` en selección por cantidad, por duración (incluyendo `poolSum < minDurationSec`), modo combinado y pool completo con ceros; registro de degradación `unknown_duration` y `gapReport.reason = 'all_tracks_unknown_duration'`.
  - `src/config/env.schema.spec.ts` (CA-4): barra final (`/`), puertos por defecto (`:80`, `:443`), `localhost` con puerto, deduplicación, rechazo de rutas, credenciales, query/fragmento (incluidos `?`/`#`/`@` vacíos), esquemas no HTTP(S) y lista mixta inválida.

- **E2E (`test/*.e2e-spec.ts`):**
  - `test/security.e2e-spec.ts` (CA-4): preflight `OPTIONS` desde origen permitido cuando `CORS_ORIGINS` fue configurado con barra final o puerto por defecto (p. ej. `https://feltlist.app:443/`), y rechazo de origen no permitido.
  - `test/app.e2e-spec.ts` (CA-2): verificación del esquema OpenAPI exportado (`openapi/openapi.json` actualizado con el patrón ISO 3901 de `isrc`).

- **Mocks / Fakes:**
  - `DEEZER_FETCH_TOKEN` / `ITUNES_FETCH_TOKEN` con respuestas `Response` sintéticas en memoria.
  - `LlmProvider` fake en pruebas de grafo y E2E.
  - Guard sobre `globalThis.fetch` para asegurar 0 llamadas de red reales.
