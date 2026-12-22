# Design — 002-track-matcher

## Contexto heredado (decisiones previas y arquitectura)

Este contexto proviene de `docs/architecture.md`, `specs/001-deezer-client/` y validaciones previas en vivo:

- `DeezerClient.searchTracks` (`src/catalog/deezer.client.ts`) realiza búsquedas planas `GET /search?q=<artist> <title>&limit=3` porque la sintaxis entrecomillada falla con 0 resultados para artistas como `alt-J`. Por eso Deezer puede devolver covers, karaokes, versiones en vivo o remasters mezclados entre los primeros resultados.
- `DeezerTrack` (`src/catalog/deezer.types.ts`) ya expone `deezerTrackId`, `isrc: string | null`, `title`, `artist`, `album`, `durationSec`, `rank`, `explicit`, `previewUrl: string | null`, `coverUrl: string | null` y `externalUrl`.
- El cliente futuro de iTunes (`#8`, `src/catalog/itunes.client.ts`) reutilizará `selectBestTrackMatch` antes de aceptar metadatos de fallback; los candidatos de iTunes no tienen `isrc` ni `rank`, por lo que `TrackMatchCandidate` debe aceptarlos opcionalmente.
- `CatalogService` (`#9`, `src/catalog/catalog.service.ts`) deduplicará la lista final de tracks resueltos (donde el campo de popularidad puede llamarse `rank` o `popularityRank`).
- Por ToS de Deezer/iTunes y el futuro refresco on-demand de previews firmados (`hdnea=exp=...`) vía `deezerTrackId`, nunca se deben mezclar campos provenientes de dos tracks con distinto ID al resolver duplicados.

## Decisiones de diseño

- **Funciones puras y deterministas sin DI de NestJS:** el matcher no tiene I/O, estado mutable ni configuración externa. Exportar funciones puras facilita su uso directo desde `ItunesClient` (`#8`), `CatalogService` (`#9`) y tests unitarios sin boilerplate de NestJS.
- **Sin dependencias npm adicionales:** la normalización Unicode (`String.prototype.normalize('NFKD')` + expresiones regulares Unicode `/u`) y la similitud híbrida (Levenshtein normalizado + Dice sobre tokens) son compactas, rápidas y 100% deterministas en TypeScript estricto.
- **Deduplicación combinada por ISRC y por `artist::title` (decisión confirmada):** dos tracks se consideran duplicados si comparten el mismo `isrc` normalizado **o** la misma clave fallback `artist::title` normalizada. Esto impide que entren dos versiones del mismo tema en una playlist (por ejemplo, versión original + `2011 Remaster` con distinto ISRC, o un duplicado con ISRC y otro con `isrc: null`).
- **Ganador único por calidad sin mezclar campos (decisión confirmada):** cuando dos o más tracks colisionan, sobrevive exactamente un único objeto track ganador, elegido por orden lexicográfico estricto:
  1. `previewUrl` no vacío (`string` con texto tras `trim()`)
  2. `coverUrl` no vacío
  3. `isrc` normalizado no nulo
  4. `album` no vacío
  5. mayor popularidad efectiva (`sanitizeRank(track.rank ?? track.popularityRank)`)
  6. orden original (el primero visto gana en empate total)
  El mismo comparador (`compareTrackQuality`) se usa para desempatar candidatos con el mismo score en `selectBestTrackMatch`, priorizando automáticamente candidatos con preview y portada para reducir llamadas de fallback a iTunes.
- **Política asimétrica de variantes (decisión confirmada):**
  - **Variantes junk** (`karaoke`, `tribute`, `cover`, `lullaby`, `eight_bit`): se penalizan **siempre** (`-0.60`) y bloquean el match (`matched: false`), incluso si aparecen en `artist` o `album` (ej. `artist: "Queen Tribute Band"`, `album: "Karaoke Hits"`).
  - **Variantes condicionales** (`live`, `acoustic`, `remix`, `instrumental`, `sped_up`, `slowed`, `demo`; `live` y `acoustic` también en español y portugués: `en vivo`, `ao vivo`, `en directo`, `(directo)`, `acústico/a`; `en vivo`, `ao vivo`, `en directo` y `mtv unplugged` también sin delimitar al final del título): se evalúan sobre el título; se penalizan (`-0.30`) **solo si la propuesta no solicita esa variante**. Si la propuesta sí pide una variante condicional (ej. `"Layla (Acoustic)"` o `"About a Girl (MTV Unplugged)"`), esa variante no se penaliza y los candidatos que carezcan de la variante solicitada reciben una penalización leve (`-0.10`) para que la versión pedida gane sobre la de estudio.
- **Detección contextual para evitar falsos positivos:**
  - `feat.` / `ft.` / `featuring` se eliminan tanto entre paréntesis/corchetes como en línea hasta el final; `with ...` solo se elimina dentro de paréntesis/corchetes (preservando artistas como `Sleeping With Sirens`).
  - `cover`, `tribute`, `lullaby` y las variantes condicionales (`live`, `acoustic`, `remix`, `instrumental`, `sped_up`, `slowed`) en `title` se detectan como etiquetas de variante (entre paréntesis/corchetes, tras guion o en frases explícitas de variante como `live at ...`, `mtv unplugged`, `cover version`, `piano cover`, `tribute to ...`, `lullaby version`, `club mix`, `sped up`, `slowed + reverb`), evitando falsos positivos en títulos legítimos como `Live Forever`, `Under Cover of Darkness` o `Tribute`.
  - **Guardrail de no-vaciado:** si eliminar prefijos (`The `) o etiquetas de edición/variante dejara el artista o título vacío, se conserva la forma base normalizada (`normalizeTrackText`).

## Contratos e interfaces

### Módulos y archivos

- `src/catalog/track-matcher.types.ts` — Constantes de umbrales/variantes y tipos públicos del matcher.
- `src/catalog/track-normalizer.ts` — Normalización de texto/artista/título/ISRC, clave fallback `artist::title` y extracción de variantes.
- `src/catalog/track-matcher.ts` — Similitud determinista, `compareTrackQuality`, `scoreTrackCandidate`, `selectBestTrackMatch` y `deduplicateTracks`.
- `src/catalog/index.ts` — Re-exporta la API pública de `track-matcher.types.ts`, `track-normalizer.ts` y `track-matcher.ts` junto a las exportaciones existentes de Deezer.

### Tipos y constantes (`src/catalog/track-matcher.types.ts`)

```ts
export const DEFAULT_MIN_MATCH_SCORE = 0.75;
export const DEFAULT_MIN_ARTIST_SCORE = 0.75;
export const DEFAULT_MIN_TITLE_SCORE = 0.85;

export const JUNK_VARIANT_TAGS = [
  'karaoke',
  'tribute',
  'cover',
  'lullaby',
  'eight_bit',
] as const;

export type JunkVariantTag = (typeof JUNK_VARIANT_TAGS)[number];

export const CONDITIONAL_VARIANT_TAGS = [
  'live',
  'acoustic',
  'remix',
  'instrumental',
  'sped_up',
  'slowed',
  'demo',
] as const;

export type ConditionalVariantTag = (typeof CONDITIONAL_VARIANT_TAGS)[number];
export type TrackVariantTag = JunkVariantTag | ConditionalVariantTag;

export interface ExtractedTrackVariants {
  junk: readonly JunkVariantTag[];
  conditional: readonly ConditionalVariantTag[];
}

export interface TrackProposal {
  artist: string;
  title: string;
}

export interface TrackMatchCandidate {
  artist: string;
  title: string;
  album?: string;
  durationSec?: number;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
  isrc?: string | null;
}

export interface TrackMatchOptions {
  /** Umbral mínimo de puntuación combinada [0..1] (default: 0.75). */
  minScore?: number;
  /** Piso mínimo de similitud de artista [0..1] (default: 0.75). */
  minArtistScore?: number;
  /** Piso mínimo de similitud de título [0..1] (default: 0.85). */
  minTitleScore?: number;
}

export interface TrackScoreBreakdown {
  artistScore: number;
  titleScore: number;
  penalty: number;
  score: number;
  matched: boolean;
  junkVariants: readonly JunkVariantTag[];
  unexpectedVariants: readonly ConditionalVariantTag[];
  missingRequestedVariants: readonly ConditionalVariantTag[];
}

export interface TrackMatchResult<T extends TrackMatchCandidate> {
  candidate: T;
  index: number;
  breakdown: TrackScoreBreakdown;
}

export interface DeduplicableTrack {
  isrc: string | null;
  artist: string;
  title: string;
  album?: string;
  rank?: number;
  popularityRank?: number;
  previewUrl?: string | null;
  coverUrl?: string | null;
}
```

### Firmas de normalización (`src/catalog/track-normalizer.ts`)

```ts
export function normalizeTrackText(value: string): string;
export function normalizeArtist(artist: string): string;
export function normalizeTitle(title: string): string;
export function normalizeCoreTitle(title: string): string;
export function splitArtistMembers(artist: string): string[];
export function isTitleSegment(title: string): boolean;
export function normalizeIsrc(isrc: string | null | undefined): string | null;
export function buildTrackFallbackKey(artist: string, title: string): string | null;
export function extractTrackVariants(input: {
  title: string;
  artist?: string;
  album?: string;
}): ExtractedTrackVariants;
```

Contrato de comportamiento de normalización:
- `normalizeTrackText`: pliega letras latinas no descomponibles (`ø→o`, `æ→ae`, `œ→oe`, `ß→ss`, `ł→l`, `đ→d`, `ð→d`, `þ→th`), aplica `NFKD` eliminando marcas combinadas solo sobre letras latinas y griegas (en otros alfabetos distinguen letras: `が`/`か`, `й`/`и`), convierte a minúsculas, reemplaza `&` y `\s+\+\s+` por ` and `, elimina apóstrofes (`'`, `’`, `` ` ``, `´`) sin insertar espacio, sustituye puntuación restante (`/[^\p{L}\p{M}\p{N}]+/gu`) por espacio, colapsa espacios múltiples y aplica `trim()`.
- `normalizeArtist`: elimina créditos de colaboración (`(feat. ...)`, `[ft. ...]`, `(featuring ...)`, `(with ...)`, y formas inline `feat.`/`ft.`/`featuring ...`), normaliza con `normalizeTrackText` y elimina prefijo inicial `the ` solo si queda texto no vacío después; si quedase vacío, cae a `normalizeTrackText(artist)`.
- `normalizeTitle`: elimina créditos de colaboración (`feat.`, `ft.`, `featuring`, `(with ...)`), etiquetas benignas de edición (`remaster(ed)`, años con remaster, `radio edit`, `album version`, `single version`, `original mix/version`, `deluxe`, `bonus track`, `explicit`, `clean`, `mono`, `stereo`, `lp version`, `edit`) y bloques de variante entre paréntesis/corchetes o tras separador de guion (`live`, `unplugged`, `acoustic`, `remix`, `club/extended/vip mix`, `instrumental`, `sped up`, `slowed`, `karaoke`, `cover`, `tribute`, `lullaby`, `8-bit`), normaliza con `normalizeTrackText`; si quedase vacío, cae a `normalizeTrackText(title)`. Unifica la notación de partes (`Pt. II` → `part 2`) y quita el remaster sin delimitador (`Remasterizado 2007`).
- `normalizeCoreTitle`: título sin bloques delimitados, número de parte ni `the` inicial; conserva frases como `(With Me)`.
- `splitArtistMembers`: separa el crédito por `&`, `+`, `,`, `and` y `x` en nombres completos normalizados.
- `normalizeIsrc`: elimina espacios y guiones, convierte a mayúsculas y devuelve `null` si queda vacío o si el input es `null`/`undefined`.
- `buildTrackFallbackKey`: calcula `artistKey = normalizeArtist(artist)` y `titleKey = normalizeTitle(title)`; si cualquiera está vacío devuelve `null`; si ambos tienen contenido devuelve `` `${artistKey}::${titleKey}` `` seguido de `::<variante>` por cada variante condicional del título, para no fusionar estudio con live/remix/demo.
- `extractTrackVariants`: devuelve listas sin duplicados (en orden estable) de `junk` y `conditional`:
  - `junk`: inspecciona `title`, `artist` y `album`, salvo álbum homónimo de la canción (`Lullaby`, `Lullaby - Single`) (aplicando detección contextual en `title` para `cover`, `tribute` y `lullaby` para evitar falsos positivos en títulos legítimos).
  - `conditional`: inspecciona `title` (paréntesis, corchetes, sufijos tras `-`/`–`/`—` y frases explícitas de variante).

### Firmas del matcher y deduplicador (`src/catalog/track-matcher.ts`)

```ts
export function compareTrackQuality(
  a: TrackMatchCandidate,
  b: TrackMatchCandidate,
): number;

export function scoreTrackCandidate(
  proposal: TrackProposal,
  candidate: TrackMatchCandidate,
  options?: TrackMatchOptions,
): TrackScoreBreakdown;

export function selectBestTrackMatch<T extends TrackMatchCandidate>(
  proposal: TrackProposal,
  candidates: readonly T[],
  options?: TrackMatchOptions,
): TrackMatchResult<T> | null;

export function deduplicateTracks<T extends DeduplicableTrack>(
  tracks: readonly T[],
): T[];
```

Contrato de comportamiento de scoring, selección y deduplicación:
- **Similitud por campo (`[0, 1]`):** combina similitud de caracteres (Levenshtein normalizado sobre forma normalizada y forma sin espacios para diferencias tipo `alt-J` vs `altJ`) y similitud de tokens (coeficiente Dice `2|A∩B|/(|A|+|B|)`), tomando el máximo entre ambas métricas normalizadas; devuelve `1` en igualdad exacta y `0` si algún lado está vacío. Los nombres de solo símbolos (`÷`, `!!!`) se comparan tal cual.
- **Artista:** si un nombre está contenido en otro sin separador (`Queen` / `Queen Latifah`), Dice se pondera por cobertura. Si los integrantes de un crédito están todos en el otro (`Bob Marley` / `Bob Marley & The Wailers`), `artistScore` es al menos `0.9`. Trade-off aceptado: `Simon` también coincide con `Simon & Garfunkel`, y el título exigente es lo que evita el falso positivo.
- **Título:** números de parte o números del título base presentes en ambos y distintos dan `0`, igual que un segmento (`(Reprise)`, `(Interlude)`, `(Commentary)`) presente en un solo lado. Si el título base coincide (`Hey Jude - 2015 Mix`), `titleScore` es al menos `0.85`. El resto necesita `0.85` de similitud, para no aceptar otra canción del mismo artista.
- **Puntuación combinada y penalizaciones (`scoreTrackCandidate`):**
  - `baseScore = 0.45 * artistScore + 0.55 * titleScore`.
  - Si el candidato tiene al menos una variante `junk`: añade penalización `0.60`.
  - Si el candidato tiene al menos una variante condicional no solicitada por `proposal` (`unexpectedVariants.length > 0`): añade penalización `0.30`.
  - Si `proposal` solicita una variante condicional ausente en el candidato (`missingRequestedVariants.length > 0`): añade penalización `0.10`.
  - `score = clamp(baseScore - penalty, 0, 1)` (con `score = 0` si la propuesta tiene artista o título vacío tras normalizar).
  - `matched = artistScore >= minArtistScore && titleScore >= minTitleScore && score >= minScore && junkVariants.length === 0`.
- **Selección (`selectBestTrackMatch`):**
  - Evalúa todos los candidatos y filtra los que tienen `breakdown.matched === true`.
  - Si ninguno cumple, devuelve `null`.
  - Elige el candidato con mayor `breakdown.score`; en caso de empate (diferencia `<= 1e-9`), desempata usando `compareTrackQuality(candidate, best)` y, si persiste el empate, conserva el de menor `index` (orden original).
- **Calidad (`compareTrackQuality`):** devuelve positivo si `a` es mejor que `b`, negativo si `b` es mejor, `0` si empatan, evaluando en orden estricto:
  1. `hasNonEmptyString(previewUrl)`
  2. `hasNonEmptyString(coverUrl)`
  3. `normalizeIsrc(isrc) !== null`
  4. `hasNonEmptyString(album)`
  5. `effectiveRank` (`rank ?? popularityRank ?? 0`, sanitizando no finitos/negativos a `0`)
- **Deduplicación (`deduplicateTracks`):**
  - No muta el arreglo de entrada ni los objetos track.
  - Mantiene índices separados por `isrc` normalizado y por `buildTrackFallbackKey(artist, title)` apuntando a slots ordenados por primera aparición.
  - Cuando un track colisiona con un slot existente (por `isrc`, por fallback key, o enlazando dos slots distintos en un caso puente), elige un único ganador mediante `compareTrackQuality` (solo reemplaza si el entrante es estrictamente mejor `> 0`, preservando el primero en empate) y consolida las referencias en el slot más temprano.
  - Conserva el orden relativo de primera aparición de cada canción única.

### Códigos de error

- Ninguno: todas las funciones de `track-normalizer.ts` y `track-matcher.ts` son puras y totales; no lanzan excepciones de dominio ante inputs vacíos, malformados o sin coincidencia (`null` o `[]` según la firma).

## Pruebas

- **Unitarios (`src/catalog/track-normalizer.spec.ts`):** cubre CA-1 y parte de CA-4:
  - Acentos y diacríticos (`Sigur Rós` / `Hoppípolla`, `Björk`, `Röyksopp`, `MØ`, `Motörhead`, `Café Tacvba`, `ß`, `æ`, `œ`, `ł`), scripts no latinos (`宇多田ヒカル`, `Кино`), puntuación (`alt-J`, `AC/DC`, `Don't`, `Don’t`, `Simon & Garfunkel` vs `Simon and Garfunkel`, `Florence + The Machine`).
  - Variaciones de `feat.` / `ft.` / `featuring` / `(with ...)` tanto en artista como en título, y preservación de `Sleeping With Sirens`.
  - Prefijo `The` en artistas (`The Beatles` → `beatles`, `The The` no queda vacío).
  - Etiquetas benignas en títulos (`(2011 Remaster)`, `- Remastered 2009`, `(Radio Edit)`, `(Album Version)`, `(Deluxe Edition)`, `(Explicit)`, `(Clean)`).
  - Extracción de variantes junk (`karaoke`, `tribute`, `cover`, `lullaby`, `8-bit`, `made famous by`, `in the style of`) en `title`, `artist` y `album`, y ausencia de falsos positivos (`Under Cover of Darkness`, `Undercover Martyn`, `Tribute` de Tenacious D).
  - Extracción de variantes condicionales (`live`, `MTV Unplugged`, `acoustic`, `remix`, `instrumental`, `sped up`, `nightcore`, `slowed + reverb`) y ausencia de falsos positivos (`Live Forever`, `Live and Let Die`).
  - `normalizeIsrc` (guiones, espacios, minúsculas, vacío, `null`/`undefined`) y `buildTrackFallbackKey` (clave estándar y `null` cuando falta artista o título).
- **Unitarios (`src/catalog/track-matcher.spec.ts`):** cubre CA-2, CA-3 y CA-4:
  - Selección de versión de estudio (y remaster benigno) sobre candidatos `karaoke`, `cover`, `tribute`, `lullaby`, `8-bit` y `live`/`remix`/`instrumental`/`acoustic`/`sped up`/`slowed` no solicitados.
  - Propuestas con variante condicional explícita (`Layla (Acoustic)`, `About a Girl (MTV Unplugged)`, `Blinding Lights (Remix)`) seleccionando la variante pedida por encima de estudio.
  - Variantes junk penalizadas y rechazadas siempre, incluso si la propuesta incluye la palabra o el candidato comparte artista/título.
  - Rechazo limpio (`null`) por debajo de `minScore`, `minArtistScore` (mismo título, distinto artista) o `minTitleScore` (mismo artista, distinta canción), así como propuesta vacía, candidatos vacíos y `options` personalizados/inválidos.
  - Compatibilidad estructural con `DeezerTrack` y con candidatos mínimos tipo iTunes (sin `isrc` ni `rank`).
  - Desempate por calidad en `selectBestTrackMatch` y pruebas directas de `compareTrackQuality` verificando cada nivel de prioridad (`previewUrl` > `coverUrl` > `isrc` > `album` > `rank`/`popularityRank` > empate `0`).
  - `deduplicateTracks`: duplicados por mismo ISRC (con distinto casing/guiones), duplicados por distinto ISRC con mismo `artist::title` (original vs remaster), par con ISRC + sin ISRC, caso puente transitivo, tracks sin ISRC ni clave válida, inmutabilidad de entrada, preservación del orden de primera aparición y ganador único sin mezclar campos entre IDs.
  - Verificación de re-exportación pública desde `src/catalog/index.ts`.
- **E2E (`test/*.e2e-spec.ts`):** no aplica en esta feature (módulo puro de catálogo sin endpoints HTTP).
- **Mocks / Fakes:** ninguno necesario (100% funciones puras con fixtures tipados en memoria). **Nunca** realizar llamadas reales a Deezer, iTunes o Gemini.
