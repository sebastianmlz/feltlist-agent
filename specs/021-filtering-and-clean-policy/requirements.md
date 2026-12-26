# Requirements — 021-filtering-and-clean-policy

## Objetivo

Endurecer el filtrado de artistas excluidos y la política de contenido limpio en `feltlist-agent` cubriendo los issues **#100** y **#101**: detectar artistas invitados acreditados explícitamente en `track.title` (además de `track.artist`) mediante reglas compartidas entre el filtro del agente (`validate_and_fit`) y los evaluadores (`src/evals/`), y exigir clasificación explícitamente limpia (`cleaned` o `notExplicit`) para aceptar previews de audio de iTunes cuando `allowExplicit` es `false` (endureciendo la política de `005-clean-version-preference` sin perder la pista de Deezer ni impedir el fallback de portada por separado).

## Alcance

- **Incluye:**
  - **#100 (Detección de artistas invitados en títulos al filtrar exclusiones):**
    - Definir una regla compartida de extracción de artistas acreditados (`normalizeArtistKey` y `extractCreditedArtists`) en `src/catalog/track-normalizer.ts` (re-exportada por `src/catalog/index.ts`) que inspeccione tanto `track.artist` como créditos explícitos en `track.title` (`feat.`, `feat`, `featuring`, `ft.`, `ft` delimitados o en línea, y `(with ...)` / `[with ...]` en título cuando corresponda a un nombre propio de artista y no a una frase coloquial como `(With Me)`).
    - Conservar pistas cuyos títulos simplemente mencionan un nombre sin marcador explícito de colaboración (p. ej. `Canción para Bruno`, `Bruno`, `Dear Bruno`, `Walking with Bruno`, `Me & Bruno`, `Stay (With Me)` o falsos positivos por subcadena como `Luz (feat. Bruno Mars)` cuando se excluye `Bruno`).
    - Adoptar la regla compartida en `filterEligibleTracks` (`src/agent/nodes/validate-and-fit.node.ts`) y en `evaluateConstraintCompliance` (`src/evals/evaluators.ts`, tanto para `excludedArtists` como para `seedArtists`), eliminando los parseadores duplicados.
    - Verificar en pruebas del grafo (`src/agent/playlist.graph.spec.ts`) que un reintento (`fill_gaps` → `resolve_catalog` → `validate_and_fit`) tampoco reintroduce al artista excluido acreditado en el título.
  - **#101 (Clasificación limpia conocida obligatoria para previews de iTunes con `allowExplicit: false`):**
    - Endurecer `ItunesClient.findFallback` (`src/catalog/itunes.client.ts`) para que, cuando `options.allowExplicit === false`, el audio (`previewUrl`) solo se acepte de candidatos con clasificación limpia confirmada (`explicit === false`, provenientes de `trackExplicitness: 'cleaned'` o `'notExplicit'`), rechazando tanto `'explicit'` (`true`) como ausente/`null`/valor inesperado (`null`).
    - Conservar siempre la pista limpia resuelta por Deezer (`previewUrl: null`, `previewSource: 'none'` si no hay audio elegible) y permitir el fallback de portada (`coverUrl`) por separado cuando falte portada en Deezer, sin filtrar ni adjuntar un `previewUrl` cuya clasificación sea desconocida (`explicit === null`).
    - Aplicar la misma guarda defensiva en `CatalogService.completeTrack` (`src/catalog/catalog.service.ts`) para que incluso un `ItunesClient` mockeado o inyectado no pueda adjuntar `previewUrl` con `explicit !== false` cuando `allowExplicit === false`, permitiendo `coverUrl` por separado si `fallback.explicit !== true`.
    - Actualizar y ampliar pruebas unitarias e integración DI offline (`src/catalog/itunes.client.spec.ts`, `src/catalog/catalog.service.spec.ts`, `src/catalog/catalog.module.spec.ts`) cubriendo los 5 valores de `trackExplicitness`: `'explicit'`, `'cleaned'`, `'notExplicit'`, `null` y un valor inesperado (p. ej. `'unknown'`).
  - Todas las pruebas 100% offline usando exclusivamente dobles locales para proveedores externos.
- **No incluye (para después):**
  - Cambios al contrato HTTP público, DTOs, códigos de error ni `openapi/openapi.json` (corresponden a `022-api-contract-and-openapi`).
  - Cambios en `parseItunesSearchResponse` (`src/catalog/itunes.schema.ts`), ya que actualmente mapea `'explicit' → true`, `'cleaned' | 'notExplicit' → false` y `null | undefined | inesperado → null`.
  - Cambios en la preferencia limpia de Deezer ni en `track-matcher.ts` (`005-clean-version-preference` sigue vigente para matching y deduplicación).

## Criterios de aceptación

- **CA-1 (#100 — Regla compartida de créditos explícitos en artista y título):** Dado un track con `artist` y `title`, la función compartida `extractCreditedArtists` reconoce al artista principal, colaboradores en `artist` y créditos explícitos en `title` (`feat.`, `feat`, `featuring`, `ft.`, `ft` entre paréntesis/corchetes o en línea, múltiples invitados separados por `&`, `,`, `+`, `and`, `x`, `y`, y `(with <Nombre>)` al final), normalizando mayúsculas, acentos y prefijo `The`; simultáneamente, **no** extrae créditos de títulos que solo mencionan un nombre sin marcador explícito de colaboración ni produce coincidencias por subcadena.
- **CA-2 (#100 — Filtrado consistente en `validate_and_fit`, `src/evals/` y reintento `fill_gaps`):** Dado `excludedArtists: ['Bruno']` (y variantes con acentos como `'Sofía'` / `'Rosalía'`), tanto `filterEligibleTracks` / `validateAndFit` como `evaluateConstraintCompliance`:
  - rechazan/marcan incumplimiento en pistas con `feat.`, `ft.`, varios invitados y acentos en `title` (p. ej. `Alba - Luz (feat. Bruno)`, `Alba - Luz [ft. Bruno]`, `Alba - Luz (feat. Sofía & Bruno)`, `Alba - Luz feat. Carla, Bruno y Diego`);
  - conservan/marcan cumplimiento en falsos positivos donde el título solo menciona el nombre (p. ej. `Alba - Canción para Bruno`, `Alba - Bruno`, `Alba - Walking with Bruno`, `Alba - Luz (feat. Bruno Mars)`);
  - y en un flujo completo de grafo con reintento (`fill_gaps`), si la primera pasada rechaza un track con invitado excluido y la segunda pasada propone otro track con el mismo invitado en el título, la playlist final **tampoco** reintroduce al artista excluido.
- **CA-3 (#101 — Audio de iTunes solo con clasificación limpia conocida cuando `allowExplicit: false`):** Dado `allowExplicit: false` y una pista limpia de Deezer sin `previewUrl`, cuando `ItunesClient.findFallback` y `CatalogService.resolveBatch` consultan iTunes:
  - aceptan `previewUrl` (`previewSource: 'itunes'`) **únicamente** de candidatos con `trackExplicitness: 'cleaned'` o `'notExplicit'` (`explicit === false`);
  - rechazan `previewUrl` de candidatos con `trackExplicitness: 'explicit'` (`true`), `null`, ausente o valor inesperado (p. ej. `'unknown'`, que normaliza a `explicit === null`), devolviendo la pista de Deezer conservada con `previewUrl: null` y `previewSource: 'none'`, sin incrementar `fallbackUsedCount` ni añadir atribución de iTunes cuando no se aportó portada;
  - mantienen intacto el comportamiento previo cuando `allowExplicit` se omite o es `true`.
- **CA-4 (#101 — Portada de iTunes permitida por separado y defensa en profundidad):** Dado `allowExplicit: false` y una pista limpia de Deezer sin `coverUrl` (tenga o no `previewUrl`):
  - si iTunes solo devuelve un candidato con `trackExplicitness: null` o inesperado (`explicit === null`) que posee `previewUrl` y `coverUrl`, `ItunesClient.findFallback` devuelve ese candidato con `previewUrl: null` y `coverUrl` resuelta, y `CatalogService` rellena únicamente `coverUrl` manteniendo `previewUrl: null` y `previewSource: 'none'` (o el `previewUrl` de Deezer si ya existía);
  - si un `ItunesClient` mockeado devuelve `{ explicit: null, previewUrl: '...', coverUrl: '...' }` con `allowExplicit: false`, `CatalogService.completeTrack` ignora `previewUrl` y solo aplica `coverUrl` si faltaba;
  - si el candidato tiene `trackExplicitness: 'explicit'` (`explicit === true`), sigue descartándose tanto para audio como para portada.

## Casos límite y errores

- **Créditos seguidos de etiquetas de edición o variante en `title`:** Títulos como `Luz (feat. Bruno) (Radio Edit)`, `Luz (feat. Bruno) - 2020 Remaster` o `Luz feat. Bruno - Remix` deben extraer a `bruno` sin absorber el sufijo de edición/variante dentro del nombre del invitado.
- **Palabras que contienen `feat` o `ft`:** Títulos como `Defeat Bruno`, `Left Bruno`, `Soft Bruno` o `Feature Bruno` no contienen un marcador de colaboración válido y no deben extraer ningún invitado.
- **Bloques `(With ...)` en títulos:** `Stay (With Me)`, `Love (With Or Without You)` o `Dance (With You)` no son créditos de artista y deben conservarse intactos; en cambio, `All The Stars (with SZA)` sí acredita a `sza`.
- **Artistas con puntuación, comas o `&` en el nombre:** Nombres como `!!!` o `Tyler, The Creator` deben seguir funcionando igual que antes en `validate_and_fit` y `evaluators` (coincidencia exacta normalizada sobre el nombre completo y sobre cada miembro separado).
- **Mezcla de candidatos en iTunes con `allowExplicit: false`:** Si iTunes devuelve `[unknown (explicit: null, con preview), cleaned (explicit: false, con preview)]`, se selecciona el candidato `'cleaned'` para el preview; si devuelve `[unknown (explicit: null, con preview y cover), cleaned (explicit: false, solo cover)]`, no hay audio elegible y para la portada gana el confirmado limpio (`'cleaned'`) gracias a `preferClean: true`.
- **Atribución y estadísticas de catálogo (`#101`):** `fallbackUsedCount` y `attribution.itunes` solo se activan cuando iTunes efectivamente aporta `previewUrl` (limpio confirmado) o `coverUrl` (no explícita). Si el audio se descarta y la pista ya tenía portada de Deezer, `fallbackUsedCount` queda en `0` y no se agrega `attribution.itunes`.
- **Cero llamadas de red reales:** Todas las pruebas unitarias, de integración DI y de grafo usan dobles locales; `pnpm lint`, `pnpm typecheck`, `pnpm test` y `pnpm test:e2e` deben pasar sin llamadas externas.
