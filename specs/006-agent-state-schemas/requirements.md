# Requirements — 006-agent-state-schemas

## Objetivo

Definir el estado central del grafo agéntico en LangGraph JS (`PlaylistGraphState` con `Annotation.Root` en `src/agent/state.ts`) y los esquemas Zod v4 estrictos (`src/agent/schemas.ts`) para las restricciones inferidas del prompt y las salidas estructuradas del LLM (`PlanAndProposeOutput` y `FillGapsOutput`), estableciendo contratos estables y probados 100% offline para los cinco nodos de la Fase 2 (`#67`, `#11`, `#12`, `#13`, `#68`, `#69`, `#14`, `#22`).

## Alcance

- **Incluye:**
  - Instalación de `@langchain/langgraph` vía `pnpm add` (sin instalar `@langchain/google-genai`, que corresponde a `#67`), manteniendo compatibilidad con `zod ^4.6.7`, TypeScript estricto (`strict: true`, `noUncheckedIndexedAccess: true`) y NestJS CommonJS.
  - Tipos de restricciones parseadas (`ParsedConstraints`): `targetDurationSec?`, `targetTrackCount?`, `allowExplicit`, `popularityBalance` (`'hits' | 'balanced' | 'discovery'`), `moodTags`, `seedArtists?`, `excludedArtists?`, junto a constantes compartidas de límites y reglas de negocio (`DEFAULT_MIN_TRACKS`, `DEFAULT_MAX_TRACKS`, `DURATION_TOLERANCE_RATIO`, `MAX_LLM_RETRIES`).
  - Esquemas Zod v4 estrictos (`z.strictObject`) en `src/agent/schemas.ts` para `parsedConstraintsSchema`, `proposedTrackSchema`, `planAndProposeOutputSchema` y `fillGapsOutputSchema`, sin `.transform()` internos para garantizar conversión limpia a JSON Schema (`z.toJSONSchema()` / `withStructuredOutput` en `#67`).
  - Error tipado `AgentSchemaError` con lista estructurada de `issues` (`path`, `message`, `code`) y helpers de parseo/normalización (`parseParsedConstraints`, `parsePlanAndProposeOutput`, `parseFillGapsOutput`, `formatAgentSchemaIssues`) que aceptan `null` o `undefined` en campos opcionales y normalizan `null` (y listas opcionales vacías) a `undefined`.
  - Estado completo del grafo `PlaylistGraphState` en `src/agent/state.ts` usando `Annotation.Root` de `@langchain/langgraph` para los 5 nodos de la Fase 2: `prompt`, `title`, `moodSummary`, `constraints`, `pendingProposals`, `proposedTracks`, `resolvedTracks`, `unresolvedProposals`, `attribution`, `validatedTracks`, `rejectedTracks`, `gapReport`, `retryCount`, `metrics` y `finalPlaylist`, junto a sus reducers puros exportados.
  - Barrel público `src/agent/index.ts` re-exportando la API pública de `schemas.ts` y `state.ts`.
  - Pruebas unitarias y de integración offline con `StateGraph(PlaylistGraphState)` en `src/agent/schemas.spec.ts`, `src/agent/state.spec.ts` y `src/agent/agent-state.integration.spec.ts`.
- **No incluye (para después):**
  - Instalación de `@langchain/google-genai` y proveedor `LlmProvider` (`#67`).
  - Implementación de los prompts y nodos del grafo (`plan_and_propose` `#11`, `resolve_catalog` `#12`, `validate_and_fit` `#13`/`#68`, `fill_gaps` `#14`, `assemble_response` `#22`).
  - Compilación del grafo productivo en `src/agent/playlist.graph.ts` y registro de `AgentModule` en `AppModule` (`#69`).
  - Endpoint HTTP `POST /playlists/generate`, DTOs Swagger y exportación de `openapi/openapi.json` (`#15`).

## Criterios de aceptación

- **CA-1 (Estado `PlaylistGraphState` y reducers de acumulación/sobrescritura):** Dado `PlaylistGraphState` definido con `Annotation.Root` en `src/agent/state.ts`, cuando el estado recibe actualizaciones secuenciales simulando pase inicial, resolución de catálogo, validación, reintento (`fill_gaps`) y ensamblado final, entonces:
  - `pendingProposals`, `validatedTracks`, `rejectedTracks`, `gapReport`, `title`, `moodSummary`, `constraints` y `finalPlaylist` se sobrescriben limpiamente con el valor del pase actual sin arrastrar residuos del pase anterior;
  - `proposedTracks` acumula las propuestas del pase inicial y del reintento preservando el orden de primera aparición y evitando duplicados por clave normalizada `artist::title`;
  - `resolvedTracks` acumula pistas resueltas entre pases deduplicando por ISRC normalizado y clave fallback `artist::title` (reutilizando `deduplicateTracks` de `@/catalog` sin mutar los arreglos previos);
  - `unresolvedProposals` acumula propuestas fallidas sin duplicar entradas repetidas ni perder el motivo del primer fallo;
  - `attribution` fusiona proveedores entre pases sin perder `'deezer'` ni el bloque `'itunes'` (`"provided courtesy of iTunes"`) si iTunes participó en cualquier pase;
  - `metrics` acumula `llmCalls` y `fallbackUsedCount` mediante deltas explícitos (`llmCallsDelta`, `fallbackUsedDelta`) preservando `startedAtMs`, y `retryCount` avanza de forma monótona no negativa desde `0`.
- **CA-2 (Esquemas Zod estrictos compatibles con JSON Schema y errores accionables):** Dados `parsedConstraintsSchema`, `proposedTrackSchema`, `planAndProposeOutputSchema` y `fillGapsOutputSchema` en `src/agent/schemas.ts`, cuando se validan payloads estructurados del LLM, entonces:
  - aceptan payloads válidos respetando los rangos definidos (`targetDurationSec` entero `180..14400`, `targetTrackCount` entero `1..50`, `proposedTracks` `1..75`, `moodTags` `1..8`, `seedArtists` y `excludedArtists` máx. `10`), permitiendo que `targetDurationSec` y `targetTrackCount` vengan ambos definidos simultáneamente;
  - aceptan `null` o ausencia (`undefined`) en todos los campos opcionales (`targetDurationSec`, `targetTrackCount`, `seedArtists`, `excludedArtists`) y son convertibles a JSON Schema con `z.toJSONSchema()` sin lanzar excepciones;
  - los esquemas exportados rechazan salidas malformadas (llaves desconocidas, cadenas vacías o solo espacios, enums inválidos en `popularityBalance`, tipos erróneos, arreglos vacíos en `moodTags`/`proposedTracks`, valores fuera de rango o no enteros);
  - los helpers `parse*` corrigen antes los defectos menores (ver "Tolerancia a defectos menores") y, si el payload sigue sin servir, lanzan `AgentSchemaError` con `schemaName`, lista estructurada `issues` (`path`, `message`, `code`) y mensaje legible con todas las rutas fallidas.
- **CA-3 (Normalización determinista en helpers `parse*`):** Dados payloads válidos que contienen espacios laterales en cadenas o valores `null` / arreglos vacíos en campos opcionales, cuando se invocan `parseParsedConstraints`, `parsePlanAndProposeOutput` o `parseFillGapsOutput`, entonces devuelven objetos tipados con cadenas recortadas (`trim`) y campos opcionales normalizados (`null` y arreglos vacíos en `seedArtists`/`excludedArtists` pasan a `undefined`), produciendo `ProposedTrack` directamente asignable a `CatalogTrackProposal`.
- **CA-4 (Pruebas unitarias, integración offline con `StateGraph` y barrel público):** Dadas las suites `src/agent/schemas.spec.ts`, `src/agent/state.spec.ts` y `src/agent/agent-state.integration.spec.ts` junto al barrel `src/agent/index.ts`, cuando se ejecutan `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e`, entonces verifican 100% offline casos válidos y malformados de todos los esquemas, todos los reducers e invariantes de inmutabilidad, las re-exportaciones del barrel y la ejecución real de un `StateGraph(PlaylistGraphState)` en memoria simulando un flujo de 2 pases (pase inicial + 1 reintento con `fill_gaps`).

## Casos límite y errores

- **Campos opcionales como `null` en salida de Gemini:** Si el LLM emite `targetDurationSec: null`, `targetTrackCount: null`, `seedArtists: null` o `excludedArtists: null`, los esquemas Zod lo aceptan y los helpers `parse*` lo normalizan a `undefined` (sin dejar propiedades con valor `null` en `ParsedConstraints`).
- **Arreglos opcionales vacíos (`seedArtists: []`, `excludedArtists: []`):** Se aceptan en el esquema Zod (frecuente en structured output) y se normalizan a `undefined` en `ParsedConstraints`. Los elementos vacíos o de solo espacios se descartan.
- **Ambos objetivos presentes (`targetDurationSec` y `targetTrackCount`):** No se rechazan en el esquema Zod; ambos se conservan normalizados para que `validate_and_fit` (`#13`/`#68`) aplique la precedencia de negocio: la cantidad es exacta y la duración se acerca lo más posible.
- **Llaves desconocidas (alucinación de campos por el LLM):** Todos los objetos usan `z.strictObject(...)`, por lo que el esquema rechaza cualquier propiedad inesperada. Los helpers `parse*` las quitan antes de validar.
- **Tolerancia a defectos menores (#79):** un detalle menor no debe gastar la llamada al LLM. Los helpers `parse*`:
  - recortan `title`, `moodSummary` y `reason` a su longitud máxima;
  - descartan solo las canciones inválidas (sin artista, título o `reason`, o con artista o título demasiado largo) y conservan las primeras `75` válidas;
  - descartan los elementos inválidos de `moodTags` y `seedArtists`, y recortan cada lista a su máximo;
  - redondean `targetDurationSec` y `targetTrackCount` y los ajustan al rango; cero o negativo equivale a no especificado.
- **Defectos que siguen lanzando `AgentSchemaError`:** raíz inválida, `title` o `moodSummary` vacíos, `allowExplicit` o `popularityBalance` inválidos, objetivos no numéricos, `NaN` o `Infinity`, listas que no son arreglos, ninguna canción o ningún `moodTag` válido, y `excludedArtists` con más de `10` artistas o con un nombre inválido no vacío (recortarla ignoraría en silencio lo que pidió el usuario).
- **Payload raíz inválido (`null`, `undefined`, primitivo, arreglo):** Los helpers `parse*` lanzan `AgentSchemaError` con `path: '$root'` y `cause` apuntando al `ZodError` original.
- **Duplicados entre pase inicial y reintento en `resolvedTracks`:** Dos pistas con mismo `isrc` (incluso con guiones o distinto casing) o con mismo `artist::title` normalizado (ej. original vs remaster) se fusionan vía `deduplicateTracks` conservando primero la versión no explícita y después la de mayor calidad; variantes condicionales distintas (estudio vs `En Vivo`) se preservan separadas.
- **Propuestas inválidas en `unresolvedProposals`:** Propuestas con `artist` o `title` vacío (`reason: 'invalid_proposal'`) no colisionan entre sí ni corrompen el deduplicador de `unresolvedProposals`.
- **Atribución en pase 2 sin iTunes o sin tracks resueltos:** Si en pase 1 se usó iTunes (`providers: ['deezer', 'itunes']`) y en pase 2 solo Deezer (`providers: ['deezer']`) o 0 resultados (`providers: []`), el reducer conserva `['deezer', 'itunes']` y el bloque `itunes` intacto.
- **Actualizaciones defensivas en `retryCount` y `metrics`:** Valores negativos, decimales, `NaN` o `Infinity` en `retryCount` o en `llmCallsDelta` / `fallbackUsedDelta` nunca decrementan contadores ni producen `NaN`; `retryCount` es estrictamente monótono (`Math.max`).
- **Inmutabilidad:** Ningún reducer muta los arreglos u objetos de entrada (`left` o `right`).
