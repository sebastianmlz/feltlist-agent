# Design — 019-e2e-playlist-flows

## Decisiones de diseño

- **Mockeo exclusivo en las fronteras de I/O externas (sin sobrescribir `PlaylistGraphRunner` ni servicios internos):**
  - A diferencia de `test/app.e2e-spec.ts` (que reemplaza `PlaylistGraphRunner` para probar contratos HTTP aislados), `test/playlists.e2e-spec.ts` levanta `AppModule` real completo e inyecta solo los tokens opcionales de frontera mediante un módulo `@Global()` `OfflineBoundariesModule` (patrón ya establecido en `src/catalog/catalog.module.spec.ts`):
    - `GEMINI_CHAT_MODEL_FACTORY_TOKEN` (`@/agent`) → intercepta únicamente la invocación del modelo de chat; todo `GeminiLlmProvider` (`toGeminiJsonSchema`, `validateStructuredOutput`, `mapLlmError`) corre real.
    - `DEEZER_FETCH_TOKEN` (`@/catalog`) → intercepta únicamente el `fetch` de `DeezerClient`; construcción de URLs `/search?q=...&limit=3`, semáforo, `parseDeezerSearchResponse`, `selectBestTrackMatch` y `deduplicateTracks` corren reales.
    - `ITUNES_FETCH_TOKEN` e `ITUNES_NOW_TOKEN` (`@/catalog`) → interceptan el `fetch` y reloj de `ItunesClient`; `parseItunesSearchResponse`, upgrade de portadas, filtro `allowExplicit` y atribución corren reales.
- **Delegación dinámica en `GEMINI_CHAT_MODEL_FACTORY_TOKEN`:**
  - `GeminiLlmProvider` cachea el `ChatModelLike` por `temperature` en `private readonly models = new Map(...)`. Por eso, el factory mockeado devuelve un `ChatModelLike` cuyo `withStructuredOutput(schema, config).invoke(messages, options)` consulta siempre al handler mutable actual del harness (`currentLlmHandler`). Así podemos reutilizar una sola aplicación NestJS (`beforeAll`/`afterAll`) rápida y aislar cada escenario en `beforeEach` sin recrear el módulo en cada `it`.
- **Aislamiento de estado entre escenarios (`harness.reset()`):**
  - Resetea contadores/registros de llamadas (`llmInvocations`, `deezerRequests`, `itunesRequests`), restaura handlers por defecto y avanza el reloj virtual `ITUNES_NOW_TOKEN` (+120_000 ms, mayor a la ventana de 60 s de `ItunesClient`) para limpiar la ventana de rate limit sin recrear la app.
- **Guardia estricta de red cero:**
  - En `beforeEach` / `afterEach`, `vi.spyOn(globalThis, 'fetch')` lanza inmediatamente un error (`Unexpected real network call during offline E2E test`) y se verifica `expect(globalFetchSpy).not.toHaveBeenCalled()`.
- **Configuración de entorno determinista:**
  - Se sobrescribe `APP_ENV_TOKEN` con `parseEnv({ NODE_ENV: 'test', GEMINI_API_KEY: 'test-offline-gemini-key', LANGSMITH_TRACING: 'false', RATE_LIMIT_MAX: '100', CATALOG_CONCURRENCY: '5', HTTP_TIMEOUT_MS: '5000', REQUEST_TIMEOUT_MS: '15000' })` y se aplica `configureApp(app, app.get(AppConfigService))` igual que en `src/main.ts`.
  - Contexto de Engram relevante: `AppConfigService.onModuleInit()` desactiva además el auto-tracing de LangChain (`LANGSMITH_TRACING` / `LANGCHAIN_TRACING_V2`) para garantizar que `@langchain/core` no dispare peticiones HTTP en segundo plano.

## Contratos e interfaces

- **Módulos / archivos:**
  - `test/support/playlists-e2e.harness.ts` — Harness offline de NestJS + Supertest con inyección de fronteras y registro de invocaciones.
  - `test/support/playlists-e2e.fixtures.ts` — Builders deterministas de respuestas raw de Deezer, iTunes, salidas estructuradas de Gemini (`PlanAndProposeOutput`, `FillGapsOutput`) y catálogos en memoria para los 7 escenarios.
  - `test/playlists.e2e-spec.ts` — Suite Supertest E2E cubriendo CA-1 a CA-8.

- **Firmas exportadas en `test/support/playlists-e2e.harness.ts`:**

```ts
export interface LlmInvocationRecord {
  schemaName: string | undefined;
  messages: readonly LlmMessage[];
  temperature: number | undefined;
}

export type LlmMockHandler = (
  invocation: LlmInvocationRecord,
) => unknown | Promise<unknown>;

export interface RecordedHttpRequest {
  url: URL;
  query: string;
}

export interface PlaylistsE2eHarness {
  readonly app: INestApplication<App>;
  readonly llmInvocations: readonly LlmInvocationRecord[];
  readonly deezerRequests: readonly RecordedHttpRequest[];
  readonly itunesRequests: readonly RecordedHttpRequest[];
  setLlmHandler(handler: LlmMockHandler): void;
  setDeezerHandler(handler: FetchLike): void;
  setItunesHandler(handler: FetchLike): void;
  reset(): void;
  close(): Promise<void>;
}

export function createPlaylistsE2eHarness(): Promise<PlaylistsE2eHarness>;
```

- **Firmas exportadas en `test/support/playlists-e2e.fixtures.ts`:**

```ts
export interface RawDeezerTrackFixture {
  id: number;
  isrc: string | null;
  title: string;
  artist: { name: string };
  album: {
    title: string;
    cover_xl: string | null;
    cover_big: string | null;
    cover_medium: string | null;
  };
  duration: number;
  rank: number;
  explicit_lyrics: boolean;
  preview: string | null;
  link: string;
}

export interface RawItunesTrackFixture {
  wrapperType: 'track';
  kind: 'song';
  trackId: number;
  trackName: string;
  artistName: string;
  collectionName: string;
  trackTimeMillis: number;
  trackExplicitness: 'explicit' | 'notExplicit' | 'cleaned';
  previewUrl: string | null;
  artworkUrl100: string | null;
  trackViewUrl: string;
}

export interface MockTrackSeed {
  id: number;
  artist: string;
  title: string;
  album?: string;
  isrc?: string | null;
  durationSec?: number;
  rank?: number;
  explicit?: boolean;
  deezerPreview?: string | null;
  deezerCover?: string | null;
  itunesPreview?: string | null;
  itunesArtwork?: string | null;
  reason?: string;
}

export function createJsonResponse(
  body: unknown,
  status?: number,
  headers?: Record<string, string>,
): Response;

export function createRawDeezerTrack(
  seed: MockTrackSeed,
): RawDeezerTrackFixture;

export function createRawItunesTrack(
  seed: MockTrackSeed,
): RawItunesTrackFixture;

export function createCatalogHandlers(
  seeds: readonly MockTrackSeed[],
): {
  deezerFetch: FetchLike;
  itunesFetch: FetchLike;
};

export function createTrackSeeds(
  count: number,
  options?: {
    startId?: number;
    prefix?: string;
    durationSec?: number | ((index: number) => number);
    explicitIndices?: readonly number[];
    missingDeezerPreviewIndices?: readonly number[];
    missingItunesPreviewIndices?: readonly number[];
  },
): MockTrackSeed[];
```

- **Contratos de esquemas y códigos de error ejercitados (ya existentes en `src/`):**
  - `PLAN_AND_PROPOSE_SCHEMA_NAME = 'PlanAndProposeOutput'` (`src/agent/prompts/plan-and-propose.prompt.ts`):
    - El handler mock de Gemini distingue `invocation.schemaName === 'PlanAndProposeOutput'` vs `'FillGapsOutput'`.
  - `FILL_GAPS_SCHEMA_NAME = 'FillGapsOutput'` (`src/agent/prompts/fill-gaps.prompt.ts`):
    - Devuelve `{ proposedTracks: [{ artist, title, reason }, ...] }`.
  - Reglas de ajuste (`src/agent/nodes/duration-popularity-fit.ts` y `src/agent/schemas.ts`):
    - Default: `10..15` tracks (`DEFAULT_MIN_TRACKS = 10`, `DEFAULT_MAX_TRACKS = 15`).
    - Duración: `DURATION_TOLERANCE_RATIO = 0.05` (para `1800 s`, rango `[1710, 1890]`).
    - Reintento: `MAX_LLM_RETRIES = 1`.
  - Códigos de error (`src/common/errors.ts`, `src/agent/llm.errors.ts`, `src/common/http-exception.filter.ts`):
    - Gemini 429: error rechazado desde el runnable mock con `{ status: 429, headers: { 'retry-after': '30' } }` → `mapLlmError` produce `DomainException('LLM_QUOTA_EXCEEDED', 'LLM quota exceeded', 429, { retryAfterSec: 30 })` → sobre HTTP `429`:
      `{ error: { code: 'LLM_QUOTA_EXCEEDED', message: 'LLM quota exceeded', requestId, details: { retryAfterSec: 30 } } }`.
    - Input inválido: `ValidationPipe` global → sobre HTTP `400`:
      `{ error: { code: 'VALIDATION_ERROR', message: 'Validation failed', requestId, details: [...] } }`.

## Pruebas

- **Unitarios (`src/**/*.spec.ts`):** No se agregan nuevos unitarios; los existentes deben seguir pasando intactos con `pnpm test`.
- **E2E (`test/playlists.e2e-spec.ts`):** Ejecutados vía `pnpm test:e2e` (`vitest.e2e.config.ts`). Cubren:
  - `CA-1` + `CA-8`: Prompt por defecto (18 candidatos propuestos → 10–15 tracks verificados, `llmCalls === 1`, `retryCount === 0`, `coverCollageUrls.length <= 4`, `attribution.providers === ['deezer']`, `globalThis.fetch` sin llamadas).
  - `CA-2`: Prompt de 30 minutos (`targetDurationSec: 1800`) con pool de duraciones variadas → `totalDurationSec` en `[1710, 1890]`, `llmCalls === 1`.
  - `CA-3`: Prompt de 8 canciones (`targetTrackCount: 8`) con pool resuelto de 12 canciones → exactamente `8` tracks, `llmCalls === 1`.
  - `CA-4`: Prompt sin contenido explícito (`allowExplicit: false`) con mezcla de pistas explícitas y limpias en el pool → `tracks.every(t => !t.explicit)`, `constraintsApplied.allowExplicit === false`, suficientes pistas limpias seleccionadas.
  - `CA-5`: Pool con pista sin preview en Deezer resuelta por iTunes (`.m4a`, `previewSource: 'itunes'`) y pista sin preview en ambos (`previewUrl: null`, `previewSource: 'none'`) → `metrics.fallbackUsedCount >= 1`, `attribution.providers === ['deezer', 'itunes']` y `attribution.itunes.notice === 'provided courtesy of iTunes'`.
  - `CA-6`: Primera pasada con pool insuficiente (ej. objetivo 10 pistas pero solo 6 existen en Deezer en la primera pasada) → `fill_gaps` invocado exactamente 1 vez con `<already_selected>` y `<failed_or_rejected>`, segunda pasada completa el pool → respuesta `200` con `metrics.llmCalls === 2`, `metrics.retryCount === 1`, `trackCount >= 10` y cero duplicados.
  - `CA-7`:
    - Gemini 429 (`status: 429`, `retry-after: '30'`) → HTTP `429` con `{ error: { code: 'LLM_QUOTA_EXCEEDED', message: 'LLM quota exceeded', requestId, details: { retryAfterSec: 30 } } }` y header `x-request-id` preservado.
    - Input inválido (prompt vacío / demasiado corto / campo extra) → HTTP `400` con `{ error: { code: 'VALIDATION_ERROR', message: 'Validation failed', requestId, details } }`, cero llamadas al LLM y al catálogo.
- **Mocks / Fakes:**
  - Únicamente `GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `ITUNES_NOW_TOKEN` y `APP_ENV_TOKEN`.
  - `globalThis.fetch` espiado y bloqueado en cada test para garantizar cero llamadas reales de red.
