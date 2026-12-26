# Tasks — 019-e2e-playlist-flows

- Issue: #17
- Rama: feat/019-e2e-playlist-flows

## Tareas

- [x] **T1 — Harness E2E offline, fixtures base y escenario por defecto**
  - `cubre:` CA-1, CA-8
  - `archivos:` `test/support/playlists-e2e.harness.ts`, `test/support/playlists-e2e.fixtures.ts`, `test/playlists.e2e-spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Crea el harness E2E con `AppModule` real + `OfflineBoundariesModule` (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `ITUNES_NOW_TOKEN`), guardia estricta sobre `globalThis.fetch`, builders de fixtures deterministas y el primer bloque E2E en `test/playlists.e2e-spec.ts` verificando el flujo por defecto (10–15 canciones en 1 llamada LLM, cero red real).

- [x] **T2 — Escenarios E2E de restricciones (duración ±5%, cantidad exacta y sin explícito)**
  - `cubre:` CA-2, CA-3, CA-4, CA-8
  - `archivos:` `test/playlists.e2e-spec.ts`, `test/support/playlists-e2e.fixtures.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Añade los escenarios E2E de restricción de duración (30 min dentro de `±5%`), cantidad exacta (8 canciones) y filtro estricto sin contenido explícito (`allowExplicit: false` → 0 tracks explícitos) ejercitando el grafo completo y `validate_and_fit` real.

- [x] **T3 — Escenarios E2E de fallback iTunes, reintento `fill_gaps` y errores unificados**
  - `cubre:` CA-5, CA-6, CA-7, CA-8
  - `archivos:` `test/playlists.e2e-spec.ts`, `test/support/playlists-e2e.fixtures.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Añade los escenarios E2E de fallback a iTunes (`previewSource: "itunes"` + atribución y `previewUrl: null` / `previewSource: "none"` cuando ambos fallan), reintento acotado `fill_gaps` (`llmCalls === 2`, `retryCount === 1`, sin duplicados) y sobre de error unificado ante Gemini 429 (`429 LLM_QUOTA_EXCEEDED`) e input inválido (`400 VALIDATION_ERROR`).

- [x] **T4 — Cierre Gate 2: verificar propagación del prompt al LLM en CA-2/CA-3/CA-4**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `test/playlists.e2e-spec.ts`
  - `complejidad:` baja
  - `implementador:` ninguno
  - Qué cambia y por qué: Atiende el hallazgo #1 (media) de la auditoría de rama: verifica explícitamente en los escenarios CA-2, CA-3 y CA-4 que el `prompt` enviado en `POST /playlists/generate` llega intacto en los mensajes de `harness.llmInvocations[0]` y documenta brevemente en el `describe` que la extracción semántica de constraints (`targetDurationSec`, `targetTrackCount`, `allowExplicit`) pertenece a la frontera del LLM mockeada mientras el pipeline HTTP + grafo + `validate_and_fit` corren reales.
