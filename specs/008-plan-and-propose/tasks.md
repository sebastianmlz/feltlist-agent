# Tasks — 008-plan-and-propose

- Issue: #11
- Rama: `feat/008-plan-and-propose`

## Tareas

- [x] **T1 — Prompt estructurado `plan_and_propose`, buffer +40% y presupuesto de tokens**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/agent/prompts/plan-and-propose.prompt.ts`, `src/agent/prompts/plan-and-propose.prompt.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Crea `src/agent/prompts/plan-and-propose.prompt.ts` con las constantes (`CANDIDATE_BUFFER_RATIO`, `ESTIMATED_AVG_TRACK_DURATION_SEC`, `MAX_USER_PROMPT_LENGTH`, `MAX_SYSTEM_PROMPT_CHARS`, `PLAN_AND_PROPOSE_SCHEMA_NAME`, `PLAN_AND_PROPOSE_DEFAULT_TEMPERATURE`), el helper puro `calculateBufferedCandidateCount` (aritmética entera exacta `+40%` acotada a `MAX_PROPOSED_TRACKS = 75`) y los builders `buildPlanAndProposeSystemPrompt`, `buildPlanAndProposeUserPrompt` y `buildPlanAndProposePrompt`. El system prompt en inglés cabe en `<= 2400` caracteres, instruye los 4 regímenes de restricciones (duración, cantidad, ambos y default `10–15`), filtro explícito, balance de popularidad, artistas semilla/excluidos, colchón `+40%`, idioma del usuario para `title`/`moodSummary`/`reason`, `moodTags` cortos en minúsculas y aislamiento `<user_prompt>` (escapando `</user_prompt>`). Añade `plan-and-propose.prompt.spec.ts` verificando reglas, presupuesto de caracteres, sanitización y cálculo de buffer.

- [x] **T2 — Nodo LangGraph `plan_and_propose` y pruebas unitarias con proveedor fake**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/plan-and-propose.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `PLAN_AND_PROPOSE_NODE_NAME` y la factory pura `createPlanAndProposeNode(llmProvider, options?)` en `src/agent/nodes/plan-and-propose.node.ts`. Valida `state.prompt.trim()` antes de llamar al LLM (`DomainException('VALIDATION_ERROR', ..., 400)` si está vacío o supera `MAX_USER_PROMPT_LENGTH`), invoca `llmProvider.generateStructured` exactamente una vez pasando `planAndProposeOutputSchema`, `PLAN_AND_PROPOSE_SCHEMA_NAME`, `parsePlanAndProposeOutput`, `temperature` (default `0.4`), `timeoutMs` opcional y `signal` desde `LangGraphRunnableConfig`, deduplica `proposedTracks` con `mergeProposedTracks` antes de escribir `pendingProposals` y `proposedTracks`, tolera sin error respuestas con menos del `+40%`, registra `metrics` (`llmCallsDelta: 1` y `startedAtMs` solo cuando `state.metrics.startedAtMs <= 0`), y propaga sin alterar cualquier error del proveedor. Añade `plan-and-propose.node.spec.ts` con un fake `LlmProvider` cubriendo los 4 regímenes de restricciones, reparación/normalización vía `parsePlanAndProposeOutput`, deduplicación, validación local con `0` llamadas, opciones/`AbortSignal`/`startedAtMs` y propagación exacta de errores.

- [x] **T3 — Exportaciones en barrel `src/agent/index.ts` e integración offline con `StateGraph(PlaylistGraphState)`**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/agent/index.ts`, `src/agent/nodes/plan-and-propose.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Re-exporta `./prompts/plan-and-propose.prompt` y `./nodes/plan-and-propose.node` en `src/agent/index.ts`. Añade `src/agent/nodes/plan-and-propose.integration.spec.ts` compilando un `StateGraph(PlaylistGraphState)` real en memoria 100% offline (`globalThis.fetch` bloqueado y restaurado en `afterEach`) con `createPlanAndProposeNode` y `GeminiLlmProvider` sobre `GEMINI_CHAT_MODEL_FACTORY_TOKEN` fake, verificando el flujo completo de estado, propagación intacta de `DomainException` (`429`, `504`, `503`) y `AbortSignal` a través de `graph.invoke`, validación de prompt vacío (`400`) y verificación de exportaciones del barrel con `expectTypeOf`.

- [x] **T4 — Cierre de Gate 2: acotar `temperature` a `[0, 2]`, `satisfies AgentSchemaName` y limpieza de aserción en test**
  - `cubre:` CA-1, CA-4
  - `archivos:` `src/agent/prompts/plan-and-propose.prompt.ts`, `src/agent/nodes/plan-and-propose.node.ts`, `src/agent/nodes/plan-and-propose.node.spec.ts`, `src/agent/nodes/plan-and-propose.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué:
    - (H1 + O3) En `src/agent/nodes/plan-and-propose.node.ts`: estrechar `temperature` con `typeof temperature === 'number' && Number.isFinite(temperature)` y acotar valores finitos al rango válido de Gemini `[0, 2]` con `Math.min(2, Math.max(0, temperature))` (manteniendo `0` como `0`, `-0.5` como `0`, `3` como `2`, y `NaN`/`Infinity`/`undefined` como `0.4`). Añadir tests de valores fuera de rango en `src/agent/nodes/plan-and-propose.node.spec.ts`.
    - (O1) En `src/agent/prompts/plan-and-propose.prompt.ts`: anotar `PLAN_AND_PROPOSE_SCHEMA_NAME = 'PlanAndProposeOutput' satisfies AgentSchemaName` para validar el nombre en compilación frente a `src/agent/schemas.ts`.
    - (O4) En `src/agent/nodes/plan-and-propose.integration.spec.ts`: reemplazar la non-null assertion `finalState.constraints!` por una variable local estrechada (`expect(constraints).toBeDefined()`).
