# Requirements — 013-fill-gaps-loop

## Objetivo

Añadir el nodo `fill_gaps` y la arista condicional de reintento al `StateGraph` de playlists (`src/agent/playlist.graph.ts`), estrictamente acotada a **un máximo de 1 reintento** (`retryCount < 1`, máximo 2 llamadas totales al LLM), para cerrar brechas detectadas por `validate_and_fit` sin poner en riesgo la cuota gratuita de Gemini.

## Alcance

- **Incluye:**
  - Prompt determinista de cierre de brechas (`src/agent/prompts/fill-gaps.prompt.ts`) con pistas ya seleccionadas, pistas fallidas/rechazadas, déficit exacto (`missingTracks`, `missingDurationSec` o `duration_exceeds_target`) y restricciones activas (`allowExplicit`, `excludedArtists`, `popularityBalance`, `moodTags`, `seedArtists`).
  - Nodo `fill_gaps` (`src/agent/nodes/fill-gaps.node.ts`) con salida estructurada `FillGapsOutput` (`fillGapsOutputSchema` / `parseFillGapsOutput`), filtrado local de duplicados respecto a pistas ya intentadas, incremento de `retryCount` y registro de `metrics.llmCallsDelta: 1`.
  - Arista condicional en `src/agent/playlist.graph.ts`:
    - Si `gapReport.satisfied === true` **o** `retryCount >= MAX_LLM_RETRIES` (`1`) → enrutar a `END` (punto que `#22` sustituirá por `assemble_response`).
    - En caso contrario → enrutar a `fill_gaps` → `resolve_catalog` → `validate_and_fit`.
  - Re-exportación de los nuevos contratos en `src/agent/index.ts` y actualización de las pruebas existentes del grafo y `AgentModule` para reflejar el bucle condicional.
- **No incluye (para después):**
  - Nodo `assemble_response` ni error `INSUFFICIENT_TRACKS` (`#22`).
  - Endpoint HTTP `POST /playlists/generate` ni `PlaylistsService` (`#15`).
  - Presupuesto global de timeout / política de abort end-to-end (`#71`).
  - Cambios en `src/agent/schemas.ts`, `src/agent/state.ts`, `resolve_catalog` o `validate_and_fit` (ya soportan `FillGapsOutput`, `retryCount` y reintentos).

## Criterios de aceptación

- **CA-1 (Camino feliz sin reintento — 1 llamada al LLM):** Dado un estado donde el primer pase de `validate_and_fit` produce `gapReport.satisfied === true`, cuando el grafo evalúa la arista condicional, entonces omite `fill_gaps` por completo, finaliza con `retryCount === 0`, `metrics.llmCalls === 1` y `catalogResolver.resolveBatch` llamado una sola vez.
- **CA-2 (Prompt de cierre de brechas sin duplicados):** Dado un estado con brechas (`missingTracks > 0`, `missingDurationSec > 0` o `reason === 'duration_exceeds_target'`), cuando `fill_gaps` construye el prompt y procesa la respuesta del LLM, entonces envía al LLM las pistas ya seleccionadas (`validatedTracks`), las pistas rechazadas o no resueltas (`rejectedTracks` y `unresolvedProposals`), el déficit exacto y las restricciones activas, y descarta localmente cualquier propuesta duplicada de pistas ya intentadas antes de emitir `pendingProposals`.
- **CA-3 (Recuperación en 1 reintento):** Dado un pase 1 insatisfecho con `retryCount === 0`, cuando la arista condicional enruta `validate_and_fit → fill_gaps → resolve_catalog → validate_and_fit`, entonces el segundo pase acumula `resolvedTracks`, `unresolvedProposals`, `attribution` y `metrics` (`llmCalls === 2`, `retryCount === 1`), satisface las restricciones con las nuevas pistas y finaliza sin una tercera llamada al LLM.
- **CA-4 (Tope estricto en `retryCount === 1` — máximo 2 llamadas al LLM):** Dado un estado que sigue insatisfecho tras completar el reintento (`gapReport.satisfied === false` y `retryCount === 1`), cuando `validate_and_fit` termina el segundo pase, entonces el grafo enruta a `END` sin volver a invocar `fill_gaps`, garantizando que nunca se excedan 2 llamadas totales al LLM (`plan_and_propose` + máximo 1 `fill_gaps`).
- **CA-5 (Resiliencia, casos límite y cableado DI):** Dado un fallo recuperable en el reintento, una respuesta solo con duplicados o ejecución vía `AgentModule`, cuando se ejecuta `PlaylistGraphRunner.run`, entonces:
  - si `fill_gaps` falla con `LLM_QUOTA_EXCEEDED` o `LLM_UNAVAILABLE` y existen pistas válidas del pase 1 (`validatedTracks.length > 0`), degrada conservando las pistas del pase 1 (`retryCount: 1`, `pendingProposals: []`, `metrics.llmCalls: 2`) sin llamar al catálogo;
  - si `validatedTracks.length === 0` o `config?.signal?.aborted === true`, propaga intacto el error de `fill_gaps`;
  - si `fill_gaps` solo devuelve duplicados, `pendingProposals` queda vacío y `resolve_catalog` no hace llamadas externas;
  - `AgentModule` y `src/agent/index.ts` exponen y ejecutan el bucle condicional 100% offline con mocks.

## Casos límite y errores

- **`duration_exceeds_target`:** `gapReport` tiene `satisfied: false`, `missingTracks: 0`, `missingDurationSec: 0` y `reason: 'duration_exceeds_target'`. La arista condicional enruta a `fill_gaps` y el prompt solicita explícitamente canciones **más cortas** que encajen en `targetDurationSec ±5%`.
- **Fallo del LLM en `fill_gaps` con pistas válidas del pase 1 (`LLM_QUOTA_EXCEEDED` 429 / `LLM_UNAVAILABLE` 503-504):** Degradación graciosa (consistente con `resolve_catalog` en reintentos): registra warning, incrementa `retryCount` a `1`, emite `pendingProposals: []` y `metrics: { llmCallsDelta: 1 }`, preservando `validatedTracks` del pase 1.
- **Fallo del LLM en `fill_gaps` con `validatedTracks.length === 0` o `AbortSignal` abortado:** Propagación intacta de la excepción (`DomainException` o `AbortError`) sin degradar.
- **Caída de Deezer (`CATALOG_UNAVAILABLE`) durante el pase 2:** `resolve_catalog` ya degrada cuando `resolvedTracks.length > 0`, manteniendo las pistas del pase 1 y terminando el grafo con `retryCount === 1`.
- **Propuestas duplicadas devueltas por el LLM en `fill_gaps`:** Se filtran antes de escribir `pendingProposals`; si todas son duplicadas, `pendingProposals` queda `[]`, `resolve_catalog` hace no-op (0 llamadas a catálogo) y el grafo termina al llegar a `validate_and_fit` con `retryCount === 1`.
- **Protección en profundidad (`defense-in-depth`):** Si alguien invoca `fill_gaps` directamente con `retryCount >= MAX_LLM_RETRIES` o con `gapReport === null || gapReport.satisfied === true`, el nodo retorna `{ pendingProposals: [] }` sin invocar `llmProvider.generateStructured`.
- **Inyección de prompt:** Las etiquetas delimitadoras (`</user_prompt>`, `</already_selected>`, `</failed_or_rejected>`) presentes en el prompt o metadatos se escapan en el mensaje de usuario.
