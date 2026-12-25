# Design — 016-generate-playlist-endpoint

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, Fase 1–2 (`specs/001`–`015`) y Engram, para que Tester e Implementador trabajen sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS (`declaration: true`), TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, `emitDecoratorMetadata: true`, `experimentalDecorators: true`, alias `@/* → src/*`, ESLint (`@typescript-eslint/consistent-type-imports: error`, `@typescript-eslint/no-explicit-any: error`), Prettier (`pnpm format:check`), Vitest v4 + SWC.
- **Inyección de dependencias con SWC/Vitest:** usar `@Inject(Token)` explícito en constructores (patrón ya usado en `HttpExceptionFilter` y `PlaylistGraphRunner`) para evitar problemas de metadata al ejecutar tests con Vitest + SWC.
- **Sobre de error unificado (`src/common/`):** `HttpExceptionFilter` (registrado vía `APP_FILTER` en `AppModule`) ya traduce `DomainException` y `BadRequestException` (incluyendo arrays de mensajes generados por `ValidationPipe`) a:
  ```json
  { "error": { "code": "VALIDATION_ERROR", "message": "Validation failed", "requestId": "...", "details": ["..."] } }
  ```
- **Grafo existente (`src/agent/`):**
  - `AgentModule` exporta `PlaylistGraphRunner`.
  - `PlaylistGraphRunner.run(prompt: string, options?: PlaylistGraphRunOptions): Promise<PlaylistGraphStateType>` devuelve `state.finalPlaylist: AssembledPlaylist | null`.
  - `MAX_USER_PROMPT_LENGTH = 1000` en `src/agent/prompts/plan-and-propose.prompt.ts` (re-exportado por `@/agent`).
  - `POPULARITY_BALANCES`, `ParsedConstraints` en `src/agent/schemas.ts`.
  - `AssembledPlaylist`, `PlaylistResponseMetrics` en `src/agent/state.ts`.
- **Catálogo existente (`src/catalog/`):**
  - `PREVIEW_SOURCES = ['deezer', 'itunes', 'none']`, `CATALOG_PROVIDERS = ['deezer', 'itunes']`, `CatalogAttribution`, `CatalogDeezerAttribution`, `CatalogItunesAttribution`, `ResolvedCatalogTrack` en `src/catalog/catalog.types.ts` (re-exportados por `@/catalog`).
- **OpenAPI (`src/swagger.ts` y `src/openapi-export.ts`):**
  - `buildOpenApiDocument(app)` construye el documento OpenAPI 3.0 con `DocumentBuilder` y `SwaggerModule.createDocument`.
  - `pnpm openapi:export` ejecuta `nest build && node dist/openapi-export.js` y escribe `openapi/openapi.json`. Nunca editar `openapi/openapi.json` a mano.
- **Convenciones de tests:** unitarios junto al código (`src/**/*.spec.ts`), E2E en `test/**/*.e2e-spec.ts`; nunca hacer llamadas reales a Gemini, Deezer o iTunes; evitar non-null assertions (`!`) en tests y lógica (excepto propiedades de DTO con asignación definitiva `!:`); usar `import type`.

## Decisiones de diseño

Decisiones adoptadas (opciones recomendadas `1A`, `2A`, `3A`, sujetas a confirmación en Gate 1):

- **1A — `class-validator` + `class-transformer` con `ValidationPipe` global vía `APP_PIPE`:**
  - Se instalan `class-validator` y `class-transformer` con `pnpm add class-validator class-transformer` (alineado con `AGENTS.md`, `docs/architecture.md` y el manejo de `Array.isArray(record.message)` ya implementado en `HttpExceptionFilter`).
  - Se registra `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })` como `APP_PIPE` en `AppModule` (en lugar de solo `app.useGlobalPipes(...)` en `main.ts`) para que cualquier prueba HTTP/E2E que monte `AppModule` ejecute exactamente el mismo pipeline de validación sin duplicar configuración.
- **2A — Request DTO minimalista en v1.0.0 (`{ prompt }`):**
  - `GeneratePlaylistRequestDto` acepta únicamente `prompt` (`string`, `@Transform` trim seguro solo sobre strings, `@IsString()`, `@IsNotEmpty()`, `@MinLength(3)`, `@MaxLength(1000)` enlazado a `MAX_USER_PROMPT_LENGTH`).
  - No se agregan overrides explícitos ni se altera la firma de `PlaylistGraphRunner.run(prompt)` en v1.0.0; cualquier propiedad extra se rechaza con HTTP `400` (`VALIDATION_ERROR`).
- **3A — Documentación OpenAPI completa de éxito y errores:**
  - Se añade `ErrorEnvelopeDto` y `ErrorDetailDto` en `src/common/error-envelope.dto.ts` para documentar las respuestas `400`, `422`, `429`, `503` y `504` en `POST /playlists/generate`, además del `200` (`GeneratePlaylistResponseDto`).
  - Se agrega el tag `playlists` en `src/swagger.ts`, manteniendo `info.version` en `'0.1.0'` (el bump a `1.0.0` corresponde a #19).
- **Código HTTP `200 OK` en `POST /playlists/generate`:**
  - El endpoint no crea un recurso persistido en v1.0.0 (es una operación de generación stateless); por eso usa `@HttpCode(HttpStatus.OK)` en lugar del `201 Created` por defecto de NestJS.

## Contratos e interfaces

### Módulos y archivos

- **Comunes (`src/common/`):**
  - `src/common/error-envelope.dto.ts` — `ErrorDetailDto`, `ErrorEnvelopeDto` (espejo de `ErrorEnvelope` con `@ApiProperty` / `@ApiPropertyOptional`).
  - `src/common/index.ts` — Re-exporta `ErrorDetailDto` y `ErrorEnvelopeDto`.
- **Playlists (`src/playlists/`):**
  - `src/playlists/dto/generate-playlist-request.dto.ts` — `MIN_PROMPT_LENGTH`, `MAX_PROMPT_LENGTH`, `GeneratePlaylistRequestDto`.
  - `src/playlists/dto/generate-playlist-response.dto.ts` — `PlaylistTrackDto`, `PlaylistConstraintsAppliedDto`, `DeezerAttributionDto`, `ItunesAttributionDto`, `PlaylistAttributionDto`, `PlaylistMetricsDto`, `GeneratePlaylistResponseDto`.
  - `src/playlists/playlists.service.ts` — `PlaylistsService`.
  - `src/playlists/playlists.controller.ts` — `PlaylistsController`.
  - `src/playlists/playlists.module.ts` — `PlaylistsModule`.
  - `src/playlists/index.ts` — Barrel de exportaciones públicas del módulo.
- **Aplicación y OpenAPI:**
  - `src/app.module.ts` — Registra `PlaylistsModule` y `APP_PIPE` (`ValidationPipe`).
  - `src/swagger.ts` — Agrega `.addTag('playlists', 'Agentic playlist generation')`.
  - `openapi/openapi.json` — Regenerado exclusivamente con `pnpm openapi:export`.
- **Dependencias:**
  - `package.json` y `pnpm-lock.yaml` — `class-validator` y `class-transformer` vía `pnpm add`.

### 1. Request DTO (`src/playlists/dto/generate-playlist-request.dto.ts`)

```ts
import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { MAX_USER_PROMPT_LENGTH } from '@/agent';

export const MIN_PROMPT_LENGTH = 3;
export const MAX_PROMPT_LENGTH = MAX_USER_PROMPT_LENGTH; // 1000

export class GeneratePlaylistRequestDto {
  @ApiProperty({
    description: 'Free-text mood, activity, or context prompt used to generate the playlist',
    example: '30 minutes of upbeat indie rock for a morning run, no explicit lyrics',
    minLength: MIN_PROMPT_LENGTH,
    maxLength: MAX_PROMPT_LENGTH,
  })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(MIN_PROMPT_LENGTH)
  @MaxLength(MAX_PROMPT_LENGTH)
  prompt!: string;
}
```

### 2. Response DTOs (`src/playlists/dto/generate-playlist-response.dto.ts`)

Las clases DTO deben ser estructuralmente compatibles con `AssembledPlaylist` (`src/agent/state.ts`), `ParsedConstraints` (`src/agent/schemas.ts`), `CatalogAttribution` y `ResolvedCatalogTrack` (`src/catalog/catalog.types.ts`), usando `implements` para garantía en tiempo de compilación:

- `PlaylistTrackDto implements ResolvedCatalogTrack`:
  - `isrc!: string | null` (`@ApiProperty({ type: String, nullable: true, ... })`)
  - `deezerTrackId!: string` (`@ApiProperty(...)`)
  - `title!: string` (`@ApiProperty(...)`)
  - `artist!: string` (`@ApiProperty(...)`)
  - `album!: string` (`@ApiProperty(...)`)
  - `durationSec!: number` (`@ApiProperty({ type: Number, ... })`)
  - `explicit!: boolean` (`@ApiProperty(...)`)
  - `popularityRank!: number` (`@ApiProperty({ type: Number, ... })`)
  - `coverUrl!: string | null` (`@ApiProperty({ type: String, nullable: true, ... })`)
  - `previewUrl!: string | null` (`@ApiProperty({ type: String, nullable: true, ... })`)
  - `previewSource!: PreviewSource` (`@ApiProperty({ enum: PREVIEW_SOURCES, ... })`)
  - `externalUrl!: string` (`@ApiProperty(...)`)
  - `reason?: string` (`@ApiPropertyOptional(...)`)
- `PlaylistConstraintsAppliedDto implements ParsedConstraints`:
  - `targetDurationSec?: number` (`@ApiPropertyOptional({ type: Number, ... })`)
  - `targetTrackCount?: number` (`@ApiPropertyOptional({ type: Number, ... })`)
  - `allowExplicit!: boolean` (`@ApiProperty(...)`)
  - `popularityBalance!: PopularityBalance` (`@ApiProperty({ enum: POPULARITY_BALANCES, ... })`)
  - `moodTags!: string[]` (`@ApiProperty({ type: [String], ... })`)
  - `seedArtists?: string[]` (`@ApiPropertyOptional({ type: [String], ... })`)
  - `excludedArtists?: string[]` (`@ApiPropertyOptional({ type: [String], ... })`)
- `DeezerAttributionDto implements CatalogDeezerAttribution`:
  - `name!: 'Deezer'` (`@ApiProperty({ enum: ['Deezer'], example: 'Deezer' })`)
  - `url!: 'https://www.deezer.com'` (`@ApiProperty({ example: 'https://www.deezer.com' })`)
- `ItunesAttributionDto implements CatalogItunesAttribution`:
  - `name!: 'iTunes'` (`@ApiProperty({ enum: ['iTunes'], example: 'iTunes' })`)
  - `notice!: 'provided courtesy of iTunes'` (`@ApiProperty({ example: 'provided courtesy of iTunes' })`)
  - `url!: 'https://www.apple.com/itunes/'` (`@ApiProperty({ example: 'https://www.apple.com/itunes/' })`)
- `PlaylistAttributionDto implements CatalogAttribution`:
  - `providers!: readonly CatalogProvider[]` (`@ApiProperty({ enum: CATALOG_PROVIDERS, isArray: true, example: ['deezer'] })`)
  - `deezer!: DeezerAttributionDto` (`@ApiProperty({ type: () => DeezerAttributionDto })`)
  - `itunes?: ItunesAttributionDto` (`@ApiPropertyOptional({ type: () => ItunesAttributionDto })`)
- `PlaylistMetricsDto implements PlaylistResponseMetrics`:
  - `llmCalls!: number` (`@ApiProperty({ type: Number, example: 1 })`)
  - `retryCount!: number` (`@ApiProperty({ type: Number, example: 0 })`)
  - `resolvedCount!: number` (`@ApiProperty({ type: Number, example: 16 })`)
  - `fallbackUsedCount!: number` (`@ApiProperty({ type: Number, example: 1 })`)
  - `latencyMs!: number` (`@ApiProperty({ type: Number, example: 2340 })`)
- `GeneratePlaylistResponseDto implements AssembledPlaylist`:
  - `title!: string`
  - `moodSummary!: string`
  - `coverCollageUrls!: string[]` (`@ApiProperty({ type: [String], maxItems: 4, ... })`)
  - `totalDurationSec!: number`
  - `trackCount!: number`
  - `constraintsApplied!: PlaylistConstraintsAppliedDto` (`@ApiProperty({ type: () => PlaylistConstraintsAppliedDto })`)
  - `attribution!: PlaylistAttributionDto` (`@ApiProperty({ type: () => PlaylistAttributionDto })`)
  - `metrics!: PlaylistMetricsDto` (`@ApiProperty({ type: () => PlaylistMetricsDto })`)
  - `tracks!: PlaylistTrackDto[]` (`@ApiProperty({ type: () => [PlaylistTrackDto] })`)

### 3. Error Envelope DTO (`src/common/error-envelope.dto.ts`)

```ts
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ERROR_CODES, type ErrorCode, type ErrorEnvelope } from './errors';

export class ErrorDetailDto {
  @ApiProperty({ enum: ERROR_CODES, example: 'VALIDATION_ERROR' })
  code!: ErrorCode;

  @ApiProperty({ example: 'Validation failed' })
  message!: string;

  @ApiProperty({ example: '8b2c4e2a-5f2b-4d7c-9c2a-1e8b3c4d5e6f' })
  requestId!: string;

  @ApiPropertyOptional({
    description: 'Optional structured error details (e.g., validation errors or retry metadata)',
  })
  details?: unknown;
}

export class ErrorEnvelopeDto implements ErrorEnvelope {
  @ApiProperty({ type: () => ErrorDetailDto })
  error!: ErrorDetailDto;
}
```

### 4. Servicio, Controlador y Módulo (`src/playlists/`)

```ts
// src/playlists/playlists.service.ts
@Injectable()
export class PlaylistsService {
  constructor(
    @Inject(PlaylistGraphRunner) private readonly graphRunner: PlaylistGraphRunner,
  ) {}

  async generate(dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto>;
}

// src/playlists/playlists.controller.ts
@ApiTags('playlists')
@Controller('playlists')
export class PlaylistsController {
  constructor(
    @Inject(PlaylistsService) private readonly playlistsService: PlaylistsService,
  ) {}

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Generate a verified playlist from a mood or context prompt' })
  @ApiOkResponse({ type: GeneratePlaylistResponseDto, ... })
  @ApiBadRequestResponse({ type: ErrorEnvelopeDto, ... })
  @ApiUnprocessableEntityResponse({ type: ErrorEnvelopeDto, ... })
  @ApiTooManyRequestsResponse({ type: ErrorEnvelopeDto, ... })
  @ApiServiceUnavailableResponse({ type: ErrorEnvelopeDto, ... })
  @ApiGatewayTimeoutResponse({ type: ErrorEnvelopeDto, ... })
  generate(@Body() dto: GeneratePlaylistRequestDto): Promise<GeneratePlaylistResponseDto>;
}
```

### 5. Códigos de error

No se agregan nuevos códigos a `ERROR_CODES` (`src/common/errors.ts`). Se reutilizan los códigos existentes:

| HTTP Status | `error.code` | Cuándo ocurre |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Payload inválido según `GeneratePlaylistRequestDto` / `ValidationPipe` |
| `422` | `INSUFFICIENT_TRACKS` | `assemble_response` no tiene ninguna pista válida |
| `429` | `LLM_QUOTA_EXCEEDED` | Gemini devuelve 429 / `RESOURCE_EXHAUSTED` |
| `503` | `LLM_UNAVAILABLE` / `CATALOG_UNAVAILABLE` | Proveedor LLM o catálogo no disponible / salida estructurada inválida |
| `504` | `LLM_UNAVAILABLE` | Timeout del proveedor LLM |
| `500` | `INTERNAL_ERROR` | `finalPlaylist` es `null` inesperadamente o error no controlado |

## Pruebas

Todas las pruebas son 100% offline y nunca invocan Gemini, Deezer ni iTunes.

- **Unitarios (`src/**/*.spec.ts`):**
  - `src/playlists/dto/playlists.dto.spec.ts` (CA-2, CA-3, CA-4): valida `GeneratePlaylistRequestDto` usando `plainToInstance` + `validate` (`whitelist: true`, `forbidNonWhitelisted: true`):
    - prompt válido con espacios en los extremos → se recorta (`trim`) y pasa;
    - bordes exactos de longitud (`3` y `1000` pasan; `2` y `1001` fallan);
    - prompt ausente, vacío `""`, solo espacios `"   "`, no-string (`123`, `null`, `{}`) → fallan;
    - propiedades extra no declaradas → fallan con `forbidNonWhitelisted`;
    - verificación de compatibilidad de tipos (`expectTypeOf`) entre `GeneratePlaylistResponseDto` y `AssembledPlaylist`, y entre `ErrorEnvelopeDto` y `ErrorEnvelope`.
  - `src/playlists/playlists.service.spec.ts` (CA-1, CA-4):
    - happy path: delega `dto.prompt` a `PlaylistGraphRunner.run` y devuelve `state.finalPlaylist` intacto;
    - propagación: re-lanza `DomainException` (`INSUFFICIENT_TRACKS`, `LLM_QUOTA_EXCEEDED`, `LLM_UNAVAILABLE`) sin modificarla;
    - guard defensivo: cuando `state.finalPlaylist === null`, lanza `DomainException('INTERNAL_ERROR', ..., 500)`.
  - `src/playlists/playlists.controller.spec.ts` (CA-1, CA-2, CA-4):
    - delega `generate(dto)` a `PlaylistsService.generate(dto)` y retorna la playlist;
    - verifica los metadatos HTTP (`@HttpCode(200)`) y la propagación de errores del servicio.
- **E2E / Contrato HTTP + OpenAPI (`test/app.e2e-spec.ts` — CA-1, CA-2, CA-3, CA-4):**
  - Monta `AppModule` sobreescribiendo `PlaylistGraphRunner` con un mock determinista (cero red):
    - `POST /playlists/generate` con `{ prompt: '  chill lofi for studying  ' }` → HTTP `200`, `x-request-id` presente, payload completo v1.0.0 y el mock recibió `'chill lofi for studying'` ya recortado.
    - `POST /playlists/generate` con `{}` / `{ prompt: '   ' }` / `{ prompt: 'ab' }` / `{ prompt: 'a'.repeat(1001) }` / `{ prompt: 123 }` / `{ prompt: 'chill lofi', extra: true }` → HTTP `400`, `error.code === 'VALIDATION_ERROR'`, `error.details` con mensajes, y el mock de `PlaylistGraphRunner` NO fue llamado.
    - `POST /playlists/generate` cuando el mock lanza `DomainException('INSUFFICIENT_TRACKS', ..., 422)` → HTTP `422` con sobre unificado.
    - Verificación de contrato OpenAPI: `buildOpenApiDocument(app)` coincide con `openapi/openapi.json` en disco (o documenta `/playlists/generate` con request/response schemas y propiedades `nullable: true` en `isrc`, `coverUrl` y `previewUrl`).
- **Mocks / Fakes:**
  - `PlaylistGraphRunner` mockeado con `{ run: vi.fn() }` en `playlists.service.spec.ts` y en `test/app.e2e-spec.ts` vía `.overrideProvider(PlaylistGraphRunner).useValue(...)`.
  - `PlaylistsService` mockeado con `{ generate: vi.fn() }` en `playlists.controller.spec.ts`.
