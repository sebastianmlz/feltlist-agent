# Tasks — 013-fill-gaps-loop

- Issue: #14
- Rama: feat/013-fill-gaps-loop

## Tareas

- [x] **T1 — Prompt determinista de cierre de brechas (`fill-gaps.prompt`)**
  - `cubre:` CA-2
  - `archivos:` `src/agent/prompts/fill-gaps.prompt.ts`, `src/agent/prompts/fill-gaps.prompt.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Crea los constructores puros del prompt de `fill_gaps` (`calculateFillGapsCandidateCount`, `buildFillGapsSystemPrompt`, `buildFillGapsUserPrompt`, `buildFillGapsPrompt`) con pistas ya seleccionadas, fallidas/rechazadas, déficit exacto (`missingTracks`, `missingDurationSec`, `duration_exceeds_target`), restricciones activas y escape anti-inyección.

- [x] **T2 — Nodo `fill_gaps` con filtrado de duplicados y degradación graciosa**
  - `cubre:` CA-2, CA-4, CA-5
  - `archivos:` `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `FILL_GAPS_NODE_NAME`, `filterNewFillGapsProposals` y `createFillGapsNode` usando `fillGapsOutputSchema`/`parseFillGapsOutput`, guardias de tope `retryCount >= MAX_LLM_RETRIES`, incremento de `retryCount` y `metrics.llmCallsDelta: 1`, y degradación graciosa ante fallos recuperables del LLM cuando ya existen pistas válidas del pase 1.

- [x] **T3 — Arista condicional en `playlist.graph`, exports en `index.ts` y tests de grafo/DI**
  - `cubre:` CA-1, CA-2, CA-3, CA-4, CA-5
  - `archivos:` `src/agent/playlist.graph.ts`, `src/agent/index.ts`, `src/agent/playlist.graph.spec.ts`, `src/agent/agent.module.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Exporta `routeAfterValidateAndFit` y `PostValidationRoute`, agrega `fillGaps?: FillGapsNodeOptions`, cablea `fill_gaps` y `addConditionalEdges` (`validate_and_fit → fill_gaps | END`, `fill_gaps → resolve_catalog`), re-exporta los nuevos módulos en `src/agent/index.ts` y actualiza/amplía los tests unitarios del grafo y de integración DI offline para cubrir 0-retry, recuperación en 1 reintento, tope estricto en `retryCount === 1` y degradaciones.

- [x] **T4 — Cierre Gate 2: degradar defensivamente ante `AgentSchemaError` y probar salida inválida en `fill_gaps`**
  - `cubre:` CA-5
  - `archivos:` `src/agent/nodes/fill-gaps.node.ts`, `src/agent/nodes/fill-gaps.node.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (Hallazgo H1 de auditoría de rama) Sin agregar ningún `ERROR_CODE` nuevo, extiende el fallback de degradación graciosa en `fill-gaps.node.ts` para incluir `AgentSchemaError` (de `../schemas`) además de `DomainException` (`LLM_QUOTA_EXCEEDED` / `LLM_UNAVAILABLE`, donde `mapLlmError` ya mapea salidas inválidas) cuando `validatedTracks.length > 0` y `!config?.signal?.aborted`, manteniendo propagación intacta si `validatedTracks.length === 0` o `config?.signal?.aborted === true`. Agrega tests unitarios cubriendo salida inválida tanto vía `DomainException('LLM_UNAVAILABLE', ...)` como vía `AgentSchemaError` (con `validatedTracks` no vacío y vacío).
