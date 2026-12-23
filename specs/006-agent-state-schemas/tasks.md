# Tasks — 006-agent-state-schemas

- Issue: #10
- Rama: `feat/006-agent-state-schemas`

## Tareas

- [x] **T1 — Esquemas Zod estrictos, tipos de restricciones y helpers de parseo**
  - `cubre:` CA-2, CA-3, CA-4
  - `archivos:` `src/agent/schemas.ts`, `src/agent/schemas.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Crea `src/agent/schemas.ts` con constantes compartidas (`POPULARITY_BALANCES`, `DEFAULT_MIN_TRACKS`, `DEFAULT_MAX_TRACKS`, `DURATION_TOLERANCE_RATIO`, `MAX_LLM_RETRIES` y rangos de validación), tipos de dominio (`ParsedConstraints`, `ProposedTrack`, `PlanAndProposeOutput`, `FillGapsOutput`), esquemas Zod v4 estrictos (`z.strictObject`, sin `.transform()`) compatibles con `z.toJSONSchema()` (`popularityBalanceSchema`, `parsedConstraintsSchema`, `proposedTrackSchema`, `planAndProposeOutputSchema`, `fillGapsOutputSchema`), el error tipado `AgentSchemaError` y los helpers `formatAgentSchemaIssues`, `parseParsedConstraints`, `parsePlanAndProposeOutput` y `parseFillGapsOutput` (que normalizan `null` y arreglos opcionales vacíos a `undefined`). Añade `src/agent/schemas.spec.ts` cubriendo payloads válidos, bordes exactos, compatibilidad JSON Schema, normalización estilo Gemini, llaves extra, whitespace, valores fuera de rango y mensajes accionables de `AgentSchemaError`.

- [x] **T2 — Dependencia `@langchain/langgraph`, `PlaylistGraphState` (`Annotation.Root`) y reducers puros**
  - `cubre:` CA-1, CA-4
  - `archivos:` `package.json`, `pnpm-lock.yaml`, `src/agent/state.ts`, `src/agent/state.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Instala `@langchain/langgraph` (y `@langchain/core` únicamente si es peer dependency requerida) mediante `pnpm add` sin editar `pnpm-lock.yaml` a mano ni instalar `@langchain/google-genai`. Crea `src/agent/state.ts` con las interfaces de estado (`PlaylistGapReport`, `PlaylistGraphMetrics`, `PlaylistGraphMetricsUpdate`, `PlaylistResponseMetrics`, `AssembledPlaylist`), los reducers puros inmutables (`mergeProposedTracks`, `mergeResolvedTracks` reutilizando `deduplicateTracks` de `@/catalog`, `mergeUnresolvedProposals`, `mergeCatalogAttribution`, `mergePlaylistMetrics` y `mergeRetryCount`), el `Annotation.Root` completo `PlaylistGraphState` y sus tipos inferidos `PlaylistGraphStateType` y `PlaylistGraphUpdateType`. Añade `src/agent/state.spec.ts` validando todos los reducers, deduplicación por ISRC y `artist::title`, preservación de atribución iTunes, métricas por delta, monotonicidad de `retryCount`, inmutabilidad y defaults.

- [x] **T3 — Barrel público `src/agent/index.ts` e integración offline con `StateGraph(PlaylistGraphState)`**
  - `cubre:` CA-1, CA-3, CA-4
  - `archivos:` `src/agent/index.ts`, `src/agent/agent-state.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Crea `src/agent/index.ts` re-exportando toda la API pública de `./schemas` y `./state`. Añade `src/agent/agent-state.integration.spec.ts` compilando un `StateGraph(PlaylistGraphState)` real 100% offline con nodos deterministas en memoria para verificar el ciclo completo de 2 pases (pase inicial → brecha → `fill_gaps` → pase 2 sin re-procesar lote 1 → deduplicación de ISRC → preservación de atribución iTunes y métricas acumuladas → `finalPlaylist`), el caso opuesto de 0 reintentos (`retryCount === 0`, `llmCalls === 1`) y todas las exportaciones del barrel.

- [x] **T4 — Cierre de Gate 2: `mergeCatalogAttribution` consistente y cobertura de regresión**
  - `cubre:` CA-1, CA-2, CA-4
  - `archivos:` `src/agent/state.ts`, `src/agent/state.spec.ts`, `src/agent/schemas.spec.ts`, `src/agent/agent-state.integration.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: (H1) En `mergeCatalogAttribution` (`src/agent/state.ts`), respetar los `providers` realmente presentes en `left`/`right` sin forzar `'deezer'` cuando ningún lado lo incluye, y solo incluir el bloque `itunes` cuando algún lado realmente aporta dicho bloque (si `providers` incluye `'itunes'` sin bloque `itunes`, no inventar silenciosamente `ITUNES_ATTRIBUTION`; añadir tests explícitos en `src/agent/state.spec.ts` para `[itunes]` sin `deezer` y preservación de bloque `itunes` cuando existe). (O1) En `src/agent/schemas.spec.ts`, añadir casos negativos de longitud máxima + 1 para elementos de `moodTags`, `seedArtists` y `excludedArtists`. (O2) En `src/agent/agent-state.integration.spec.ts`, variar `rejectedTracks` entre el pase 1 y el pase 2 para demostrar sobrescritura dentro de `StateGraph`.

## Ajustes posteriores (#79)

- Rama: `fix/agent-llm-output-tolerance`

- [x] **T1 — Tolerancia a defectos menores en los helpers `parse*`**
  - `archivos:` `src/agent/schemas.ts`, `src/agent/schemas.spec.ts`
- [x] **T2 — `mergeResolvedTracks` conserva la versión no explícita entre pases**
  - `archivos:` `src/agent/state.ts`, `src/agent/state.spec.ts`
- [x] **T3 — Spec y arquitectura al día, con la precedencia de cantidad sobre duración**
  - `archivos:` `specs/006-agent-state-schemas/*`, `docs/architecture.md`
