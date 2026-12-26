# Requirements — 016-generate-playlist-endpoint

## Objetivo

Exponer el grafo compilado de LangGraph (`PlaylistGraphRunner`) a través de `POST /playlists/generate` en `src/playlists/`, con validación estricta de entrada vía DTOs, contrato HTTP tipado v1.0.0 y especificación OpenAPI (`openapi/openapi.json`) actualizada y lista para generación de tipos en `feltlist-web`.

## Alcance

- **Incluye:**
  - Instalación de `class-validator` y `class-transformer` y registro global de `ValidationPipe` en `AppModule` (`APP_PIPE`) con `whitelist: true`, `forbidNonWhitelisted: true` y `transform: true`.
  - Request DTO `GeneratePlaylistRequestDto` con el campo `prompt` obligatorio, recortado (`trim`), de tipo `string` y longitud entre `3` y `1000` caracteres (`MAX_USER_PROMPT_LENGTH`).
  - Response DTOs tipados con decoradores `@nestjs/swagger` que documentan el contrato completo v1.0.0 (`GeneratePlaylistResponseDto`, `PlaylistTrackDto`, `PlaylistConstraintsAppliedDto`, `PlaylistAttributionDto`, `DeezerAttributionDto`, `ItunesAttributionDto`, `PlaylistMetricsDto`) más el sobre de error compartido (`ErrorEnvelopeDto` / `ErrorDetailDto`).
  - `PlaylistsService`, `PlaylistsController` (`POST /playlists/generate` devolviendo HTTP `200`) y `PlaylistsModule` registrado en `AppModule`.
  - Tag `playlists` en `src/swagger.ts` y regeneración de `openapi/openapi.json` mediante `pnpm openapi:export`.
  - Tests unitarios de DTOs, servicio, controlador y contrato HTTP/OpenAPI 100% offline.
- **No incluye (para después):**
  - Overrides explícitos en el request (`allowExplicit`, `targetDurationSec`, `targetTrackCount` fuera del prompt): el MVP v1.0.0 infiere restricciones desde `prompt`.
  - Rate limiting por IP (`@nestjs/throttler`) y configuración CORS: cubiertos en Issue #16 (`017-rate-limiting-and-cors`).
  - Presupuesto de timeout end-to-end y degradación parcial de upstreams: cubiertos en Issue #71 (`018-timeouts-and-degradation`).
  - Suite E2E completa de los 7 escenarios del grafo (`test/playlists.e2e-spec.ts`): cubierta en Issue #17 (`019-e2e-playlist-flows`).
  - Bump de versión del paquete/OpenAPI a `1.0.0`: cubierto en el release (#19).

## Criterios de aceptación

- **CA-1:** Dado un cuerpo JSON válido `{ "prompt": "..." }` en `POST /playlists/generate`, cuando el grafo resuelve y ensambla la playlist, entonces el endpoint responde HTTP `200` con el contrato JSON v1.0.0 completo (`title`, `moodSummary`, `coverCollageUrls`, `totalDurationSec`, `trackCount`, `constraintsApplied`, `attribution`, `metrics`, `tracks[]`), pasando el `prompt` ya recortado (`trim`) a `PlaylistGraphRunner.run`.
- **CA-2:** Dado un cuerpo inválido en `POST /playlists/generate` (ausente, `prompt` vacío o solo espacios, menor a `3` caracteres tras `trim`, mayor a `1000` caracteres, tipo distinto de `string` o propiedades adicionales no permitidas), cuando se recibe la petición, entonces responde HTTP `400` con el sobre unificado `{ error: { code: "VALIDATION_ERROR", message: "Validation failed", requestId, details: [...] } }` y no invoca a `PlaylistGraphRunner`.
- **CA-3:** Cuando se ejecuta `pnpm openapi:export`, entonces `openapi/openapi.json` documenta `POST /playlists/generate` bajo el tag `playlists` con el request schema (`GeneratePlaylistRequestDto`), el response schema `200` (`GeneratePlaylistResponseDto` con todos los campos anidados y nulabilidad correcta en `isrc`, `coverUrl` y `previewUrl`) y los schemas de error (`400`, `422`, `429`, `503`, `504` usando `ErrorEnvelopeDto`), listo para codegen en `feltlist-web`.
- **CA-4:** Los tests unitarios y de controlador/HTTP cubren el happy path, la propagación de errores de dominio (`INSUFFICIENT_TRACKS`, `LLM_QUOTA_EXCEEDED`, `LLM_UNAVAILABLE`), el fallback defensivo cuando `finalPlaylist` es `null`, todas las reglas de validación del DTO y la integridad del documento OpenAPI generado, 100% offline sin llamadas reales a Gemini, Deezer ni iTunes.

## Casos límite y errores

- **Prompt con espacios en bordes:** `"  indie rock para correr  "` se recorta antes de validar longitud y antes de enviarlo al grafo; `"   "` se recorta a `""` y falla con HTTP `400` (`VALIDATION_ERROR`).
- **Prompt en límites de longitud:** longitud `3` y longitud `1000` (tras `trim`) son válidas; longitud `2` y longitud `1001` fallan con HTTP `400` (`VALIDATION_ERROR`).
- **Tipo inválido en `prompt`:** valores como `123`, `null`, `true`, `[]` o `{}` no deben lanzar error `500` en el `@Transform`, sino fallar con HTTP `400` (`VALIDATION_ERROR`).
- **Campos extra en el body:** propiedades desconocidas (ej. `{ "prompt": "lofi beats", "extra": true }`) se rechazan con HTTP `400` (`VALIDATION_ERROR`) gracias a `forbidNonWhitelisted: true`.
- **Errores de dominio del grafo:** `DomainException` lanzadas por `PlaylistGraphRunner` (`422 INSUFFICIENT_TRACKS`, `429 LLM_QUOTA_EXCEEDED`, `503 LLM_UNAVAILABLE`, `504 LLM_UNAVAILABLE`, `503 CATALOG_UNAVAILABLE`) se propagan sin alterarse para que `HttpExceptionFilter` devuelva el sobre unificado y el `x-request-id`.
- **Estado inconsistente (`finalPlaylist === null`):** si `PlaylistGraphRunner.run` resuelve sin lanzar error pero con `finalPlaylist: null`, `PlaylistsService` lanza `DomainException('INTERNAL_ERROR', 'Playlist generation did not produce a playlist', HttpStatus.INTERNAL_SERVER_ERROR)`.
- **Campos anulables en OpenAPI 3.0:** `isrc`, `coverUrl` y `previewUrl` en `PlaylistTrackDto` deben declarar explícitamente `type: String, nullable: true` en `@ApiProperty` para que `@nestjs/swagger` no emita `type: object` al reflejar uniones `string | null`.
