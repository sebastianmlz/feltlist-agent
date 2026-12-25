# Tasks — 016-generate-playlist-endpoint

- Issue: #15
- Rama: feat/016-generate-playlist-endpoint

## Tareas

- [x] **T1 — Add validation dependencies and playlist/error DTOs**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `package.json`, `pnpm-lock.yaml`, `src/common/error-envelope.dto.ts`, `src/common/index.ts`, `src/playlists/dto/generate-playlist-request.dto.ts`, `src/playlists/dto/generate-playlist-response.dto.ts`, `src/playlists/dto/playlists.dto.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: instala `class-validator` y `class-transformer` vía `pnpm add`, define `ErrorDetailDto`/`ErrorEnvelopeDto` en `src/common/`, crea `GeneratePlaylistRequestDto` (trim, `minLength: 3`, `maxLength: 1000`) y los response DTOs v1.0.0 con `@ApiProperty`/`@ApiPropertyOptional` (incluyendo `type: String, nullable: true` en campos anulables) y agrega pruebas unitarias de validación y compatibilidad de tipos.

- [x] **T2 — Implement PlaylistsService, PlaylistsController and PlaylistsModule**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/playlists/playlists.service.ts`, `src/playlists/playlists.controller.ts`, `src/playlists/playlists.module.ts`, `src/playlists/index.ts`, `src/playlists/playlists.service.spec.ts`, `src/playlists/playlists.controller.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: implementa `PlaylistsService` delegando en `PlaylistGraphRunner` (con guard defensivo `INTERNAL_ERROR` si `finalPlaylist` es `null`), `PlaylistsController` exponiendo `POST /playlists/generate` con `@HttpCode(HttpStatus.OK)` y anotaciones Swagger de respuestas `200/400/422/429/503/504`, `PlaylistsModule` y barrel `index.ts`, con tests unitarios 100% offline.

- [x] **T3 — Wire global ValidationPipe, PlaylistsModule and regenerate OpenAPI contract**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/app.module.ts`, `src/swagger.ts`, `openapi/openapi.json`, `test/app.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: registra `PlaylistsModule` y el `ValidationPipe` global (`APP_PIPE` con `whitelist`, `forbidNonWhitelisted` y `transform`) en `AppModule`, agrega el tag `playlists` en `src/swagger.ts`, regenera `openapi/openapi.json` vía `pnpm openapi:export` y extiende `test/app.e2e-spec.ts` con pruebas HTTP offline de happy path, errores `400 VALIDATION_ERROR`, propagación de `DomainException` y validación del contrato OpenAPI exportado.

- [x] **T4 — Map remaining 4xx statuses to VALIDATION_ERROR and cover malformed JSON / non-object bodies**
  - `cubre:` CA-2, CA-4
  - `archivos:` `src/common/http-exception.filter.ts`, `src/common/http-exception.filter.spec.ts`, `test/app.e2e-spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: cierre de Gate 2 (hallazgos 1 y 2 de auditoría). En `HttpExceptionFilter` (`mapHttpStatusToCode`), mapea los estados `4xx` restantes (por ejemplo `413 PayloadTooLargeException`, `415`, etc., manteniendo `404 → NOT_FOUND` y `429 → RATE_LIMITED`) a `VALIDATION_ERROR` en lugar de `INTERNAL_ERROR`, con test unitario en `http-exception.filter.spec.ts`. En `test/app.e2e-spec.ts`, agrega casos E2E para body no-objeto (`[]`) y JSON malformado en `POST /playlists/generate` verificando `400`, `error.code === 'VALIDATION_ERROR'`, `error.requestId` y que `PlaylistGraphRunner` no sea invocado.
