# Tasks — 001-deezer-client

- Issue: #21
- Rama: feat/001-deezer-client

## Tareas

- [x] **T1 — Tipos de dominio, `DeezerClientError` y parser Zod de respuestas Deezer**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/deezer.types.ts`, `src/catalog/deezer.schema.ts`, `src/catalog/deezer.schema.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Define los contratos públicos (`DeezerTrack`, `DeezerSearchQuery`, `DeezerSearchOptions`, constantes, tokens DI `DEEZER_FETCH_TOKEN`/`DEEZER_BASE_URL_TOKEN` y `DeezerClientError`), implementa los esquemas Zod v4 y `parseDeezerSearchResponse` para normalizar metadatos/ISRC/portadas/previews, clasificar payloads `{ error }` de Deezer y descartar ítems malformados sin abortar resultados válidos.

- [x] **T2 — Cliente HTTP `DeezerClient` con query plana, `AbortController` y barrel de `catalog`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/deezer.client.ts`, `src/catalog/deezer.client.spec.ts`, `src/catalog/index.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `@Injectable() DeezerClient` consumiendo `AppConfigService.httpTimeoutMs` y `FetchLike` inyectable, ejecuta consultas planas `GET /search?q=<artist> <title>&limit=<limit>` con un único intento protegido por `AbortController`, traduce fallos de red/timeout/HTTP/JSON a `DeezerClientError`, cubre todos los casos con tests unitarios offline (incluyendo DI de NestJS) y expone las exportaciones en `src/catalog/index.ts`.

- [x] **T3 — Cierre de hallazgos de auditoría y observaciones de evaluación**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/deezer.schema.ts`, `src/catalog/deezer.schema.spec.ts`, `src/catalog/deezer.client.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Alinea el `id` en string de `deezer.schema.ts` para exigir un entero positivo (rechazando `"0"` igual que `id` numérico) y añade tests unitarios para: (1) `id: "0"` descartado en `deezer.schema.spec.ts`, (2) timeout/abort disparado durante `response.json()` clasificado como `TIMEOUT` en `deezer.client.spec.ts`, y (3) fallback por defecto a `globalThis.fetch` al omitir `DEEZER_FETCH_TOKEN` en `deezer.client.spec.ts`.
