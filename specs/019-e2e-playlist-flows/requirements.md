# Requirements — 019-e2e-playlist-flows

## Objetivo

Añadir la suite E2E completa de `POST /playlists/generate` en `test/playlists.e2e-spec.ts` ejecutando el pipeline HTTP real de NestJS (`AppModule`, middleware, guards, pipes y `HttpExceptionFilter`) junto con el grafo LangGraph JS compilado real (`PlaylistGraphRunner`, `GeminiLlmProvider`, `CatalogService`, `DeezerClient` e `ItunesClient`), mockeando únicamente las fronteras externas (Gemini, Deezer e iTunes) de forma determinista y 100% offline.

## Alcance

- **Incluye:**
  - Harness E2E offline reutilizable en `test/support/` con mocks deterministas en las fronteras externas (`GEMINI_CHAT_MODEL_FACTORY_TOKEN`, `DEEZER_FETCH_TOKEN`, `ITUNES_FETCH_TOKEN`, `ITUNES_NOW_TOKEN`) y guardia de red cero sobre `globalThis.fetch`.
  - Cobertura E2E en `test/playlists.e2e-spec.ts` de los 7 escenarios del issue `#17`:
    1. Prompt por defecto (sin cantidad ni duración) → 10–15 canciones verificadas en 1 llamada LLM.
    2. Prompt con restricción de duración (ej. 30 min = 1800 s) → ajuste dentro de `±5%`.
    3. Prompt con cantidad exacta (ej. 8 canciones) → exactamente 8 canciones.
    4. Prompt sin contenido explícito ("nada explícito") → cero pistas explícitas en la respuesta.
    5. Pista sin preview en Deezer → fallback a iTunes (`previewSource: "itunes"`, atribución con iTunes) y conservación con `previewUrl: null` (`previewSource: "none"`) cuando ambos fallan.
    6. Pool inicial insuficiente → disparo de `fill_gaps` exactamente una vez (`metrics.llmCalls === 2`, `metrics.retryCount === 1`).
    7. Gemini 429 (`LLM_QUOTA_EXCEEDED`) e input inválido (`VALIDATION_ERROR`) → sobre de error unificado con `requestId`.
  - Verificación determinista y 100% offline mediante `pnpm test:e2e`.
- **No incluye (para después):**
  - Llamadas reales a Gemini, Deezer o iTunes (eso corresponde a evaluación/manual, nunca a `test:e2e`).
  - Cambios funcionales en `src/` (solo se tocaría `src/` si un escenario E2E descubriera un bug real no cubierto, lo cual requeriría justificación explícita).
  - Tests de CORS, rate limiting HTTP o timeout global de `PlaylistsService` (ya cubiertos en suites existentes).

## Criterios de aceptación

- **CA-1 (Prompt por defecto):** Dado un prompt sin cantidad ni duración específica y un catálogo determinista con suficientes canciones válidas en Deezer, cuando se envía `POST /playlists/generate`, entonces responde HTTP `200` con `trackCount` entre `10` y `15` (inclusive), `tracks.length === trackCount`, `totalDurationSec` igual a la suma de duraciones de `tracks`, `coverCollageUrls` con hasta 4 URLs únicas, `attribution.providers` igual a `["deezer"]` (sin `itunes`), `metrics.llmCalls === 1`, `metrics.retryCount === 0` y `metrics.fallbackUsedCount === 0`.
- **CA-2 (Restricción de duración ±5%):** Dado un prompt con objetivo de duración (ej. 30 minutos → `targetDurationSec: 1800`), cuando se envía `POST /playlists/generate`, entonces responde HTTP `200` con `constraintsApplied.targetDurationSec === 1800`, `totalDurationSec` dentro del rango `[1710, 1890]` (`±5%`), `metrics.llmCalls === 1` y `metrics.retryCount === 0`.
- **CA-3 (Cantidad exacta):** Dado un prompt que solicita una cantidad específica (ej. 8 canciones → `targetTrackCount: 8`) y un pool resuelto mayor que 8, cuando se envía `POST /playlists/generate`, entonces responde HTTP `200` con `trackCount === 8`, `tracks.length === 8`, `constraintsApplied.targetTrackCount === 8` y `metrics.llmCalls === 1`.
- **CA-4 (Filtro estricto de explícito):** Dado un prompt que prohíbe contenido explícito (`allowExplicit: false`) donde el catálogo incluye canciones explícitas (`explicit_lyrics: true`) mezcladas con canciones limpias, cuando se envía `POST /playlists/generate`, entonces responde HTTP `200` con `constraintsApplied.allowExplicit === false` y absolutamente cero canciones con `explicit === true` en `tracks`.
- **CA-5 (Fallback de iTunes y degradación `none`):** Dado un pool resuelto donde (a) al menos una canción tiene `preview: ""` o `null` en Deezer pero iTunes devuelve un preview `.m4a` válido, y (b) al menos otra canción no tiene preview ni en Deezer ni en iTunes, cuando se envía `POST /playlists/generate`, entonces la primera canción conserva `previewSource: "itunes"` con `previewUrl` de iTunes, la segunda se conserva con `previewUrl: null` y `previewSource: "none"`, `metrics.fallbackUsedCount >= 1`, y `attribution` incluye `providers: ["deezer", "itunes"]` junto con `attribution.itunes.notice === "provided courtesy of iTunes"`.
- **CA-6 (Reintento único con `fill_gaps`):** Dado un escenario donde la primera pasada (`plan_and_propose` → `resolve_catalog` → `validate_and_fit`) deja una brecha por canciones insuficientes (ej. candidatos no encontrados/filtrados por debajo del objetivo), cuando el grafo ejecuta `fill_gaps` y resuelve los candidatos complementarios, entonces responde HTTP `200` con `metrics.llmCalls === 2`, `metrics.retryCount === 1`, sin canciones duplicadas (por `deezerTrackId`/`isrc`), satisfaciendo la restricción solicitada y verificando que el prompt enviado a `fill_gaps` contiene los bloques `<already_selected>` y `<failed_or_rejected>`.
- **CA-7 (Errores unificados: Gemini 429 e input inválido):**
  - Cuando la frontera de Gemini falla con un error de cuota/429 (`status: 429` / `RESOURCE_EXHAUSTED`, opcionalmente con `Retry-After`), `POST /playlists/generate` responde HTTP `429` con el sobre unificado `{ error: { code: "LLM_QUOTA_EXCEEDED", message, requestId, details? } }` y propaga el header `x-request-id`.
  - Cuando el cuerpo de la petición es inválido (ej. prompt vacío, demasiado corto o propiedad extra no permitida), `POST /playlists/generate` responde HTTP `400` con `{ error: { code: "VALIDATION_ERROR", message: "Validation failed", requestId, details: [...] } }` sin invocar ni al LLM ni al catálogo.
- **CA-8 (Aislamiento offline y cero red real):** Durante toda la ejecución de `pnpm test:e2e`, `globalThis.fetch` jamás es invocado (cualquier intento falla el test inmediatamente), los resultados son 100% deterministas en corridas repetidas y no se requiere ninguna API key real ni conectividad de red.

## Casos límite y errores

- **Estado persistente entre tests en instancia NestJS compartida:**
  - `GeminiLlmProvider` cachea `ChatModelLike` por `temperature`; el mock inyectado por `GEMINI_CHAT_MODEL_FACTORY_TOKEN` debe delegar dinámicamente al handler activo del test actual para evitar fugas entre escenarios.
  - `ItunesClient` mantiene ventana deslizante de rate limit y `cooldownUntil` en memoria; el harness debe avanzar el reloj virtual (`ITUNES_NOW_TOKEN`) al reiniciar entre escenarios para que cada test arranque con cupo limpio.
- **`GEMINI_API_KEY` en entorno de test:** `GeminiLlmProvider` rechaza con `503 LLM_UNAVAILABLE` si `GEMINI_API_KEY` está vacía; el harness debe proveer un valor ficticio (ej. `'test-offline-gemini-key'`) vía `APP_ENV_TOKEN` + `parseEnv(...)` sin depender de credenciales locales.
- **Degradación de iTunes sin romper la playlist:** Cuando iTunes devuelve `results: []` o `previewUrl: null` para una pista sin preview en Deezer, la canción no se descarta sino que permanece en la playlist con `previewUrl: null` y `previewSource: "none"`.
- **Tope estricto de reintentos:** Si la segunda pasada tras `fill_gaps` tampoco llenara completamente el objetivo pero tuviera al menos 1 pista válida, el grafo igualmente termina en `assemble_response` con `llmCalls === 2` y `retryCount === 1` (nunca 3 llamadas al LLM).
- **Sin auto-tracing a LangSmith:** `LANGSMITH_TRACING` debe mantenerse en `'false'` en el entorno del harness para evitar tráfico HTTP oculto de `@langchain/core`.
