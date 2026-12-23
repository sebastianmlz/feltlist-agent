# Requirements — 008-plan-and-propose

## Objetivo

Implementar el primer nodo del grafo agéntico, `plan_and_propose` (`src/agent/nodes/plan-and-propose.node.ts`), y su constructor de prompt estructurado (`src/agent/prompts/plan-and-propose.prompt.ts`), para inferir en **una sola llamada al LLM** las restricciones del usuario (duración, cantidad, rango por defecto `10–15`, filtro explícito, balance de popularidad, artistas semilla/excluidos) y proponer candidatos musicales con un colchón de **+40%** listos para resolución de catálogo.

## Alcance

- **Incluye:**
  - Constructor puro del prompt de sistema y de usuario (`src/agent/prompts/plan-and-propose.prompt.ts`) con presupuesto acotado de tokens para el tier gratuito de Gemini (`<= MAX_SYSTEM_PROMPT_CHARS`, `2400` caracteres).
  - Helper puro `calculateBufferedCandidateCount` para calcular el tamaño objetivo con colchón de `+40%` (acotado por `MAX_PROPOSED_TRACKS = 75`).
  - System prompt en inglés compacto que instruye al modelo a:
    - distinguir solicitudes restringidas por duración (`targetDurationSec`), por cantidad (`targetTrackCount`), por ambas simultáneamente y sin especificar (rango por defecto `10–15` tracks);
    - inferir `allowExplicit`, `popularityBalance` (`hits | balanced | discovery`), `moodTags` cortos en minúsculas (`1..8`), `seedArtists` y `excludedArtists`;
    - proponer un colchón de `+40%` de candidatos reales buscables en catálogo (máx. `75`), cada uno con un `reason` breve;
    - responder `title`, `moodSummary` y `reason` en el mismo idioma del prompt del usuario, manteniendo los nombres canónicos de `artist` y `title`;
    - tratar el contenido delimitado en `<user_prompt>...</user_prompt>` únicamente como criterio musical.
  - Factory pura del nodo LangGraph `createPlanAndProposeNode(llmProvider, options?)` y constante `PLAN_AND_PROPOSE_NODE_NAME = 'plan_and_propose'` (`src/agent/nodes/plan-and-propose.node.ts`), estableciendo la convención funcional de nodos de Fase 2 (`#11`–`#22`) para conectarlos al `StateGraph` desde el runner inyectable de `#69`.
  - Validación temprana de `state.prompt.trim()` antes de invocar al LLM: prompt vacío o superior a `MAX_USER_PROMPT_LENGTH` (`1000` caracteres) rechaza con `DomainException('VALIDATION_ERROR', ..., 400)` sin consumir cuota.
  - Invocación única a `LlmProvider.generateStructured` pasando `planAndProposeOutputSchema`, `schemaName: 'PlanAndProposeOutput'`, `parse: parsePlanAndProposeOutput`, `temperature` configurable (default `0.4`), `timeoutMs` opcional y `signal` propagado desde `LangGraphRunnableConfig`.
  - Deduplicación de `proposedTracks` mediante `mergeProposedTracks` antes de escribir `pendingProposals` y `proposedTracks`, tolerancia sin rechazo si el LLM devuelve menos candidatos que el `+40%` sugerido, y registro de `metrics` (`llmCallsDelta: 1` y `startedAtMs` si aún es `<= 0`).
  - Propagación sin alteraciones de cualquier error lanzado por `LlmProvider`.
  - Re-exportaciones públicas en `src/agent/index.ts` y pruebas unitarias + integración offline con `StateGraph(PlaylistGraphState)`.
- **No incluye (para después):**
  - Resolución de candidatos en Deezer / iTunes (`resolve_catalog`, `#12`).
  - Filtrado de restricciones y ajuste determinista de duración/cantidad/popularidad (`validate_and_fit`, `#13` y `#68`).
  - Compilación productiva de `PlaylistGraph` y registro de `AgentModule` en `AppModule` (`#69`).
  - Reintento acotado `fill_gaps` (`#14`) y ensamblado final `assemble_response` (`#22`).
  - Endpoint HTTP `POST /playlists/generate`, DTOs Swagger ni regeneración de `openapi/openapi.json` (`#15`).
  - Presupuesto global de timeouts por request end-to-end (`#71`).

## Criterios de aceptación

- **CA-1 (Plan estructurado y buffer +40% en 1 sola llamada al LLM):** Dado un estado con un `prompt` válido y un `LlmProvider`, cuando se ejecuta el nodo `plan_and_propose`, entonces construye el prompt con instrucciones explícitas de colchón `+40%` (acotado a `75` candidatos), invoca `llmProvider.generateStructured` exactamente **una vez** usando `planAndProposeOutputSchema` y `parsePlanAndProposeOutput`, deduplica los candidatos propuestos antes de escribir `pendingProposals` y `proposedTracks`, y devuelve el update de estado completo (`title`, `moodSummary`, `constraints`, `pendingProposals`, `proposedTracks`, `metrics: { llmCallsDelta: 1, ... }`).
- **CA-2 (Distinción de restricciones de duración, cantidad y default `10–15`):** Dado el prompt generado por `plan_and_propose` y distintos prompts de usuario (restringidos por duración, restringidos por cantidad, combinando duración y cantidad, y sin restricción numérica explícita), cuando se construye el prompt y se procesa la salida estructurada mediante `parsePlanAndProposeOutput`, entonces:
  - el system prompt instruye explícitamente los cuatro regímenes (duración con `targetDurationSec` `180..14400` y `targetTrackCount: null`, cantidad con `targetTrackCount` `1..50` y `targetDurationSec: null`, ambos donde la cantidad es exacta y la duración se acerca lo más posible, y default `10–15` canciones con ambos en `null`), además de `allowExplicit`, `popularityBalance`, `seedArtists`, `excludedArtists`, idioma del usuario y límite de tokens (`<= MAX_SYSTEM_PROMPT_CHARS`);
  - el nodo preserva y normaliza correctamente `constraints` para cada modo (omitiendo campos opcionales `null`/vacíos) en el estado del grafo.
- **CA-3 (Errores del proveedor llegan intactos al grafo):** Dado un `LlmProvider` que rechaza con `DomainException` (`LLM_QUOTA_EXCEEDED` `429`, `LLM_UNAVAILABLE` `504` o `LLM_UNAVAILABLE` `503`) o con cualquier `Error` inesperado, cuando se ejecuta el nodo directamente o dentro de `StateGraph(PlaylistGraphState)`, entonces el error se propaga exactamente igual (misma instancia, código y status HTTP) sin ser capturado, envuelto ni reintentado por el nodo.
- **CA-4 (Pruebas unitarias e integración offline con proveedor fake):** Dadas las suites `src/agent/prompts/plan-and-propose.prompt.spec.ts`, `src/agent/nodes/plan-and-propose.node.spec.ts` y `src/agent/nodes/plan-and-propose.integration.spec.ts` junto a las exportaciones de `src/agent/index.ts`, cuando se ejecutan `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`, entonces verifican 100% offline la construcción del prompt, el presupuesto de caracteres/tokens, el parseo de salidas válidas y con defectos menores mediante fake `LlmProvider` / fake `GEMINI_CHAT_MODEL_FACTORY_TOKEN`, la validación local del prompt y la propagación de errores a través de `StateGraph(PlaylistGraphState)`.

## Casos límite y errores

- **Prompt vacío o solo espacios (`state.prompt` = `""` o `"   \n\t  "`):** El nodo rechaza antes de llamar a `LlmProvider` con `DomainException('VALIDATION_ERROR', 'Prompt must not be empty', 400)` realizando `0` llamadas al LLM.
- **Prompt demasiado largo (`state.prompt.trim().length > MAX_USER_PROMPT_LENGTH`):** Si el prompt recortado supera `1000` caracteres, el nodo rechaza antes de llamar a `LlmProvider` con `DomainException('VALIDATION_ERROR', 'Prompt must not exceed 1000 characters', 400)` realizando `0` llamadas al LLM para proteger el presupuesto de tokens aun cuando el grafo se invoque fuera del endpoint HTTP.
- **Prompt con longitud exacta en el límite (`1` y `1000` caracteres tras `trim`):** Se aceptan normalmente (incluso si el string original tenía espacios laterales que superaban `1000` antes de recortar).
- **Inyección de etiqueta de cierre `</user_prompt>` en el prompt del usuario:** `buildPlanAndProposeUserPrompt` escapa cualquier cierre literal `</user_prompt>` (sin distinguir mayúsculas) dentro del texto del usuario para preservar la frontera del bloque `<user_prompt>...</user_prompt>`.
- **Menos candidatos que el +40% sugerido en la respuesta del LLM:** Si el modelo devuelve una lista válida más corta que el colchón `+40%` (p. ej. `8` o `12` canciones cuando se pidieron `10`), el nodo **no** lanza error ni gasta una segunda llamada; entrega los candidatos válidos al grafo para que `validate_and_fit` y `fill_gaps` resuelvan cualquier faltante real.
- **Candidatos duplicados en la misma respuesta del LLM:** Si el modelo propone dos veces la misma canción (incluso con distinto casing, tildes o espacios, p. ej. `Soda Stereo - De Musica Ligera` y `Soda Stereo - De Música Ligera`), el nodo los deduplica mediante `mergeProposedTracks` antes de escribir `pendingProposals` y `proposedTracks`, evitando llamadas redundantes a Deezer en el pase 1 y preservando variantes condicionales distintas (estudio vs `En Vivo`).
- **Defectos menores en el payload crudo del LLM:** Al pasar `parse: parsePlanAndProposeOutput` a `LlmProvider.generateStructured`, defectos menores (llaves desconocidas, `reason` > `200` chars, `targetDurationSec: null`, `seedArtists: []`, una pista malformada entre pistas válidas) se reparan y normalizan sin lanzar error ni reintentar.
- **Ambos objetivos presentes (`targetDurationSec` y `targetTrackCount`):** El nodo conserva ambos en `constraints` sin descartar ninguno; la precedencia de negocio (cantidad exacta y duración lo más cercana posible) la aplica `validate_and_fit` (`#13`/`#68`).
- **Preservación de `metrics.startedAtMs`:** Si `state.metrics.startedAtMs` ya fue inicializado (`> 0`, p. ej. por el runner del grafo en `#69`), el nodo omite `startedAtMs` en el update de métricas para no sobrescribir el reloj original; si es `<= 0`, lo inicializa con `options.now?.() ?? Date.now()`.
- **Propagación de `AbortSignal` y `timeoutMs`:** Si LangGraph pasa `config?.signal` (p. ej. cancelación o presupuesto global de `#71`), el nodo lo reenvía en `request.signal` a `LlmProvider.generateStructured`; si `options?.timeoutMs` está definido, lo reenvía en `request.timeoutMs`.
- **Opción `temperature` inválida (`NaN`, `Infinity` o `undefined`):** Cae de forma determinista a `PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE` (`0.4`); un valor finito válido como `0` sí se respeta explícitamente.
