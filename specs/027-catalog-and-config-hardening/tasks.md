# Tasks — 027-catalog-and-config-hardening

- Issues: `#111`, `#112`, `#113`, `#114`
- Rama: `feat/027-catalog-and-config-hardening`

## Tareas

- [ ] **T1 — Distinguish invalid Deezer payloads from empty search results (`#111`)**
  - `cubre:` CA-1
  - `archivos:` `src/common/structured-log.ts`, `src/catalog/deezer.schema.ts`, `src/catalog/deezer.client.ts`, `src/catalog/index.ts`, `src/catalog/deezer.schema.spec.ts`, `src/catalog/deezer.client.spec.ts`, `src/catalog/catalog.service.spec.ts`, `src/agent/playlist.graph.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: separar `data: []` de `data` no vacío con todos los elementos inválidos (`DeezerClientError('INVALID_RESPONSE')`) mediante `parseDeezerSearchResponseWithStats`; conservar pistas válidas en lotes mixtos contabilizando `discardedCount` en `PipelineMetricsRecorder` (`invalid_output`) y log estructurado (`count`) sin volcar payloads; comprobar `CATALOG_UNAVAILABLE` y 1 sola llamada a Gemini cuando todo el proveedor falla por formato.

- [ ] **T2 — Validate ISO 3901 ISRC before deduplication and align DTO & evaluator (`#112`)**
  - `cubre:` CA-2
  - `archivos:` `src/catalog/track-normalizer.ts`, `src/catalog/deezer.schema.ts`, `src/agent/nodes/assemble-response.node.ts`, `src/playlists/dto/generate-playlist-response.dto.ts`, `openapi/openapi.json`, `src/catalog/track-normalizer.spec.ts`, `src/catalog/track-matcher.spec.ts`, `src/catalog/deezer.schema.spec.ts`, `src/evals/evaluators.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: validar formato ISO 3901 (`^[A-Z]{2}[A-Z0-9]{3}\d{7}$`) en `normalizeIsrc`, devolver `null` para placeholders/inválidos conservando la pista en `parseDeezerSearchResponse` y `assembleResponse`, alinear `@ApiProperty` en `PlaylistTrackDto` (regenerando `openapi/openapi.json` con `pnpm openapi:export`) y probar marcadores repetidos, separadores y duplicados reales en matcher y evaluador.

- [ ] **T3 — Reject zero-duration catalog tracks across catalog selection and validate_and_fit (`#113`)**
  - `cubre:` CA-3
  - `archivos:` `src/common/pipeline-metrics.ts`, `src/catalog/catalog.types.ts`, `src/catalog/catalog.service.ts`, `src/agent/nodes/resolve-catalog.node.ts`, `src/agent/nodes/validate-and-fit.node.ts`, `src/agent/nodes/duration-popularity-fit.ts`, `src/catalog/catalog.service.spec.ts`, `src/agent/nodes/validate-and-fit.node.spec.ts`, `src/agent/nodes/duration-popularity-fit.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: tratar `durationSec <= 0` como duración desconocida (manteniendo `duration: 0` fuera de `INVALID_RESPONSE` en `deezer.schema.ts`), priorizar candidatos con duración válida en `CatalogService` (registrando `unknown_duration` si solo hay de `0 s`), rechazar pistas `durationSec <= 0` en `filterEligibleTracks` y defensivamente en los selectores por cantidad, duración, modo combinado y pool completo con ceros, registrando degradación y `all_tracks_unknown_duration`.

- [ ] **T4 — Validate and canonicalize CORS_ORIGINS with preflight E2E and docs (`#114`)**
  - `cubre:` CA-4
  - `archivos:` `src/config/env.schema.ts`, `src/config/env.schema.spec.ts`, `test/security.e2e-spec.ts`, `.env.example`, `README.md`
  - `complejidad:` baja
  - Qué cambia y por qué: agregar `canonicalizeCorsOrigin` y validación estricta en `envSchema` para normalizar orígenes `http:`/`https:` (barra final en raíz, puertos por defecto `:80`/`:443`, `localhost:puerto`, deduplicación) y rechazar rutas, credenciales, query, fragmentos o listas mixtas inválidas; probar preflight `OPTIONS` en `test/security.e2e-spec.ts` y documentar ejemplos válidos en `.env.example` y `README.md`.
