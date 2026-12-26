# Design — 022-api-contract-and-openapi

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/011-validate-and-fit/`, `specs/013-fill-gaps-loop/`, `specs/014-assemble-response/`, `specs/016-playlist-endpoint/`, `specs/018-timeouts-and-degradation/`, `specs/020-deadline-budget-and-cancellation/` y `specs/021-filtering-and-clean-policy/` para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS (`@nestjs/swagger ^11.4.8`, `@nestjs/throttler ^6.8.0`, `class-validator ^0.15.1`, `class-transformer ^0.5.1`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC (`pnpm test` corre `src/**/*.spec.ts`, `pnpm test:e2e` corre `test/**/*.e2e-spec.ts`). Sin nuevas dependencias npm ni lecturas directas de `process.env` fuera de `src/config/`.
- **Regla de compatibilidad aditiva:** `feltlist-web` ya consume `POST /playlists/generate` (`GeneratePlaylistResponseDto` y `ErrorEnvelopeDto`). Todos los cambios a la respuesta `200 OK` (`fulfillment` y `metrics.retryOutcome`) son estrictamente **aditivos**; ningún campo existente cambia de nombre ni de tipo.
- **Regla de OpenAPI exportado:** `openapi/openapi.json` **nunca** se edita a mano; se regenera siempre con `pnpm openapi:export`. `test/app.e2e-spec.ts` (`CA-3`) valida `expect(exportedDocument).toEqual(liveDocument)`, por lo que **cada tarea** que modifique DTOs o decoradores Swagger debe ejecutar `pnpm openapi:export` para dejar `pnpm test:e2e` en verde en ese commit.
- **Estado actual relevante de los 5 issues:**
  - **#106:** `GeneratePlaylistRequestDto` usa `@Transform(trim)` + `@MinLength(3)` + `@MaxLength(1000)` de `class-validator` (que internamente llama a `validator.isLength`, contando pares subrogados como 1 punto de código Unicode), mientras `src/agent/nodes/plan-and-propose.node.ts` usa `prompt.length > MAX_USER_PROMPT_LENGTH` (unidades UTF-16). Con `'😀'.repeat(501)`, `maxLength` acepta (`501 <= 1000`) pero `prompt.length === 1002` falla en el nodo.
  - **#110:** `src/agent/nodes/fill-gaps.node.ts` retorna `{ retryCount: retryCount + 1, pendingProposals: [] }` al omitir el reintento por presupuesto insuficiente (`deadlineAtMs - currentMs < minRemainingBudgetMs || retryRemainingMs <= 0`), incrementando `retryCount` sin invocar Gemini. `routeAfterValidateAndFit` en `src/agent/playlist.graph.ts` depende únicamente de `state.retryCount < MAX_LLM_RETRIES` para detener el bucle.
  - **#102:** `src/agent/nodes/assemble-response.node.ts` ignora `state.gapReport` cuando `validatedTracks.length > 0`. En `src/agent/nodes/duration-popularity-fit.ts`, el modo combinado (`targetTrackCount` + `targetDurationSec`) devuelve `gapReport.satisfied = true` cuando `eligibleTracks.length >= targetTrackCount` (priorizando cantidad exacta y acercando duración sin disparar reintento), pero no expone si la duración resultante quedó dentro o fuera de la tolerancia `±5%` (`computeDurationBounds`).
  - **#116:** `src/playlists/playlists.controller.ts` documenta `429` solo como `'LLM quota exceeded'`, omite `500` (`INTERNAL_ERROR`), omite la cabecera `X-Request-Id` y no documenta `Retry-After` (que `@nestjs/throttler` v6 añade en respuestas `429 RATE_LIMITED` y que `CORS_EXPOSED_HEADERS` ya expone en `src/common/cors.ts`, mientras `LLM_QUOTA_EXCEEDED` no la incluye). Además, `ErrorDetailDto.details` en `src/common/error-envelope.dto.ts` usa `@ApiPropertyOptional()` sin tipo explícito, lo que hace que `@nestjs/swagger` exporte `"type": "object"` e invalide `details: string[]` en `400 VALIDATION_ERROR`.
  - **#117:** `test/app.e2e-spec.ts` solo verifica estructura superficial del documento OpenAPI y paridad con `openapi/openapi.json`, sin validar las respuestas HTTP reales de Supertest contra los esquemas exportados.
- **Tests existentes que deben mantenerse sincronizados al evolucionar los contratos:**
  - `src/agent/state.spec.ts`: tiene `expectTypeOf<PlaylistResponseMetrics>().toEqualTypeOf<...>()` y verifica los canales por defecto del estado (`PlaylistGraphState`, ahora 16 canales al añadir `retryOutcome`) y el objeto `AssembledPlaylist`.
  - `src/agent/nodes/fill-gaps.node.spec.ts`: el test existente `skips retry with zero LLM calls when retryRemainingMs <= 0 ...` (y cualquier otro test de presupuesto insuficiente) esperaba `{ retryCount: 1, pendingProposals: [] }`; con `#110` debe pasar a esperar `{ retryOutcome: 'skipped_budget', pendingProposals: [] }` (y los casos de intento exitoso/fallido deben incluir `retryOutcome: 'succeeded'` / `'failed'`).
  - `src/agent/nodes/assemble-response.node.spec.ts`: tiene `expectTypeOf` sobre helpers/tipos del nodo y valida la salida de `assembleResponse`.
  - `src/playlists/playlists.controller.spec.ts`: construye un `GeneratePlaylistResponseDto` literal y verifica metadata de `SWAGGER_API_RESPONSE` (ahora incluyendo `'500'` además de `'200'`, `'400'`, `'422'`, `'429'`, `'503'`, `'504'`).
  - `test/app.e2e-spec.ts`: construye un `AssembledPlaylist` literal (`createAssembledPlaylist`) y `PlaylistGraphStateType` literal (`createGraphState`), y comprueba los status documentados en `POST /playlists/generate`.

## Decisiones de diseño

### 1. Unidad única de longitud Unicode para prompts (`#106`)

- **Helper compartido en `src/agent/prompts/plan-and-propose.prompt.ts` (re-exportado por `src/agent/index.ts`):**
  - Se exporta `countUnicodeCodePoints(value: string): number` implementado como `Array.from(value).length`.
  - *Por qué:* En OpenAPI 3.0 / JSON Schema, `minLength` y `maxLength` se definen en **puntos de código Unicode** (no unidades UTF-16). `class-validator` (`@MinLength` / `@MaxLength`) delega en `validator.isLength`, que también cuenta pares subrogados como 1 punto de código. Usar `countUnicodeCodePoints(prompt)` en `plan-and-propose.node.ts` elimina por completo la discrepancia con emojis astrales como `😀`.
- **Validación en DTO y documentación OpenAPI (`src/playlists/dto/generate-playlist-request.dto.ts`):**
  - Mantiene `@Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))`, `@IsString()`, `@IsNotEmpty()`, `@MinLength(MIN_PROMPT_LENGTH)` y `@MaxLength(MAX_PROMPT_LENGTH)`.
  - Actualiza la descripción de `@ApiProperty` para indicar explícitamente `(3–1000 Unicode code points after trimming whitespace)`.
- **Validación en `plan_and_propose` (`src/agent/nodes/plan-and-propose.node.ts`):**
  - Reemplaza `prompt.length > MAX_USER_PROMPT_LENGTH` por `countUnicodeCodePoints(prompt) > MAX_USER_PROMPT_LENGTH`, manteniendo el mensaje `Prompt must not exceed ${MAX_USER_PROMPT_LENGTH} characters` y el error `DomainException('VALIDATION_ERROR', ..., HttpStatus.BAD_REQUEST)` antes de llamar a `llmProvider.generateStructured`.

### 2. Separación de control de bucle y resultado observable del reintento (`#110`)

- **Nuevo tipo `RetryOutcome` y canal `retryOutcome` en `src/agent/state.ts`:**
  - Se exportan:
    ```ts
    export const RETRY_OUTCOMES = [
      'not_needed',
      'succeeded',
      'failed',
      'skipped_budget',
    ] as const;
    export type RetryOutcome = (typeof RETRY_OUTCOMES)[number];
    ```
  - `PlaylistGraphState` añade el canal `retryOutcome: Annotation<RetryOutcome>` con `reducer: (_left, right) => right` y `default: () => 'not_needed'`.
  - `PlaylistResponseMetrics` añade `retryOutcome: RetryOutcome` (campo aditivo junto a `retryCount: number`).
  - **Semántica documentada:**
    - `retryCount`: número de intentos efectivos de reintento al LLM ejecutados por `fill_gaps` (`0` o `1`). Omitir un reintento por falta de presupuesto **no** incrementa `retryCount`.
    - `retryOutcome`: resultado observable del paso de reintento:
      - `'not_needed'`: el pase 1 satisfizo las restricciones y no se entró a `fill_gaps`.
      - `'skipped_budget'`: hubo brechas con pistas válidas, pero `fill_gaps` omitió la llamada a Gemini por presupuesto restante insuficiente (`retryCount === 0`, `llmCalls === 1`).
      - `'failed'`: `fill_gaps` invocó a Gemini (`retryCount === 1`, `llmCalls === 2`), pero la llamada falló de forma recuperable (`LLM_QUOTA_EXCEEDED`, `LLM_UNAVAILABLE`, `AgentSchemaError` o timeout de presupuesto de reintento) conservando la selección del pase 1.
      - `'succeeded'`: `fill_gaps` invocó a Gemini (`retryCount === 1`, `llmCalls === 2`) y obtuvo propuestas válidas (sin importar si el catálogo luego cubrió toda la brecha o quedó parcial).
- **Control de bucle en `src/agent/playlist.graph.ts` y `src/agent/nodes/fill-gaps.node.ts`:**
  - `routeAfterValidateAndFit` recibe `Pick<PlaylistGraphStateType, 'gapReport' | 'retryCount'> & { retryOutcome?: RetryOutcome }` y enruta a `FILL_GAPS_NODE_NAME` únicamente cuando:
    `state.gapReport !== null && !state.gapReport.satisfied && state.retryCount < MAX_LLM_RETRIES && (state.retryOutcome ?? 'not_needed') === 'not_needed'`.
  - Al inicio de `createFillGapsNode`, la guarda temprana incluye `state.retryOutcome !== 'not_needed'` además de `retryCount >= MAX_LLM_RETRIES || !gapReport || gapReport.satisfied`.
  - En `fill_gaps`:
    - Si omite por presupuesto insuficiente (`validatedTracks.length > 0` y `deadlineAtMs - currentMs < minRemainingBudgetMs || retryRemainingMs <= 0`): retorna `{ retryOutcome: 'skipped_budget', pendingProposals: [] }` (sin tocar `retryCount` ni `llmCallsDelta`).
    - Si intenta Gemini y vence el presupuesto local (`result.timedOut`) o cae en error recuperable con pistas válidas: retorna `{ retryCount: retryCount + 1, retryOutcome: 'failed', pendingProposals: [], metrics: { llmCallsDelta: 1 } }`.
    - Si intenta Gemini y resuelve con éxito: retorna `{ retryCount: retryCount + 1, retryOutcome: 'succeeded', pendingProposals: proposals, proposedTracks: [...proposals], metrics: { llmCallsDelta: 1 } }`.
  - En `assemble_response`: `metrics.retryCount = nonNegativeInteger(state.retryCount)` y `metrics.retryOutcome = state.retryOutcome`.
  - En `PlaylistMetricsDto`: se documenta `retryCount` con descripción clara y se añade `retryOutcome` con `@ApiProperty({ enum: RETRY_OUTCOMES, example: 'not_needed', description: '...' })`.

### 3. Exposición aditiva de cumplimiento parcial y objetivos incumplidos (`#102`)

- **Nuevo tipo `PlaylistFulfillment` en `src/agent/state.ts`:**
  ```ts
  export const PLAYLIST_FULFILLMENT_STATUSES = ['complete', 'partial'] as const;
  export type PlaylistFulfillmentStatus = (typeof PLAYLIST_FULFILLMENT_STATUSES)[number];

  export const FULFILLMENT_REASONS = [
    'insufficient_tracks',
    'insufficient_duration',
    'duration_exceeds_target',
    'duration_outside_tolerance',
  ] as const;
  export type FulfillmentReason = (typeof FULFILLMENT_REASONS)[number];

  export interface PlaylistFulfillment {
    status: PlaylistFulfillmentStatus;
    reason: FulfillmentReason | null;
    missingTracks: number;
    missingDurationSec: number;
    durationDeltaSec: number | null;
    durationWithinTolerance: boolean | null;
  }
  ```
  `AssembledPlaylist` añade `fulfillment: PlaylistFulfillment`.
- **Helper puro `resolvePlaylistFulfillment` en `src/agent/nodes/assemble-response.node.ts`:**
  - Firma: `export function resolvePlaylistFulfillment(gapReport: PlaylistGapReport | null, constraints: ParsedConstraints | null, totalDurationSec: number): PlaylistFulfillment`.
  - Reglas deterministas:
    1. Normaliza objetivos finitos positivos de `constraints`:
       - `hasTrackCount`: `typeof constraints?.targetTrackCount === 'number' && Number.isFinite(constraints.targetTrackCount) && constraints.targetTrackCount >= 1`
       - `targetDuration`: `typeof constraints?.targetDurationSec === 'number' && Number.isFinite(constraints.targetDurationSec) && constraints.targetDurationSec > 0 ? Math.round(constraints.targetDurationSec) : 0`
    2. Si `targetDuration > 0`, calcula `bounds = computeDurationBounds(targetDuration)` (reutilizando `src/agent/nodes/duration-popularity-fit.ts` con la tolerancia oficial `±5%`):
       - `durationDeltaSec = totalDurationSec - bounds.targetDurationSec` (negativo si quedó corta, positivo si excedió, `0` si exacta)
       - `durationWithinTolerance = totalDurationSec >= bounds.minDurationSec && totalDurationSec <= bounds.maxDurationSec`
       - Si `targetDuration === 0`: `durationDeltaSec = null`, `durationWithinTolerance = null`.
    3. Caso A — `gapReport !== null && !gapReport.satisfied` (brecha reportada por `validate_and_fit`):
       - `missingTracks = nonNegativeInteger(gapReport.missingTracks)`
       - `missingDurationSec = nonNegativeInteger(gapReport.missingDurationSec)` (o, en modo combinado con `targetDuration > 0` y `!durationWithinTolerance`, `Math.max(0, bounds.targetDurationSec - totalDurationSec)` si `gapReport.missingDurationSec === 0`)
       - `reason`: mapea `gapReport.reason` si pertenece a `FULFILLMENT_REASONS`; si no, fallback determinista: `missingTracks > 0 ? 'insufficient_tracks' : missingDurationSec > 0 ? 'insufficient_duration' : 'duration_exceeds_target'`.
       - Retorna `{ status: 'partial', reason, missingTracks, missingDurationSec, durationDeltaSec, durationWithinTolerance }`.
    4. Caso B — `gapReport === null || gapReport.satisfied`, modo combinado (`hasTrackCount && targetDuration > 0`) y `durationWithinTolerance === false`:
       - La cantidad exacta **sí** se cumplió (`missingTracks: 0`), pero la duración quedó fuera de `±5%`.
       - Retorna:
         ```ts
         {
           status: 'partial',
           reason: 'duration_outside_tolerance',
           missingTracks: 0,
           missingDurationSec: Math.max(0, bounds.targetDurationSec - totalDurationSec),
           durationDeltaSec,
           durationWithinTolerance: false,
         }
         ```
       - *Por qué:* Cumple literalmente spec `011` (`validate_and_fit` no reintenta en vano cuando ya alcanzó `targetTrackCount`) y al mismo tiempo da a `feltlist-web` visibilidad exacta de que la cantidad se cumplió pero la duración quedó fuera de tolerancia (`#102`).
    5. Caso C — En cualquier otro caso (objetivos satisfechos):
       - Retorna `{ status: 'complete', reason: null, missingTracks: 0, missingDurationSec: 0, durationDeltaSec, durationWithinTolerance }`.
- **DTO OpenAPI (`PlaylistFulfillmentDto` en `src/playlists/dto/generate-playlist-response.dto.ts`):**
  - Declara `status` (`enum: PLAYLIST_FULFILLMENT_STATUSES`), `reason` (`type: String, nullable: true, enum: FULFILLMENT_REASONS`), `missingTracks` (`type: Number`), `missingDurationSec` (`type: Number`), `durationDeltaSec` (`type: Number, nullable: true`) y `durationWithinTolerance` (`type: Boolean, nullable: true`).
  - Se añade `fulfillment: PlaylistFulfillmentDto` a `GeneratePlaylistResponseDto`.
  - Cuando `validatedTracks.length === 0`, `assembleResponse` mantiene intacto el `DomainException('INSUFFICIENT_TRACKS', ..., HttpStatus.UNPROCESSABLE_ENTITY, details)`.

### 4. Documentación OpenAPI de 429, 500, `Retry-After`, `X-Request-Id` y `ErrorDetailDto.details` (`#116`)

- **Esquema polimórfico de `ErrorDetailDto.details` (`src/common/error-envelope.dto.ts`):**
  - Reemplaza `@ApiPropertyOptional({ description: '...' })` por:
    ```ts
    @ApiPropertyOptional({
      description: 'Optional structured error details (e.g., validation error list or domain diagnostic metadata)',
      oneOf: [
        { type: 'object', additionalProperties: true },
        { type: 'array', items: { type: 'string' } },
      ],
    })
    details?: unknown;
    ```
  - Garantiza que tanto `400 VALIDATION_ERROR` (`details: string[]`) como `422 INSUFFICIENT_TRACKS` (`details: InsufficientTracksDetails`) validen contra el esquema OpenAPI exportado.
- **Decoradores Swagger en `PlaylistsController.generate` (`src/playlists/playlists.controller.ts`):**
  - Se añade `@ApiHeader({ name: 'X-Request-Id', required: false, description: 'Optional client-supplied correlation ID (1–128 chars matching [\\w.:-]+). Echoed in responses; a UUID is generated when omitted or invalid.', schema: { type: 'string', example: 'trace-abc-123' } })`.
  - Todos los decoradores de respuesta (`200`, `400`, `422`, `429`, `500`, `503`, `504`) declaran `headers: { 'X-Request-Id': { description: 'Correlation ID echoed from the request or generated as a UUID', schema: { type: 'string', example: '8b2c4e2a-5f2b-4d7c-9c2a-1e8b3c4d5e6f' } } }` y conservan `type: GeneratePlaylistResponseDto` / `type: ErrorEnvelopeDto` para compatibilidad con el esquema `$ref` y los tests de metadata.
  - **`200 OK`:** incluye `examples` con `completePlaylist` (`fulfillment.status: 'complete'`, `retryOutcome: 'not_needed'`) y `partialPlaylist` (`fulfillment.status: 'partial'`, `reason: 'insufficient_tracks'`, `retryOutcome: 'succeeded'`, incluyendo una pista con `previewUrl: null`, `previewSource: 'none'`).
  - **`429 Too Many Requests`:**
    - `description`: `'Rate limit exceeded (RATE_LIMITED per-IP throttling with Retry-After header) or upstream LLM quota exceeded (LLM_QUOTA_EXCEEDED without Retry-After)'`.
    - `headers`: incluye `X-Request-Id` y `Retry-After` (`required: false`, `description: 'Seconds until the client may retry. Present on per-IP RATE_LIMITED responses; omitted on upstream LLM_QUOTA_EXCEEDED responses.'`, `schema: { type: 'string', example: '60' }`).
    - `examples`: `rateLimited` (`error.code: 'RATE_LIMITED'`) y `llmQuotaExceeded` (`error.code: 'LLM_QUOTA_EXCEEDED'`).
  - **`500 Internal Server Error`:** añade `@ApiInternalServerErrorResponse` con `type: ErrorEnvelopeDto`, `description: 'Unexpected internal server error (INTERNAL_ERROR)'`, `headers: { 'X-Request-Id': ... }` y `examples: { internalError: { ... error.code: 'INTERNAL_ERROR' } }`.
  - **`400`, `422`, `503`, `504`:** incluyen `headers: { 'X-Request-Id': ... }` y `examples` representativos (`400` con `details: string[]`, `422` con `InsufficientTracksDetails`, `503` con `LLM_UNAVAILABLE`, `504` con `REQUEST_TIMEOUT`).
  - Se regenera `openapi/openapi.json` con `pnpm openapi:export`.

### 5. Validador offline de OpenAPI 3.0 y suite E2E de contrato (`#117`)

- **Validador sin dependencias en `test/support/openapi-validator.ts`:**
  - Carga `openapi/openapi.json` (`loadExportedOpenApiDocument()`).
  - Resuelve referencias locales `$ref` (`#/components/schemas/...`) con detección de ciclos.
  - Valida recursivamente cualquier valor frente a un `SchemaObject | ReferenceObject`, devolviendo `OpenApiValidationError[]` (`{ path: string; message: string }`):
    - Soporta `$ref`, `nullable`, `type` (`object`, `array`, `string`, `number`, `integer`, `boolean`), `enum`, `required`, `properties`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength` / `maxLength` (en puntos de código Unicode), `minimum`, `maximum`, `format: 'uri'` y combinadores `oneOf`, `anyOf`, `allOf`.
    - Cuando falta un campo requerido `foo` dentro de `$.tracks[0]`, reporta `{ path: '$.tracks[0].foo', message: 'missing required property "foo"' }`.
    - Cuando un valor es `null` y el esquema no declara `nullable: true`, reporta error en la ruta exacta.
  - Exporta `assertMatchesOpenApiResponse(document, { path, method, status, body })` que resuelve el esquema `document.paths[path]?.[method]?.responses[String(status)]?.content?.['application/json']?.schema` y lanza `Error` con todas las rutas fallidas si el cuerpo no conforma.
- **Suite E2E de contrato (`test/openapi-contract.e2e-spec.ts`):**
  - Levanta `AppModule` 100% offline con dobles locales (`LLM_PROVIDER_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `APP_ENV_TOKEN`) y valida cada respuesta real de Supertest con `assertMatchesOpenApiResponse`:
    - `200 OK` completo con pistas con preview (Deezer / iTunes) y pista sin preview (`previewUrl: null`, `coverUrl: null`, `isrc: null`, `previewSource: 'none'`).
    - `200 OK` parcial tras reintento (`fulfillment.status: 'partial'`, `metrics.retryOutcome: 'succeeded'`) y con reintento omitido por presupuesto (`metrics.retryCount: 0`, `metrics.retryOutcome: 'skipped_budget'`), además de modo combinado con cantidad cumplida y duración fuera de tolerancia (`fulfillment.reason: 'duration_outside_tolerance'`).
    - `200 OK` y `400 VALIDATION_ERROR` para prompts Unicode de `999`, `1000` y `1001` puntos de código con texto mixto y emojis astrales (`😀`), verificando que `1001` nunca invoca al LLM.
    - `422 INSUFFICIENT_TRACKS` cuando no queda ninguna pista válida tras reintento.
    - `429 RATE_LIMITED` (instancia con `RATE_LIMIT_MAX: '1'`, segunda petición consecutiva: valida sobre, `code: 'RATE_LIMITED'`, cabecera `retry-after` presente y `x-request-id`).
    - `429 LLM_QUOTA_EXCEEDED` (LLM rechaza con `DomainException('LLM_QUOTA_EXCEEDED', ..., 429)`: valida sobre, `code: 'LLM_QUOTA_EXCEEDED'`, `retry-after` ausente y `x-request-id`).
    - `500 INTERNAL_ERROR` (error inesperado no `HttpException` en el runner/servicio: valida sobre, `code: 'INTERNAL_ERROR'` y `x-request-id`).
    - `503 LLM_UNAVAILABLE` y `504 REQUEST_TIMEOUT`.
  - Valida además que todos los `examples` exportados en `openapi/openapi.json` para `POST /playlists/generate` conformen con su propio esquema y contrasta los códigos/cabeceras E2E de `429` y `500` con los ejemplos exportados.
  - Incluye pruebas negativas del validador: eliminar un campo requerido (`$.tracks[0].title`, `$.fulfillment.status`, `$.error.requestId`) o pasar `null` a un campo no anulable (`$.title`) produce error indicando explícitamente la ruta JSONPath.

## Contratos e interfaces

### Módulos y archivos

- **#106 (Longitud Unicode del prompt):**
  - `src/agent/prompts/plan-and-propose.prompt.ts`
  - `src/agent/nodes/plan-and-propose.node.ts`
  - `src/playlists/dto/generate-playlist-request.dto.ts`
- **#110 (Control de bucle y métricas de reintento):**
  - `src/agent/state.ts`
  - `src/agent/nodes/fill-gaps.node.ts`
  - `src/agent/playlist.graph.ts`
  - `src/agent/nodes/assemble-response.node.ts`
  - `src/playlists/dto/generate-playlist-response.dto.ts`
- **#102 (Cumplimiento parcial y modo combinado):**
  - `src/agent/state.ts`
  - `src/agent/nodes/assemble-response.node.ts`
  - `src/playlists/dto/generate-playlist-response.dto.ts`
- **#116 (Documentación OpenAPI de 429/500/`Retry-After`/`X-Request-Id`):**
  - `src/common/error-envelope.dto.ts`
  - `src/playlists/playlists.controller.ts`
  - `openapi/openapi.json` (generado vía `pnpm openapi:export`)
- **#117 (Validador OpenAPI offline y suite E2E de contrato):**
  - `test/support/openapi-validator.ts` (nuevo)
  - `test/openapi-contract.e2e-spec.ts` (nuevo)
  - `test/app.e2e-spec.ts`

### Firmas exportadas y DTOs

```ts
// src/agent/prompts/plan-and-propose.prompt.ts (re-exportado por src/agent/index.ts)
export function countUnicodeCodePoints(value: string): number;
```

```ts
// src/agent/state.ts (re-exportado por src/agent/index.ts)
export const RETRY_OUTCOMES = [
  'not_needed',
  'succeeded',
  'failed',
  'skipped_budget',
] as const;
export type RetryOutcome = (typeof RETRY_OUTCOMES)[number];

export const PLAYLIST_FULFILLMENT_STATUSES = ['complete', 'partial'] as const;
export type PlaylistFulfillmentStatus = (typeof PLAYLIST_FULFILLMENT_STATUSES)[number];

export const FULFILLMENT_REASONS = [
  'insufficient_tracks',
  'insufficient_duration',
  'duration_exceeds_target',
  'duration_outside_tolerance',
] as const;
export type FulfillmentReason = (typeof FULFILLMENT_REASONS)[number];

export interface PlaylistFulfillment {
  status: PlaylistFulfillmentStatus;
  reason: FulfillmentReason | null;
  missingTracks: number;
  missingDurationSec: number;
  durationDeltaSec: number | null;
  durationWithinTolerance: boolean | null;
}

export interface PlaylistResponseMetrics {
  llmCalls: number;
  retryCount: number;
  retryOutcome: RetryOutcome;
  resolvedCount: number;
  fallbackUsedCount: number;
  latencyMs: number;
}

export interface AssembledPlaylist {
  title: string;
  moodSummary: string;
  coverCollageUrls: string[];
  totalDurationSec: number;
  trackCount: number;
  fulfillment: PlaylistFulfillment;
  constraintsApplied: ParsedConstraints;
  attribution: CatalogAttribution;
  metrics: PlaylistResponseMetrics;
  tracks: ResolvedCatalogTrack[];
}
```

```ts
// src/agent/nodes/assemble-response.node.ts
export function resolvePlaylistFulfillment(
  gapReport: PlaylistGapReport | null,
  constraints: ParsedConstraints | null,
  totalDurationSec: number,
): PlaylistFulfillment;
```

```ts
// src/agent/playlist.graph.ts
export function routeAfterValidateAndFit(
  state: Pick<PlaylistGraphStateType, 'gapReport' | 'retryCount'> & {
    retryOutcome?: RetryOutcome;
  },
): PostValidationRoute;
```

```ts
// src/playlists/dto/generate-playlist-response.dto.ts
export class PlaylistFulfillmentDto implements PlaylistFulfillment {
  @ApiProperty({ enum: PLAYLIST_FULFILLMENT_STATUSES, example: 'complete' })
  status!: PlaylistFulfillmentStatus;

  @ApiProperty({ type: String, nullable: true, enum: FULFILLMENT_REASONS, example: null })
  reason!: FulfillmentReason | null;

  @ApiProperty({ type: Number, example: 0 })
  missingTracks!: number;

  @ApiProperty({ type: Number, example: 0 })
  missingDurationSec!: number;

  @ApiProperty({ type: Number, nullable: true, example: null })
  durationDeltaSec!: number | null;

  @ApiProperty({ type: Boolean, nullable: true, example: null })
  durationWithinTolerance!: boolean | null;
}
```

```ts
// test/support/openapi-validator.ts
export interface OpenApiValidationError {
  path: string;
  message: string;
}

export interface OpenApiResponseValidationInput {
  path: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  status: number;
  body: unknown;
}

export function loadExportedOpenApiDocument(): OpenAPIObject;

export function validateAgainstOpenApiSchema(
  document: OpenAPIObject,
  schema: SchemaObject | ReferenceObject,
  value: unknown,
  path?: string,
): OpenApiValidationError[];

export function assertMatchesOpenApiResponse(
  document: OpenAPIObject,
  input: OpenApiResponseValidationInput,
): void;
```

### Códigos de error

No se añaden ni renombran códigos en `ERROR_CODES` (`src/common/errors.ts`). Todos los códigos documentados en `POST /playlists/generate` quedan reflejados en `openapi/openapi.json`:

| HTTP | Código(s) | Cabecera `Retry-After` | Cabecera `X-Request-Id` |
| :-: | --- | --- | --- |
| `400` | `VALIDATION_ERROR` | No | Sí |
| `422` | `INSUFFICIENT_TRACKS` | No | Sí |
| `429` | `RATE_LIMITED` (límite por IP) / `LLM_QUOTA_EXCEEDED` (cuota del modelo) | Sí en `RATE_LIMITED`; ausente en `LLM_QUOTA_EXCEEDED` | Sí |
| `500` | `INTERNAL_ERROR` | No | Sí |
| `503` | `LLM_UNAVAILABLE` / `CATALOG_UNAVAILABLE` | No | Sí |
| `504` | `REQUEST_TIMEOUT` | No | Sí |

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes) y restauran spies/timers en `afterEach`.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/agent/nodes/plan-and-propose.node.spec.ts` (**CA-3**): verifica `countUnicodeCodePoints` y prueba `999`, `1000` y `1001` puntos de código con texto mixto (ASCII + acentos + `😀` donde `.length > 1000`) tras `trim`; `999` y `1000` invocan al LLM, `1001` lanza `400 VALIDATION_ERROR` con `0` llamadas al LLM.
  - `src/agent/state.spec.ts` (**CA-1, CA-4**): actualiza `expectTypeOf<PlaylistResponseMetrics>()`, el estado por defecto de 16 canales (incluyendo `retryOutcome: 'not_needed'`) y el fixture de `AssembledPlaylist` (incluyendo `fulfillment` y `metrics.retryOutcome`).
  - `src/agent/nodes/fill-gaps.node.spec.ts` (**CA-4**): verifica `retryOutcome: 'skipped_budget'` sin incrementar `retryCount` cuando el presupuesto restante es insuficiente (`< 2000 ms` o `retryRemainingMs <= 0`), `retryOutcome: 'failed'` con `retryCount: 1` y `llmCallsDelta: 1` en cuota agotada (`LLM_QUOTA_EXCEEDED`), fallo recuperable y timeout de reintento, y `retryOutcome: 'succeeded'` con `retryCount: 1` y `llmCallsDelta: 1` en segunda vuelta exitosa; también verifica que la guarda temprana no re-ejecuta si `retryOutcome !== 'not_needed'`.
  - `src/agent/nodes/assemble-response.node.spec.ts` (**CA-1, CA-2, CA-4**): verifica `resolvePlaylistFulfillment` y `assembleResponse` para:
    - éxito completo (`complete`) en modo cantidad, modo duración, modo por defecto y modo combinado dentro de tolerancia;
    - resultado parcial (`partial`) en `insufficient_tracks`, `insufficient_duration` y `duration_exceeds_target`;
    - modo combinado con cantidad cumplida (`missingTracks: 0`) pero duración fuera de `±5%` (tanto por debajo como por encima → `status: 'partial'`, `reason: 'duration_outside_tolerance'`, `durationWithinTolerance: false`, `durationDeltaSec` con signo correcto);
    - propagación de `metrics.retryOutcome` y `metrics.retryCount`;
    - error `422 INSUFFICIENT_TRACKS` intacto cuando `validatedTracks` está vacío.
  - `src/agent/playlist.graph.spec.ts` (**CA-1, CA-2, CA-4**):
    - `routeAfterValidateAndFit` enruta a `ASSEMBLE_RESPONSE_NODE_NAME` cuando `retryCount === 0` y `retryOutcome === 'skipped_budget'`.
    - Flujos completos de grafo para: (a) presupuesto insuficiente en `fill_gaps` → `llmCalls: 1`, `retryCount: 0`, `retryOutcome: 'skipped_budget'`, `fulfillment.status: 'partial'`; (b) cuota agotada en `fill_gaps` → `llmCalls: 2`, `retryCount: 1`, `retryOutcome: 'failed'`, `fulfillment.status: 'partial'`; (c) segunda vuelta exitosa completa (`fulfillment.status: 'complete'`) y segunda vuelta exitosa todavía parcial (`fulfillment.status: 'partial'`, `retryOutcome: 'succeeded'`); (d) modo combinado con cantidad cumplida y duración fuera de `±5%` (`llmCalls: 1`, `retryCount: 0`, `fulfillment.reason: 'duration_outside_tolerance'`).
  - `src/playlists/playlists.controller.spec.ts` (**CA-5**): actualiza el fixture de respuesta con `fulfillment` y `metrics.retryOutcome`, y verifica metadata Swagger de `200`, `400`, `422`, `429`, `500`, `503` y `504`.
- **E2E (`test/*.e2e-spec.ts`):**
  - `test/app.e2e-spec.ts` (**CA-1, CA-4, CA-5**): actualiza `createAssembledPlaylist` / `createGraphState` y verifica paridad exacta de `openapi/openapi.json` incluyendo `500`, `429` (ejemplos y `Retry-After`), `X-Request-Id` y `PlaylistFulfillmentDto`.
  - `test/openapi-contract.e2e-spec.ts` (**CA-1..CA-6**):
    - Valida respuestas reales de Supertest contra `openapi/openapi.json` usando `test/support/openapi-validator.ts` para `200` (con y sin preview, completo, parcial tras reintento, parcial por presupuesto omitido y modo combinado fuera de tolerancia), `400` (incluyendo prompts Unicode de `999`, `1000` y `1001` puntos de código con `😀` verificando `0` llamadas al LLM en `1001`), `422`, `429 RATE_LIMITED` (con `retry-after`), `429 LLM_QUOTA_EXCEEDED` (sin `retry-after`), `500 INTERNAL_ERROR`, `503 LLM_UNAVAILABLE` y `504 REQUEST_TIMEOUT`, contrastando `429` y `500` contra los ejemplos exportados.
    - Verifica la validez de todos los ejemplos declarados en `openapi/openapi.json` para `POST /playlists/generate`.
    - Pruebas negativas del validador: muestra sin campo requerido (`$.tracks[0].title`, `$.fulfillment.status`, `$.error.requestId`) o `null` en campo no anulable (`$.title`) falla reportando la ruta exacta.
