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

- [ ] **T3 — Deduplicación por ISRC y `artist::title` y exportación en barrel de `catalog`**
  - `cubre:` CA-3, CA-4
  - `archivos:` `src/catalog/track-matcher.ts`, `src/catalog/track-matcher.spec.ts`, `src/catalog/index.ts`
  - `complejidad:` baja
  - Qué cambia y por qué: Implementa `deduplicateTracks` en `src/catalog/track-matcher.ts` unificando duplicados por `isrc` normalizado y por clave fallback `artist::title` (incluyendo distinto ISRC entre original/remaster, pares con/sin ISRC y casos puente) preservando un único ganador por prioridad de calidad sin mutar la entrada, añade sus pruebas unitarias y re-exporta toda la API pública en `src/catalog/index.ts`.
