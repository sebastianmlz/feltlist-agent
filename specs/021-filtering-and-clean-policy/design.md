# Design — 021-filtering-and-clean-policy

## Contexto heredado (decisiones previas y arquitectura)

Este contexto consolida decisiones de `AGENTS.md`, `docs/architecture.md`, `specs/002-track-matcher/`, `specs/005-clean-version-preference/`, `specs/011-validate-and-fit/`, `specs/013-fill-gaps-loop/` y `specs/017-evals/` para que Tester e Implementador dispongan de todo lo necesario sin depender de Engram:

- **Stack y TypeScript estricto:** Node.js 22+, NestJS v11 CommonJS, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`, alias `@/* → src/*`, ESLint con `@typescript-eslint/consistent-type-imports: error` y `@typescript-eslint/no-explicit-any: error`, Prettier (`pnpm format:check`), Vitest v4 + SWC. Sin nuevas dependencias npm ni lecturas directas de `process.env` fuera de `src/config/`.
- **Normalización existente (`src/catalog/track-normalizer.ts`):**
  - `normalizeTrackText` pliega letras latinas especiales (`ø`, `æ`, `œ`, `ß`, `ł`, `đ`, `ð`, `þ`), elimina diacríticos en alfabetos latino y griego, normaliza apóstrofos y `&`/`+` a `and`.
  - `stripCredits(value, field)` ya elimina bloques `(feat./featuring/ft. ...)` y `[feat./featuring/ft. ...]` en ambos campos, y `(with <Nombre>)` en `title` solo cuando el bloque está al final, empieza por mayúscula (`^\p{Lu}`) y no coincide con `WITH_PHRASE` (`me|you|us|him|her|them|it|or|the|a|an|my|your|our|his|their`).
  - `normalizeArtist(artist)` normaliza el artista sin créditos y quita el prefijo inicial `the `.
  - `splitArtistMembers(artist)` separa miembros de `stripCredits(artist, 'artist')` por `/[&+,]|\s(?:and|x)\s/iu`.
  - `src/catalog/index.ts` re-exporta todo con `export * from './track-normalizer'`.
- **Estado actual de exclusiones (`#100`):**
  - `src/agent/nodes/validate-and-fit.node.ts` tiene una función privada `extractArtistCandidates(artist: string)` que solo lee `track.artist` y usa `artistKey(name) = normalizeArtist(name) || name.trim().toLowerCase()` (el fallback `.trim().toLowerCase()` preserva artistas compuestos solo por puntuación como `'!!!'`).
  - `src/evals/evaluators.ts` tiene otra función privada `creditedArtists(artist: string)` que también solo lee `track.artist`.
  - Ninguna de las dos inspecciona `track.title`.
- **Estado actual de iTunes y política limpia (`#101`, endurecimiento de `005-clean-version-preference`):**
  - `parseItunesSearchResponse` (`src/catalog/itunes.schema.ts`) valida `trackExplicitness` con `z.enum(['explicit', 'notExplicit', 'cleaned']).nullish().catch(null)` y produce `explicit: track.trackExplicitness ? track.trackExplicitness === 'explicit' : null`. Así:
    - `'explicit'` → `true`
    - `'cleaned'` → `false`
    - `'notExplicit'` → `false`
    - `null`, `undefined` o valor inesperado (p. ej. `'unknown'`) → `null`
  - `ItunesClient.findFallback` (`src/catalog/itunes.client.ts`) actualmente filtra `track.explicit !== true` cuando `allowExplicit === false`, lo cual permite que candidatos con `explicit === null` entreguen `previewUrl`.
  - `CatalogService.completeTrack` (`src/catalog/catalog.service.ts`) actualmente solo descarta `fallback.explicit === true`, permitiendo que un fallback mockeado con `explicit === null` adjunte `previewUrl`.
- **Contratos públicos inalterados:** Esta feature **no** modifica DTOs HTTP, códigos de `ERROR_CODES` ni `openapi/openapi.json` (`test/app.e2e-spec.ts` valida igualdad exacta de `openapi/openapi.json`).
- **Tests existentes de `005` que se actualizan intencionalmente por `#101`:**
  - `src/catalog/itunes.client.spec.ts` (bloque `clean version preference`): el test `accepts an untagged candidate (trackExplicitness: null) when no clean match exists and allowExplicit is false` asumía la política anterior de `005`; debe actualizarse para reflejar el endurecimiento de `#101` (rechazo de `previewUrl` con `explicit: null`, pero permiso de `coverUrl` por separado con `previewUrl: null`).
  - `src/catalog/catalog.service.spec.ts` (bloque `clean version preference`): el caso `explicit=null` del `it.each` `applies iTunes fallback with $label when allowExplicit is false` asumía que `explicit: null` aplicaba `previewUrl`; debe actualizarse para exigir que `explicit: false` aplique `previewUrl` (`previewSource: 'itunes'`), mientras que `explicit: null` conserve `previewUrl: null` y `previewSource: 'none'` (aplicando `coverUrl` solo si faltaba).
  - En `src/agent/nodes/validate-and-fit.node.spec.ts` las aserciones `expectTypeOf` sobre `ValidateAndFitNodeOptions`, `filterEligibleTracks` y `validateAndFit` permanecen intactas porque sus firmas no cambian.

## Decisiones de diseño

### 1. Extracción compartida de artistas acreditados en artista y título (`#100`)

- **Ubicación única en `src/catalog/track-normalizer.ts`:**
  - Se exportan `CreditedTrackInput`, `normalizeArtistKey(name: string): string` y `extractCreditedArtists(track: CreditedTrackInput): string[]` desde `src/catalog/track-normalizer.ts` (disponibles automáticamente desde `@/catalog` y `@/catalog/track-normalizer`).
  - *Por qué:* Tanto `src/agent/nodes/validate-and-fit.node.ts` como `src/evals/evaluators.ts` ya dependen de `@/catalog` / `@/catalog/track-normalizer`. Centralizar la lógica junto a `stripCredits`, `normalizeArtist` y `splitArtistMembers` garantiza una única fuente de verdad sin dependencias circulares entre `agent` y `evals`.
- **Reglas de normalización (`normalizeArtistKey`):**
  - `normalizeArtistKey(name)` devuelve `normalizeArtist(name) || name.trim().toLowerCase()`.
  - Mantiene normalización de mayúsculas, acentos, plegado latino y prefijo `The`, a la vez que preserva nombres de pura puntuación como `'!!!'` y devuelve `''` para entradas vacías o solo espacios.
- **Reglas de extracción de créditos (`extractCreditedArtists`):**
  - **Desde `track.artist`:**
    1. Añade `normalizeArtistKey(track.artist)` y todos los miembros de `splitArtistMembers(track.artist)`.
    2. Extrae créditos explícitos dentro de `(...)` / `[...]`: `feat.`, `feat`, `featuring`, `ft.`, `ft`, `with` (exigiendo límite de palabra y punto o espacio tras el marcador: `/^(?:(?:feat(?:uring)?|ft)(?:\.\s*|\s+)|with\s+)(.+)$/iu`).
    3. Extrae créditos explícitos en línea (sin delimitadores): `feat.`, `feat`, `featuring`, `ft.`, `ft` precedidos por espacio (`/(?:^|\s)(?:feat(?:uring)?|ft)(?:\.\s*|\s+)([^()[\]]+)/giu`), deteniéndose antes de delimitadores.
  - **Desde `track.title` (cuando se provee):**
    1. **Bloques delimitados `(...)` y `[...]`:**
       - Si el contenido inicia con `feat`, `feat.`, `featuring`, `ft`, `ft.` seguido de punto o espacio (`/^(?:feat(?:uring)?|ft)(?:\.\s*|\s+)(.+)$/iu`), extrae la lista de invitados independientemente de si luego aparecen etiquetas de edición/variante como `(Radio Edit)` o `- 2020 Remaster`.
       - Si el contenido inicia con `with ` (`/^with\s+(.+)$/iu`), aplica el mismo criterio conservador de `stripCredits` para proteger títulos reales: solo cuenta como crédito cuando el texto del invitado inicia con mayúscula (`/^\p{Lu}/u`), **no** empieza con `WITH_PHRASE` (`me|you|us|him|her|them|it|or|the|a|an|my|your|our|his|their`), y el bloque es final o solo le siguen bloques de edición/variante o guion de edición. Así `All The Stars (with SZA)` extrae `sza`, mientras `Stay (With Me)` y `Love (With Or Without You)` no producen falsos positivos.
    2. **Créditos en línea en `title` (sin paréntesis ni corchetes):**
       - Detecta `(?:^|\s)(?:feat(?:uring)?|ft)(?:\.\s*|\s+)` fuera de bloques delimitados, capturando hasta `(`, `[`, separador de guion (`\s+-\s+|[–—]`) o fin de cadena.
       - **Nunca** trata `with` sin paréntesis ni `&`/`+`/`,` en el cuerpo del título como crédito (`Walking with Bruno`, `Me & Bruno`, `Canción para Bruno`, `Bruno` no extraen nada del título).
       - Exigir espacio o inicio antes de `feat`/`ft`/`featuring` y punto o espacio después evita falsos positivos en palabras como `Defeat Bruno`, `Left Bruno`, `Soft Bruno` o `Feature Bruno`.
  - **Separación de múltiples invitados:**
    - Cada cadena de invitados capturada se limpia de signos finales triviales y se separa por `/[&+,]|\s+(?:and|x|y)\s+/iu`.
    - Se agrega el conjunto completo normalizado (`normalizeArtistKey(guests)`, cubriendo nombres con coma o `&` como `Tyler, The Creator` o `Simon & Garfunkel`) **y** cada miembro individual normalizado (`normalizeArtistKey(member)`), descartando cadenas vacías y deduplicando con `Set`.
    - La comparación posterior contra `excludedArtists` (o `seedArtists`) es por igualdad exacta de clave normalizada en `Set`, evitando falsos positivos por subcadena (`Bruno Mars` ≠ `Bruno`, `Nick Drake` ≠ `Drake`).
- **Adopción en `validate_and_fit` y `src/evals/`:**
  - `src/agent/nodes/validate-and-fit.node.ts`: reemplaza `artistKey` y `extractArtistCandidates` privados por `normalizeArtistKey` y `extractCreditedArtists({ artist: track.artist, title: track.title })` dentro de `filterEligibleTracks`.
  - `src/evals/evaluators.ts`: reemplaza `creditedArtists` privado por `extractCreditedArtists(track)` y `normalizeArtistKey(name)` dentro de `evaluateConstraintCompliance`.
  - **No reintroducción en reintento (`fill_gaps`):** `PlaylistGraph` siempre vuelve a ejecutar `validate_and_fit` tras el segundo paso de `resolve_catalog` sobre el conjunto acumulado `resolvedTracks`, y `filterNewFillGapsProposals` ya descarta propuestas repetidas contra `rejectedTracks`. Al aplicar `extractCreditedArtists(track)` en `validate_and_fit`, cualquier pista nueva con el invitado excluido en el título propuesta por `fill_gaps` es rechazada de forma determinista antes de `assemble_response`.

### 2. Clasificación limpia conocida obligatoria para previews de iTunes (`#101`)

- **Política endurecida en `ItunesClient.findFallback` (`src/catalog/itunes.client.ts`):**
  - Cuando `options.allowExplicit === false`:
    1. Se mantiene el descarte de todos los candidatos marcados explícitos (`track.explicit !== true`) y se activa `preferClean: true` en `matchOptions`.
    2. **Selección de preview (`previewUrl`):** solo compiten candidatos con `track.previewUrl !== null && track.explicit === false` (es decir, `trackExplicitness` fue `'cleaned'` o `'notExplicit'`). Si ninguno cumple, no se selecciona preview.
    3. **Selección de portada (`coverUrl`) por separado:** si no hubo preview elegible y `query.coverUrl` falta (es nulo/vacío), compiten candidatos con `track.coverUrl !== null` (incluyendo tanto `explicit === false` como `explicit === null`, priorizando `explicit === false` mediante `preferClean: true`).
    4. **Sanitización del resultado de portada:** si el candidato elegido para portada tiene `explicit !== false` (es decir, `explicit === null`), `findFallback` retorna `{ ...bestCover, previewUrl: null }` para garantizar que nunca se filtre un `previewUrl` de clasificación desconocida al llamador.
    5. Si la pista de Deezer ya tenía `coverUrl` y solo faltaba `previewUrl`, y ningún candidato de iTunes cumple `explicit === false`, `findFallback` retorna `null`.
  - Cuando `options.allowExplicit` es `undefined` o `true`, el comportamiento permanece idéntico al actual.
- **Defensa en profundidad en `CatalogService.completeTrack` (`src/catalog/catalog.service.ts`):**
  - Cuando `options.allowExplicit === false`:
    - Si `!fallback || fallback.explicit === true`, retorna `false` (sin aplicar ni preview ni portada, preservando `005`).
    - Solo aplica `track.previewUrl ??= normalizeUrl(fallback.previewUrl)` si `fallback.explicit === false`.
    - Permite `track.coverUrl ??= normalizeUrl(fallback.coverUrl)` de forma independiente (para `fallback.explicit === false` o `fallback.explicit === null`).
    - Solo asigna `track.previewSource = 'itunes'` si `!previewUrl && track.previewUrl`.
    - Retorna `track.previewUrl !== previewUrl || track.coverUrl !== coverUrl`, garantizando que `fallbackUsedCount` y `attribution.itunes` se activen únicamente si iTunes aportó un preview limpio confirmado o una portada faltante.
  - La pista de Deezer siempre se conserva en `result.tracks` con `previewUrl: null` y `previewSource: 'none'` si no hubo audio elegible.

## Contratos e interfaces

### Módulos y archivos

- **#100 (Extracción compartida, filtro y evaluadores):**
  - `src/catalog/track-normalizer.ts`
  - `src/agent/nodes/validate-and-fit.node.ts`
  - `src/evals/evaluators.ts`
- **#101 (Política limpia de previews de iTunes):**
  - `src/catalog/itunes.client.ts`
  - `src/catalog/catalog.service.ts`

### Firmas exportadas

```ts
// src/catalog/track-normalizer.ts (re-exportado automáticamente por src/catalog/index.ts)
export interface CreditedTrackInput {
  artist: string;
  title?: string;
}

/** Clave normalizada para comparar artistas; conserva nombres de solo puntuación (ej. "!!!"). */
export function normalizeArtistKey(name: string): string;

/** Extrae las claves normalizadas de artistas acreditados en `artist` y créditos explícitos en `title`. */
export function extractCreditedArtists(track: CreditedTrackInput): string[];
```

Contratos sin cambios en firma (solo comportamiento endurecido):
- `filterEligibleTracks(resolvedTracks, constraints)` en `src/agent/nodes/validate-and-fit.node.ts`.
- `evaluateConstraintCompliance(evalCase, playlist)` en `src/evals/evaluators.ts`.
- `ItunesClient.findFallback(query, options?)` en `src/catalog/itunes.client.ts`.
- `CatalogService.resolveBatch(proposals, options?)` en `src/catalog/catalog.service.ts`.

### Códigos de error

- No se agregan ni modifican códigos de `ERROR_CODES` ni `openapi/openapi.json`.

## Pruebas

Todas las pruebas son 100% offline con dobles locales (sin llamadas reales a Gemini, Deezer ni iTunes) y deben restaurar spies/timers en `afterEach`.

- **Unitarios de normalización (`src/catalog/track-normalizer.spec.ts` — cubre CA-1):**
  - `normalizeArtistKey`: casing, acentos, prefijo `The`, nombres de puntuación (`'!!!'`) y espacios en blanco (`''`).
  - `extractCreditedArtists`:
    - Créditos en título: `Luz (feat. Bruno)`, `Luz (ft. Bruno)`, `Luz [ft. Bruno]`, `Luz feat. Bruno`, `Luz featuring Bruno`, `Luz (feat. Bruno) - 2020 Remaster`, `Luz feat. Bruno (Radio Edit)`, `All The Stars (with SZA)`.
    - Múltiples invitados y acentos: `Luz (feat. Sofía & Bruno)`, `Luz (ft. Bruno, Carla & Diego)`, `Luz (feat. Rosalía y Bad Bunny)`, `Luz [feat. Bruno x Carla]`.
    - Falsos positivos conservados: `Canción para Bruno`, `Bruno`, `Walking with Bruno`, `Me & Bruno`, `Defeat Bruno`, `Left Bruno`, `Stay (With Me)`, `Love (With Or Without You)` → solo devuelve el artista principal (`['alba']`).
    - No subcadena: `Luz (feat. Bruno Mars)` devuelve `['alba', 'bruno mars']` (no `'bruno'`).
    - Créditos en `artist` siguen extrayéndose igual (colaboraciones, `feat.`, `ft.`, `with`, `Tyler, The Creator`, `'!!!'`).
- **Unitarios de `validate_and_fit` (`src/agent/nodes/validate-and-fit.node.spec.ts` — cubre CA-1, CA-2):**
  - `filterEligibleTracks` / `validateAndFit` con `excludedArtists: ['Bruno', 'Sofía']`:
    - Rechaza `Alba - Luz (feat. Bruno)`, `Alba - Luz (ft. Bruno)`, `Alba - Luz [ft. Bruno]`, `Alba - Luz (feat. Carla & Bruno)`, `Alba - Luz (feat. Sofía & Diego)`, `Alba - Luz feat. Bruno - Radio Edit` (y variantes con acentos como excluir `'Sofia'` contra `feat. Sofía` y excluir `'Rosalía'` contra `ft. Rosalia`).
    - Conserva falsos positivos: `Alba - Canción para Bruno`, `Alba - Bruno`, `Alba - Walking with Bruno`, `Alba - Luz (feat. Bruno Mars)`, `Alba - Stay (With Me)`.
    - Mantiene intactas las aserciones `expectTypeOf` existentes.
- **Unitarios de evaluadores (`src/evals/evaluators.spec.ts` — cubre CA-1, CA-2):**
  - `evaluateConstraintCompliance` con `excludedArtists`:
    - Falla (`score: 0, passed: false`) ante invitados excluidos en `title` cubriendo `feat.`, `ft.`, varios invitados y acentos (`Alba - Luz (feat. Bruno)`, `Alba - Luz [ft. Bruno]`, `Alba - Luz (feat. Carla & Bruno)`, `Alba - Luz (feat. Rosalía)` contra `'Rosalia'`).
    - Pasa (`score: 1, passed: true`) ante falso positivo donde el título solo menciona al artista excluido (`Alba - Canción para Bruno`, `Alba - Luz (feat. Bruno Mars)`).
  - Verifica también que `seedArtists` reconoce al artista semilla acreditado en `title` (p. ej. `Alba - Luz (feat. Tame Impala)`).
- **Integración de grafo con reintento (`src/agent/playlist.graph.spec.ts` — cubre CA-2):**
  - Escenario con `excludedArtists: ['Bruno']` y `targetTrackCount: 2`:
    - Pase 1 resuelve 1 pista válida + `Alba - Luz (feat. Bruno)` → `validate_and_fit` rechaza la de Bruno y dispara `fill_gaps`.
    - Pase 2 (`fill_gaps`) propone `Elena - Noche (ft. Bruno)` + una pista válida de reemplazo → `validate_and_fit` vuelve a rechazar la de Bruno y `finalPlaylist.tracks` contiene solo las 2 pistas válidas sin Bruno, con `rejectedTracks` conteniendo ambos tracks con Bruno y `metrics.llmCalls === 2`.
- **Unitarios de `ItunesClient` (`src/catalog/itunes.client.spec.ts` — cubre CA-3, CA-4):**
  - Tabla explícita con `allowExplicit: false` probando los 5 valores de `trackExplicitness` cuando solo falta `previewUrl` (`coverUrl` ya presente en Deezer):
    - `'cleaned'` → acepta `previewUrl` (`explicit: false`).
    - `'notExplicit'` → acepta `previewUrl` (`explicit: false`).
    - `'explicit'` → retorna `null`.
    - `null` → retorna `null`.
    - valor inesperado (`'unknown'`) → retorna `null`.
  - Cuando falta `coverUrl` (con `previewUrl` ya presente en Deezer, o faltando ambos) y solo existe candidato con `trackExplicitness: null` o `'unknown'`: retorna el candidato con `previewUrl: null` y `coverUrl` poblada (permitiendo portada por separado sin filtrar audio desconocido).
  - Cuando falta `coverUrl` y existe `[unknown, cleaned solo cover]`: prioriza `'cleaned'`.
  - Cuando solo existe `'explicit'` y falta `coverUrl`: retorna `null`.
  - Compatibilidad con `allowExplicit` omitido o `true`: sigue aceptando `null` y `'explicit'` como antes.
- **Unitarios de `CatalogService` (`src/catalog/catalog.service.spec.ts` — cubre CA-3, CA-4):**
  - Con `allowExplicit: false` y pista limpia de Deezer sin `previewUrl` (con `coverUrl` presente):
    - `findFallback` mockeado con `explicit: false` → aplica `previewUrl` (`previewSource: 'itunes'`), `fallbackUsedCount: 1`, `attribution.itunes` presente.
    - `findFallback` mockeado con `explicit: null` → conserva pista de Deezer con `previewUrl: null`, `previewSource: 'none'`, `fallbackUsedCount: 0`, sin `attribution.itunes`.
  - Con `allowExplicit: false` y pista limpia de Deezer sin `previewUrl` ni `coverUrl`:
    - `findFallback` mockeado con `{ explicit: null, previewUrl: '...', coverUrl: '...' }` → conserva `previewUrl: null`, `previewSource: 'none'`, rellena `coverUrl`, `fallbackUsedCount: 1`, `attribution.itunes` presente.
  - Con `allowExplicit: false` y `fallback.explicit: true`: descarta tanto `previewUrl` como `coverUrl`.
- **Integración DI offline (`src/catalog/catalog.module.spec.ts` — cubre CA-3, CA-4):**
  - Flujo real `CatalogService` + `DeezerClient` + `ItunesClient` (solo `DEEZER_FETCH_TOKEN` e `ITUNES_FETCH_TOKEN` mockeados) con `allowExplicit: false` cubriendo en un lote:
    - Pista limpia de Deezer sin preview + iTunes `'cleaned'` / `'notExplicit'` → `previewSource: 'itunes'`.
    - Pista limpia de Deezer sin preview (con portada) + iTunes `trackExplicitness: null` y valor inesperado `'unknown'` → se conserva la pista de Deezer con `previewUrl: null`, `previewSource: 'none'`.
    - Pista limpia de Deezer sin preview ni portada + iTunes `trackExplicitness: null` → se conserva `previewUrl: null`, `previewSource: 'none'`, y se rellena `coverUrl` desde iTunes (`fallbackUsedCount` e `attribution.itunes` coherentes).
- **E2E (`pnpm test:e2e`):**
  - Ejecutar la suite E2E existente para confirmar cero regresiones y paridad exacta de `openapi/openapi.json`.
