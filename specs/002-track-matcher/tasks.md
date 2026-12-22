# Tasks — 002-track-matcher

- Issue: #7
- Rama: feat/002-track-matcher

## Tareas

- [x] **T1 — Tipos del matcher, normalización de texto/ISRC y detección de variantes**
  - `cubre:` CA-1, CA-4
  - `archivos:` `src/catalog/track-matcher.types.ts`, `src/catalog/track-normalizer.ts`, `src/catalog/track-normalizer.spec.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Define los tipos y constantes públicos del matcher (`TrackProposal`, `TrackMatchCandidate`, `TrackMatchOptions`, `TrackScoreBreakdown`, `TrackMatchResult`, `DeduplicableTrack`, constantes de umbrales y variantes) e implementa la normalización determinista (`normalizeTrackText`, `normalizeArtist`, `normalizeTitle`, `normalizeIsrc`, `buildTrackFallbackKey`, `extractTrackVariants`) cubriendo Unicode, puntuación, `feat.`/`ft.`, remasters, variantes junk/condicionales y guardrails contra falsos positivos y texto vacío.

- [x] **T2 — Scoring difuso, comparador de calidad y selección de mejor candidato**
  - `cubre:` CA-2, CA-4
  - `archivos:` `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: Implementa `compareTrackQuality`, `scoreTrackCandidate` y `selectBestTrackMatch` con similitud híbrida (Levenshtein + Dice sobre tokens), penalización obligatoria para variantes junk, penalización condicional para variantes no-estudio, pisos mínimos por campo, rechazo limpio (`null`) por baja confianza y desempate determinista por calidad de metadatos, cubriendo candidatos compatibles con Deezer e iTunes.

- [x] **T3 — Deduplicación por ISRC y `artist::title` y exportación en barrel de `catalog`**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.spec.ts`, `src/catalog/index.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Implementa `deduplicateTracks` en `src/catalog/track-matcher.ts` unificando duplicados por `isrc` normalizado y por clave fallback `artist::title` (incluyendo distinto ISRC entre original/remaster, pares con/sin ISRC y casos puente) preservando un único ganador por prioridad de calidad sin mutar la entrada, añade sus pruebas unitarias y re-exporta toda la API pública en `src/catalog/index.ts`.

- [x] **T4 — Cierre de hallazgos de auditoría (#1, #2, #3) y observación de T1**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/track-normalizer.ts`, `src/catalog/track-normalizer.spec.ts`, `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: (1) En `track-matcher.ts`, evita falsos positivos de artista con tokens extra (`Queen` vs `Queen Latifah`, `Prince` vs `Prince Royce`) exigiendo un piso/penalización más estricto en `artistScore` y añade sus tests. (2) En `track-normalizer.ts`, incluye las variantes condicionales (`live`, `acoustic`, `remix`, `instrumental`, `sped_up`, `slowed`) en `buildTrackFallbackKey` (`artist::title::<variantes>`) para no fusionar estudio con live/remix al deduplicar (manteniendo remasters benignos en la misma clave). (3) En `stripCredits`, protege bloques `(With ...)` en títulos legítimos (ej. `Stay (With Me)`, `(With Or Without You)`) quitando `with` solo en artistas o créditos finales no ambiguos, con tests de falso positivo. (4) En `EDITION`, tolera modificadores opcionales (`digital`, `version`, `edition`) con test.

- [x] **T5 — Corrección posterior al merge: falsos rechazos y falsos positivos del matcher**
  - `cubre:` CA-1, CA-2, CA-3, CA-4
  - `archivos:` `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.types.ts`, `src/catalog/track-normalizer.ts`, `src/catalog/track-normalizer.spec.ts`, `src/catalog/track-matcher-regressions.spec.ts`
  - `complejidad:` media
  - Qué cambia y por qué: T4 rechazaba artistas con banda o colaboradores (`Bob Marley` / `Bob Marley & The Wailers`). Se comparan integrantes completos, se exige más similitud de título y de artista, se distinguen partes, se reconocen variantes en español/portugués y `demo`, y se preservan letras no latinas, títulos de símbolos y álbumes homónimos.
