# Design — 006-agent-state-schemas

## Contexto heredado (decisiones previas y arquitectura)

Este contexto proviene de `AGENTS.md`, `docs/architecture.md`, Fase 1 (`specs/001`–`005`), los issues de la Fase 2 (`#10`, `#67`, `#11`, `#12`, `#13`, `#68`, `#69`, `#14`, `#22`), Engram y la documentación vigente de `@langchain/langgraph` y Zod v4, y debe respetarse en la implementación (el implementador no tiene acceso a Engram):

- **Stack y TypeScript estricto (`tsconfig.json`, `package.json`):** Node.js 22+, NestJS v11 CommonJS (`module: "commonjs"`), TypeScript `strict: true` + `noUncheckedIndexedAccess: true` + `noImplicitOverride: true`, alias `@/* → src/*`, Vitest v4 con SWC y `zod ^4.6.7`. Nunca leer `process.env` fuera de `src/config/`. Nunca editar `pnpm-lock.yaml` a mano (usar `pnpm add`).
- **Zod v4 (`^4.6.7`) y compatibilidad con JSON Schema:**
  - En Zod v4, `z.strictObject({...})` reemplaza al legado `z.object({...}).strict()`, rechaza llaves desconocidas en runtime y emite `additionalProperties: false` en `z.toJSONSchema()`.
  - `z.transform()` lanza error en `z.toJSONSchema()` (`"Transforms cannot be represented in JSON Schema"`), lo cual rompería `withStructuredOutput` de `@langchain/google-genai` en `#67`. En cambio, `z.string().trim().min(1).max(N)` usa un check de tipo `overwrite` que **sí** es representable en `z.toJSONSchema()` y recorta antes de evaluar `.min(1)` y `.max(N)`.
  - Por ello, los esquemas Zod exportados **no** deben contener `.transform()`; la normalización `null → undefined` (y arreglos opcionales vacíos → `undefined`) ocurre exclusivamente en las funciones `parse*`.
- **Contratos reutilizados de Fase 1 (`src/catalog/`):**
  - `CatalogTrackProposal` (`{ artist: string; title: string; reason?: string }`), `ResolvedCatalogTrack`, `UnresolvedCatalogProposal`, `CatalogAttribution`, `DEEZER_ATTRIBUTION`, `ITUNES_ATTRIBUTION` (`src/catalog/catalog.types.ts`).
  - `deduplicateTracks` (`src/catalog/track-matcher.ts`) y `buildTrackFallbackKey` (`src/catalog/track-normalizer.ts`), ambos re-exportados desde `@/catalog`. `deduplicateTracks` deduplica sin mutar por `isrc` normalizado y clave fallback `artist::title` (conservando variantes condicionales como `En Vivo` vs estudio) y desempata por calidad (`previewUrl` > `coverUrl` > `isrc` > `album` > `popularityRank` > orden original).
- **Contratos consumidos por los siguientes issues de Fase 2:**
  - `#67` (`LlmProvider`): pide la salida estructurada, entrega el payload crudo a `parse*` y traduce errores de validación (`AgentSchemaError` / fallo de parseo) a `DomainException('LLM_UNAVAILABLE', ...)`.
  - `#11` (`plan_and_propose`): escribe `title`, `moodSummary`, `constraints`, `pendingProposals`, `proposedTracks` y `{ metrics: { llmCallsDelta: 1 } }`.
  - `#12` (`resolve_catalog`): lee `pendingProposals` y `constraints.allowExplicit`, llama a `CatalogService.resolveBatch`, y escribe `resolvedTracks`, `unresolvedProposals`, `attribution` y `{ metrics: { fallbackUsedDelta: result.stats.fallbackUsedCount } }`.
  - `#13` y `#68` (`validate_and_fit`): leen `resolvedTracks` y `constraints`, aplican filtro estricto sobre `explicit`, ajuste por duración (`±5%`), cantidad exacta o rango `10–15` y balance de popularidad, y sobrescriben `validatedTracks`, `rejectedTracks` y `gapReport`.
  - `#14` (`fill_gaps` + arista condicional): lee `validatedTracks`, `rejectedTracks`, `unresolvedProposals`, `proposedTracks`, `gapReport` y `retryCount`; solo reintenta si `!gapReport.satisfied && retryCount < MAX_LLM_RETRIES` (`1`); escribe el nuevo lote en `pendingProposals` y `proposedTracks`, incrementa `retryCount` y registra `{ metrics: { llmCallsDelta: 1 } }`.
  - `#22` (`assemble_response`): ensambla el contrato v1.0.0 (`AssembledPlaylist`) con `title`, `moodSummary`, `coverCollageUrls`, `totalDurationSec`, `trackCount`, `constraintsApplied`, `attribution`, `metrics` (`llmCalls`, `retryCount`, `resolvedCount`, `fallbackUsedCount`, `latencyMs`) y `tracks[]`, y lo guarda en `finalPlaylist`.
- **Dependencia `@langchain/langgraph`:** todavía no está en `package.json`. Se instala en T2 mediante `pnpm add @langchain/langgraph` (si pnpm reporta `@langchain/core` como peer dependency faltante, instalar ambos con `pnpm add`). `@langchain/google-genai` se difiere explícitamente a `#67`.

## Decisiones de diseño

- **Esquemas Zod crudos sin `.transform()` + helpers `parse*` normalizadores (decisión confirmada):**
  - Los esquemas exportados (`parsedConstraintsSchema`, `proposedTrackSchema`, `planAndProposeOutputSchema`, `fillGapsOutputSchema`) usan `z.strictObject(...)`, `z.string().trim().min(1).max(...)` y `.nullable().optional()` en campos opcionales, sin ningún `.transform()`.
  - Los helpers `parseParsedConstraints`, `parsePlanAndProposeOutput` y `parseFillGapsOutput` ejecutan `.safeParse()`, convierten los fallos en `AgentSchemaError` con `issues` accionables, y normalizan `null` (y arreglos vacíos en `seedArtists`/`excludedArtists`) a `undefined` en los tipos de dominio (`ParsedConstraints`, `PlanAndProposeOutput`, `FillGapsOutput`).
  - Antes de validar, los `parse*` corrigen defectos menores del LLM (#79): quitan llaves desconocidas, recortan textos de presentación, descartan elementos inválidos y ajustan los objetivos al rango. Los esquemas exportados siguen estrictos.
  - **Para `#67`:** la tolerancia solo se aplica si el payload crudo llega a `parse*`. Si `withStructuredOutput` recibe el esquema Zod y valida por su cuenta, falla antes; hay que pasarle el JSON Schema (`z.toJSONSchema()`) o parsear el texto crudo.
  - *Por qué:* Garantiza compatibilidad directa con `z.toJSONSchema()` y `withStructuredOutput` de Gemini en `#67`, absorbe el comportamiento real de Gemini de emitir `null` o `[]` en campos opcionales, y entrega tipos limpios sin `| null` a todos los nodos deterministas del grafo.
- **Coexistencia de `targetDurationSec` y `targetTrackCount` + límites acotados (decisión confirmada):**
  - El esquema permite que ambos campos vengan definidos a la vez (sin regla de exclusión mutua en Zod) porque `validate_and_fit` (`#13`/`#68`) centraliza las reglas de negocio de prioridad: la cantidad es exacta y la duración se acerca lo más posible.
  - Rangos validados: `targetDurationSec` entero `180..14400` (3 min a 4 h), `targetTrackCount` entero `1..50`, `proposedTracks` `1..75` (cubre 50 tracks + 40% de colchón = 70 con margen), `moodTags` `1..8`, `seedArtists` máx. `10`, `excludedArtists` máx. `10`.
- **Estado completo `PlaylistGraphState` desde `#10` con `Annotation.Root` (decisión confirmada):**
  - Se modelan desde esta spec los 15 canales necesarios para los 5 nodos de la Fase 2 para estabilizar el contrato y evitar cambios disruptivos en cada PR posterior (`#11`–`#22`).
  - Separación explícita entre `pendingProposals` (sobrescribe el lote actual para que `resolve_catalog` en el retry **no** vuelva a consultar Deezer/iTunes por pistas del pase 1) y `proposedTracks` (acumula y deduplica el histórico completo de propuestas entre pases).
- **Reducers puros, tipados e inmutables (`Annotation<Value, Update>`):**
  - Cada reducer no trivial se implementa y exporta como función pura en `src/agent/state.ts` para probarlo en aislamiento y dentro de un `StateGraph` real.
  - `resolvedTracks` reutiliza `deduplicateTracks` de `@/catalog` para garantizar exactamente las mismas reglas de identidad (ISRC normalizado + clave fallback `artist::title` + preservación de variantes condicionales) que `CatalogService`.
  - `metrics` usa `Annotation<PlaylistGraphMetrics, PlaylistGraphMetricsUpdate>` con campos `*Delta` (`llmCallsDelta`, `fallbackUsedDelta`) para impedir por sistema de tipos el doble conteo accidental entre pases.
  - `retryCount` usa un reducer monótono (`Math.max`) sobre enteros no negativos para aceptar `{ retryCount: state.retryCount + 1 }` (o `{ retryCount: 1 }` desde `0`) y garantizar que nunca retroceda ni se corrompa con negativos/`NaN`, protegiendo el límite de 1 reintento del free tier de Gemini.

## Contratos e interfaces

### Módulos y archivos

- `src/agent/schemas.ts` — Constantes de negocio/validación, tipos de restricciones y salidas LLM, esquemas Zod v4 estrictos, `AgentSchemaError` y helpers `parse*` / `formatAgentSchemaIssues`.
- `src/agent/state.ts` — Interfaces de estado (`PlaylistGapReport`, `PlaylistGraphMetrics`, `PlaylistGraphMetricsUpdate`, `PlaylistResponseMetrics`, `AssembledPlaylist`), funciones reducer puras exportadas, `PlaylistGraphState = Annotation.Root(...)`, y tipos inferidos `PlaylistGraphStateType` y `PlaylistGraphUpdateType`.
- `src/agent/index.ts` — Barrel que re-exporta toda la API pública de `./schemas` y `./state`.
- `package.json` y `pnpm-lock.yaml` — Incorporación de `@langchain/langgraph` (y `@langchain/core` solo si es requerido como peer dependency) vía `pnpm add`.

### Constantes, esquemas y helpers (`src/agent/schemas.ts`)

```ts
import { z } from 'zod';

export const POPULARITY_BALANCES = ['hits', 'balanced', 'discovery'] as const;
export type PopularityBalance = (typeof POPULARITY_BALANCES)[number];

export const DEFAULT_MIN_TRACKS = 10;
export const DEFAULT_MAX_TRACKS = 15;
export const DURATION_TOLERANCE_RATIO = 0.05;
export const MAX_LLM_RETRIES = 1;

export const MIN_TARGET_DURATION_SEC = 180;
export const MAX_TARGET_DURATION_SEC = 14_400;
export const MIN_TARGET_TRACK_COUNT = 1;
export const MAX_TARGET_TRACK_COUNT = 50;
export const MIN_PROPOSED_TRACKS = 1;
export const MAX_PROPOSED_TRACKS = 75;
export const MIN_MOOD_TAGS = 1;
export const MAX_MOOD_TAGS = 8;
export const MAX_SEED_ARTISTS = 10;
export const MAX_EXCLUDED_ARTISTS = 10;

export const MAX_PLAYLIST_TITLE_LENGTH = 120;
export const MAX_MOOD_SUMMARY_LENGTH = 400;
export const MAX_TRACK_REASON_LENGTH = 200;
export const MAX_ARTIST_NAME_LENGTH = 120;
export const MAX_TRACK_TITLE_LENGTH = 160;
export const MAX_MOOD_TAG_LENGTH = 40;

export type AgentSchemaName =
  | 'ParsedConstraints'
  | 'PlanAndProposeOutput'
  | 'FillGapsOutput';

export interface AgentSchemaIssue {
  path: string;
  message: string;
  code: string;
}

export class AgentSchemaError extends Error {
  readonly schemaName: AgentSchemaName;
  readonly issues: readonly AgentSchemaIssue[];

  constructor(
    schemaName: AgentSchemaName,
    issues: readonly AgentSchemaIssue[],
    options?: { cause?: unknown },
  );
}

export const popularityBalanceSchema = z.enum(POPULARITY_BALANCES);

export const parsedConstraintsSchema = z.strictObject({
  targetDurationSec: z
    .number()
    .int()
    .min(MIN_TARGET_DURATION_SEC)
    .max(MAX_TARGET_DURATION_SEC)
    .nullable()
    .optional(),
  targetTrackCount: z
    .number()
    .int()
    .min(MIN_TARGET_TRACK_COUNT)
    .max(MAX_TARGET_TRACK_COUNT)
    .nullable()
    .optional(),
  allowExplicit: z.boolean(),
  popularityBalance: popularityBalanceSchema,
  moodTags: z
    .array(z.string().trim().min(1).max(MAX_MOOD_TAG_LENGTH))
    .min(MIN_MOOD_TAGS)
    .max(MAX_MOOD_TAGS),
  seedArtists: z
    .array(z.string().trim().min(1).max(MAX_ARTIST_NAME_LENGTH))
    .max(MAX_SEED_ARTISTS)
    .nullable()
    .optional(),
  excludedArtists: z
    .array(z.string().trim().min(1).max(MAX_ARTIST_NAME_LENGTH))
    .max(MAX_EXCLUDED_ARTISTS)
    .nullable()
    .optional(),
});

export const proposedTrackSchema = z.strictObject({
  artist: z.string().trim().min(1).max(MAX_ARTIST_NAME_LENGTH),
  title: z.string().trim().min(1).max(MAX_TRACK_TITLE_LENGTH),
  reason: z.string().trim().min(1).max(MAX_TRACK_REASON_LENGTH),
});

export const planAndProposeOutputSchema = z.strictObject({
  title: z.string().trim().min(1).max(MAX_PLAYLIST_TITLE_LENGTH),
  moodSummary: z.string().trim().min(1).max(MAX_MOOD_SUMMARY_LENGTH),
  constraints: parsedConstraintsSchema,
  proposedTracks: z
    .array(proposedTrackSchema)
    .min(MIN_PROPOSED_TRACKS)
    .max(MAX_PROPOSED_TRACKS),
});

export const fillGapsOutputSchema = z.strictObject({
  proposedTracks: z
    .array(proposedTrackSchema)
    .min(MIN_PROPOSED_TRACKS)
    .max(MAX_PROPOSED_TRACKS),
});

export type RawParsedConstraints = z.infer<typeof parsedConstraintsSchema>;
export type RawPlanAndProposeOutput = z.infer<typeof planAndProposeOutputSchema>;
export type RawFillGapsOutput = z.infer<typeof fillGapsOutputSchema>;

export interface ParsedConstraints {
  targetDurationSec?: number;
  targetTrackCount?: number;
  allowExplicit: boolean;
  popularityBalance: PopularityBalance;
  moodTags: string[];
  seedArtists?: string[];
  excludedArtists?: string[];
}

export interface ProposedTrack {
  artist: string;
  title: string;
  reason: string;
}

export interface PlanAndProposeOutput {
  title: string;
  moodSummary: string;
  constraints: ParsedConstraints;
  proposedTracks: ProposedTrack[];
}

export interface FillGapsOutput {
  proposedTracks: ProposedTrack[];
}

export function formatAgentSchemaIssues(error: z.ZodError): AgentSchemaIssue[];
export function parseParsedConstraints(payload: unknown): ParsedConstraints;
export function parsePlanAndProposeOutput(payload: unknown): PlanAndProposeOutput;
export function parseFillGapsOutput(payload: unknown): FillGapsOutput;
```

Contrato de comportamiento de `schemas.ts`:
- `formatAgentSchemaIssues(error)`: proyecta cada entrada de `error.issues` a `{ path: issue.path.length > 0 ? issue.path.map(String).join('.') : '$root', message: issue.message, code: issue.code }`.
- `AgentSchemaError`: establece `this.name = 'AgentSchemaError'`, almacena `schemaName` y una copia inmutable de `issues`, y formatea `message` como ``Invalid ${schemaName} payload:\n${issues.map((i) => `- ${i.path}: ${i.message}`).join('\n')}`` (pasando `options` a `super(message, options)` para preservar `cause`).
- Los tres `parse*` validan una copia corregida del payload, sin mutar el original (reglas en `requirements.md`, "Tolerancia a defectos menores"). Si ningún `moodTag` o ninguna canción es válida, conservan la lista original para que `issues` indique cada ruta.
- `parseParsedConstraints(payload)`: ejecuta `parsedConstraintsSchema.safeParse(...)`. Si falla, lanza `new AgentSchemaError('ParsedConstraints', formatAgentSchemaIssues(result.error), { cause: result.error })`. Si pasa, construye `ParsedConstraints` omitiendo `targetDurationSec` / `targetTrackCount` cuando son `null | undefined`, y omitiendo `seedArtists` / `excludedArtists` cuando son `null | undefined` o tienen longitud `0`.
- `parsePlanAndProposeOutput(payload)`: valida con `planAndProposeOutputSchema.safeParse(...)`, lanza `AgentSchemaError('PlanAndProposeOutput', ...)` si falla, y devuelve `PlanAndProposeOutput` con `constraints` normalizado mediante la misma regla.
- `parseFillGapsOutput(payload)`: valida con `fillGapsOutputSchema.safeParse(...)`, lanza `AgentSchemaError('FillGapsOutput', ...)` si falla, y devuelve `FillGapsOutput`.

### Estado del grafo y reducers (`src/agent/state.ts`)

```ts
import { Annotation } from '@langchain/langgraph';
import {
  DEEZER_ATTRIBUTION,
  type CatalogAttribution,
  type ResolvedCatalogTrack,
  type UnresolvedCatalogProposal,
} from '@/catalog';
import type { ParsedConstraints, ProposedTrack } from './schemas';

export interface PlaylistGapReport {
  satisfied: boolean;
  missingTracks: number;
  missingDurationSec: number;
  reason?: string;
}

export interface PlaylistGraphMetrics {
  llmCalls: number;
  fallbackUsedCount: number;
  startedAtMs: number;
}

export interface PlaylistGraphMetricsUpdate {
  llmCallsDelta?: number;
  fallbackUsedDelta?: number;
  startedAtMs?: number;
}

export interface PlaylistResponseMetrics {
  llmCalls: number;
  retryCount: number;
  resolvedCount: number;
  fallbackUsedCount: number;
  latencyMs: number;
}

export interface AssembledPlaylist {
  title: string;
  moodSummary: string;
  coverCollageUrls: string[];
  totalDurationSec: number;
  trackCount: number;
  constraintsApplied: ParsedConstraints;
  attribution: CatalogAttribution;
  metrics: PlaylistResponseMetrics;
  tracks: ResolvedCatalogTrack[];
}

export function mergeProposedTracks(
  left: readonly ProposedTrack[],
  right: readonly ProposedTrack[],
): ProposedTrack[];

export function mergeResolvedTracks(
  left: readonly ResolvedCatalogTrack[],
  right: readonly ResolvedCatalogTrack[],
): ResolvedCatalogTrack[];

export function mergeUnresolvedProposals(
  left: readonly UnresolvedCatalogProposal[],
  right: readonly UnresolvedCatalogProposal[],
): UnresolvedCatalogProposal[];

export function mergeCatalogAttribution(
  left: CatalogAttribution,
  right: CatalogAttribution,
): CatalogAttribution;

export function mergePlaylistMetrics(
  left: PlaylistGraphMetrics,
  right: PlaylistGraphMetricsUpdate,
): PlaylistGraphMetrics;

export function mergeRetryCount(left: number, right: number): number;

export const PlaylistGraphState = Annotation.Root({
  prompt: Annotation<string>({
    reducer: (_left, right) => right,
    default: () => '',
  }),
  title: Annotation<string>({
    reducer: (_left, right) => right,
    default: () => '',
  }),
  moodSummary: Annotation<string>({
    reducer: (_left, right) => right,
    default: () => '',
  }),
  constraints: Annotation<ParsedConstraints | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  pendingProposals: Annotation<ProposedTrack[]>({
    reducer: (_left, right) => [...right],
    default: () => [],
  }),
  proposedTracks: Annotation<ProposedTrack[]>({
    reducer: (left, right) => mergeProposedTracks(left, right),
    default: () => [],
  }),
  resolvedTracks: Annotation<ResolvedCatalogTrack[]>({
    reducer: (left, right) => mergeResolvedTracks(left, right),
    default: () => [],
  }),
  unresolvedProposals: Annotation<UnresolvedCatalogProposal[]>({
    reducer: (left, right) => mergeUnresolvedProposals(left, right),
    default: () => [],
  }),
  attribution: Annotation<CatalogAttribution>({
    reducer: (left, right) => mergeCatalogAttribution(left, right),
    default: () => ({
      providers: [],
      deezer: DEEZER_ATTRIBUTION,
    }),
  }),
  validatedTracks: Annotation<ResolvedCatalogTrack[]>({
    reducer: (_left, right) => [...right],
    default: () => [],
  }),
  rejectedTracks: Annotation<ResolvedCatalogTrack[]>({
    reducer: (_left, right) => [...right],
    default: () => [],
  }),
  gapReport: Annotation<PlaylistGapReport | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  retryCount: Annotation<number>({
    reducer: (left, right) => mergeRetryCount(left, right),
    default: () => 0,
  }),
  metrics: Annotation<PlaylistGraphMetrics, PlaylistGraphMetricsUpdate>({
    reducer: (left, right) => mergePlaylistMetrics(left, right),
    default: () => ({
      llmCalls: 0,
      fallbackUsedCount: 0,
      startedAtMs: 0,
    }),
  }),
  finalPlaylist: Annotation<AssembledPlaylist | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
});

export type PlaylistGraphStateType = typeof PlaylistGraphState.State;
export type PlaylistGraphUpdateType = typeof PlaylistGraphState.Update;
```

Contrato de comportamiento de los reducers de `state.ts`:
- `mergeProposedTracks(left, right)`: devuelve un arreglo nuevo sin mutar `left` ni `right`. Deduplica usando `buildTrackFallbackKey(track.artist, track.title)` (si la clave normalizada resulta vacía, usa `${track.artist.trim().toLowerCase()}::${track.title.trim().toLowerCase()}`), conservando la primera aparición y su orden.
- `mergeResolvedTracks(left, right)`: devuelve `deduplicateTracks([...left, ...right], { preferClean: true })` de `@/catalog`. El reducer no conoce `allowExplicit`, así que prefiere siempre la versión no explícita: si el pase 1 trae la explícita y el 2 la limpia, el filtro posterior no pierde la canción. Costo aceptado: con `allowExplicit: true`, una limpia sin preview ni portada también le gana a una explícita completa. Garantiza ausencia de duplicados por `isrc` normalizado y por `artist::title` (preservando variantes condicionales distintas como `En Vivo` vs estudio) y a igual nivel de limpieza selecciona el mejor candidato por calidad, sin mutar `left` ni `right`.
- `mergeUnresolvedProposals(left, right)`: devuelve un arreglo nuevo sin mutar `left` ni `right`. Deduplica conservando la primera aparición: si `proposal.artist.trim()` y `proposal.title.trim()` no están vacíos y `buildTrackFallbackKey` no está vacío, usa `buildTrackFallbackKey(proposal.artist, proposal.title)`; en caso contrario (ej. `invalid_proposal` con artista o título vacío), usa una clave con el motivo (`invalid::${artist}::${title}::${reason}`) para evitar colisiones espurias.
- `mergeCatalogAttribution(left, right)`: combina los proveedores sin perder ninguno entre pases:
  - `providers`: unión de los proveedores presentes en `left` o `right`, en el orden de `CATALOG_PROVIDERS`, sin agregar `'deezer'` si ningún lado lo incluye.
  - `deezer`: siempre `DEEZER_ATTRIBUTION`.
  - `itunes`: `right.itunes ?? left.itunes`; la propiedad se omite si ningún lado la trae.
- `mergePlaylistMetrics(left, right)`: sanitiza deltas no finitos o negativos a `0` (`Math.trunc`), acumula `llmCalls` y `fallbackUsedCount`, y actualiza `startedAtMs` únicamente si `right.startedAtMs` es un número finito `> 0` (conservando `left.startedAtMs` si se omite o es `<= 0` / no finito).
- `mergeRetryCount(left, right)`: sanitiza ambos a enteros finitos `>= 0` y retorna `Math.max(safeLeft, safeRight)`.

### Códigos de error

- `AgentSchemaError` (clase propia en `src/agent/schemas.ts`): error de validación estructurada con `schemaName`, `issues: readonly AgentSchemaIssue[]`, `message` legible y `cause` (`ZodError`). No es un `HttpException` directo; el proveedor LLM (`#67`) lo capturará y mapeará a `DomainException('LLM_UNAVAILABLE', ..., 503)` manteniendo la capa de esquemas desacoplada de HTTP/NestJS.
- No se modifican `ERROR_CODES` ni `HttpExceptionFilter`.

## Pruebas

### Fixtures realistas y pares positivos/opuestos obligatorios

Todas las pruebas deben ser 100% offline usando fixtures musicales realistas (ej. `Daft Punk - Instant Crush`, `Tame Impala - Let It Happen`, `Soda Stereo - De Música Ligera` y su versión `En Vivo`, `Kendrick Lamar - HUMBLE.` con ISRC `USUM71703085`, previews de Deezer `.mp3` e iTunes `.m4a`) cubriendo explícitamente **casos válidos y sus casos opuestos**:

1. **Esquemas Zod y helpers de parseo (`src/agent/schemas.spec.ts` — CA-2, CA-3, CA-4):**
   - **Válidos y normalización (CA-2, CA-3):**
     - `PlanAndProposeOutput` completo con `targetDurationSec` (`2700`), `allowExplicit: false`, `popularityBalance: 'balanced'`, `moodTags`, `seedArtists`, `excludedArtists` y múltiples `proposedTracks` con espacios laterales → recorta (`trim`) todas las cadenas y conserva los valores exactos.
     - Payload estilo Gemini con `targetDurationSec: null`, `targetTrackCount: null`, `seedArtists: null`, `excludedArtists: []` → pasa validación y `parsePlanAndProposeOutput` normaliza todos esos opcionales a `undefined` (comprobando `expect('seedArtists' in result.constraints).toBe(false)` o valor `undefined`, nunca `null`).
     - Payload con **ambos** `targetDurationSec` (`1800`) y `targetTrackCount` (`10`) definidos → aceptado y conservado en `ParsedConstraints`.
     - Valores exactos en los límites: `targetDurationSec` en `180` y `14400`; `targetTrackCount` en `1` y `50`; `proposedTracks` con `1` y `75` elementos; `moodTags` con `1` y `8` elementos; `seedArtists` y `excludedArtists` con `10` elementos.
     - `FillGapsOutput` válido con 1 y varias pistas propuestas; verifica asignabilidad tipada de `ProposedTrack` a `CatalogTrackProposal` (`expectTypeOf`).
     - **Compatibilidad JSON Schema (CA-2):** `expect(() => z.toJSONSchema(parsedConstraintsSchema)).not.toThrow()`, `z.toJSONSchema(planAndProposeOutputSchema)` y `z.toJSONSchema(fillGapsOutputSchema)` producen objetos con `type: 'object'` y `additionalProperties: false`.
   - **Defectos menores corregidos (CA-3):** llaves extra en raíz, `constraints` y canciones; textos largos (sin partir emojis); canciones inválidas mezcladas con válidas; listas que exceden el máximo; objetivos fuera de rango o no enteros. El payload original no se muta y el esquema exportado sigue rechazando esos casos.
   - **Malformados y casos opuestos (CA-2):**
     - Cadenas vacías o de solo espacios (`"   "`) en `title`, `moodSummary`, o en la única canción o el único `moodTag` → lanza `AgentSchemaError` con la ruta exacta (ej. `proposedTracks.0.reason`).
     - `popularityBalance: 'underground'` (enum inválido), `allowExplicit: 'false'` (tipo incorrecto), `moodTags: []`, `proposedTracks: []` (en ambos `PlanAndProposeOutput` y `FillGapsOutput`).
     - Objetivos no finitos o no numéricos, listas que no son arreglos y `excludedArtists` con `11` ítems o un nombre demasiado largo.
     - Payload raíz inválido (`null`, `"string"`, `123`, `[]`) → lanza `AgentSchemaError` con `issues[0].path === '$root'` y `error.cause` instancia de `z.ZodError`.
     - Múltiples errores simultáneos en un mismo payload → `AgentSchemaError.issues` reporta todas las rutas fallidas y `error.message` incluye cada `- <path>: <message>`.

2. **Reducers y contrato de estado (`src/agent/state.spec.ts` — CA-1, CA-4):**
   - `mergeProposedTracks`: acumula pase 1 + pase 2 conservando orden; deduplica duplicados con distinto casing/acentos (`Soda Stereo - De Musica Ligera` vs `Soda Stereo - De Música Ligera`); preserva variantes condicionales distintas (`De Música Ligera` vs `De Música Ligera (En Vivo)`); no muta `left` ni `right`.
   - `mergeResolvedTracks`: acumula pase 1 + pase 2; deduplica mismo `isrc` (con guiones/minúsculas) eligiendo ganador por calidad (con `previewUrl` > sin `previewUrl`); conserva la versión no explícita sin importar el orden de los pases; deduplica distinto `isrc` con mismo `artist::title` (original vs remaster); preserva variantes condicionales distintas (`En Vivo`); no muta `left` ni `right`.
   - `mergeUnresolvedProposals`: acumula pase 1 + pase 2; deduplica por propuesta normalizada conservando el motivo del primer pase; mantiene separadas propuestas inválidas distintas (`invalid_proposal` con artista/título vacío); no muta `left` ni `right`.
   - `mergeCatalogAttribution`: `[] + ['deezer'] → ['deezer']`; `['deezer', 'itunes'] + ['deezer'] → ['deezer', 'itunes']` conservando `itunes.notice === 'provided courtesy of iTunes'`; `['deezer', 'itunes'] + [] → ['deezer', 'itunes']`; `[] + [] → []` sin bloque `itunes`.
   - `mergePlaylistMetrics`: acumula `llmCallsDelta` y `fallbackUsedDelta` en múltiples pases; fija `startedAtMs` la primera vez y lo conserva cuando siguientes updates no lo envían; ignora deltas negativos, `NaN` o `Infinity` sin corromper contadores.
   - `mergeRetryCount`: `0 → 1`, `1 → 2`, intento de regresión (`1` con update `0` o `-2` o `NaN` → permanece `1`), truncamiento de decimales positivos.
   - Defaults de `PlaylistGraphState`: verifica que el estado inicial contiene exactamente los valores por defecto esperados (`prompt: ''`, `constraints: null`, listas vacías `[]`, `attribution.providers: []`, `retryCount: 0`, `metrics: { llmCalls: 0, fallbackUsedCount: 0, startedAtMs: 0 }`, `finalPlaylist: null`).

3. **Integración offline con `StateGraph(PlaylistGraphState)` y barrel (`src/agent/agent-state.integration.spec.ts` — CA-1, CA-3, CA-4):**
   - Compila un `StateGraph(PlaylistGraphState)` real en memoria con nodos stub deterministas que simulan el ciclo completo de 2 pases:
     1. `plan_and_propose`: parsea un payload realista con `parsePlanAndProposeOutput`, escribe `title`, `moodSummary`, `constraints`, `pendingProposals` (lote 1), `proposedTracks` (lote 1) y `{ metrics: { llmCallsDelta: 1, startedAtMs: 1_700_000_000_000 } }`.
     2. `resolve_catalog` (pase 1): verifica que solo recibe `pendingProposals` del lote 1; escribe tracks resueltos (uno con iTunes fallback → `attribution` incluye `itunes`), una propuesta `unresolved` y `{ metrics: { fallbackUsedDelta: 1 } }`.
     3. `validate_and_fit` (pase 1): separa `validatedTracks` y `rejectedTracks` (ej. pista explícita rechazada), escribe `gapReport: { satisfied: false, missingTracks: 1, missingDurationSec: 0 }`.
     4. Arista condicional: al estar `gapReport.satisfied === false && retryCount < MAX_LLM_RETRIES`, enruta a `fill_gaps`.
     5. `fill_gaps`: parsea lote 2 con `parseFillGapsOutput`, sobrescribe `pendingProposals` solo con el lote 2, agrega lote 2 a `proposedTracks`, avanza `retryCount: state.retryCount + 1` y suma `{ metrics: { llmCallsDelta: 1 } }`.
     6. `resolve_catalog` (pase 2): confirma que `pendingProposals` contiene **solo** el lote 2 (sin re-procesar lote 1), devuelve un track duplicado por ISRC del pase 1 + un track nuevo solo de Deezer (`attribution` sin iTunes).
     7. `validate_and_fit` (pase 2): sobrescribe `validatedTracks` con la selección completa y `gapReport: { satisfied: true, missingTracks: 0, missingDurationSec: 0 }`.
     8. `assemble_response`: construye `finalPlaylist` (`AssembledPlaylist`) y termina.
   - Verifica el estado final completo: `proposedTracks` acumuló lote 1 + lote 2 sin duplicados, `resolvedTracks` deduplicó el ISRC repetido, `unresolvedProposals` conservó la entrada del pase 1, `attribution` conservó `itunes` del pase 1, `retryCount === 1`, `metrics === { llmCalls: 2, fallbackUsedCount: 1, startedAtMs: 1_700_000_000_000 }`, y `finalPlaylist` cumple el contrato.
   - **Caso opuesto (0 reintentos):** segundo grafo/invocación donde `validate_and_fit` queda `satisfied: true` en pase 1 → salta `fill_gaps`, termina con `retryCount === 0` y `metrics.llmCalls === 1`.
   - **Barrel (`src/agent/index.ts`):** verifica que todas las constantes, esquemas, `AgentSchemaError`, helpers `parse*`, reducers y `PlaylistGraphState` son exportados desde `src/agent/index.ts`.

### Distribución de tests

- **Unitarios (`src/agent/schemas.spec.ts`):** cubre CA-2, CA-3 y CA-4 (esquemas Zod v4, `z.toJSONSchema()`, `AgentSchemaError`, `parse*`, límites y normalización).
- **Unitarios (`src/agent/state.spec.ts`):** cubre CA-1 y CA-4 (todos los reducers puros, inmutabilidad, casos límite y valores por defecto de `PlaylistGraphState`).
- **Integración offline (`src/agent/agent-state.integration.spec.ts`):** cubre CA-1, CA-3 y CA-4 (ejecución real de `StateGraph(PlaylistGraphState)` en 1 pase y en 2 pases con retry acotado + verificación de exportaciones en `src/agent/index.ts`).
- **E2E (`test/*.e2e-spec.ts`):** se ejecutan los E2E existentes (`pnpm test:e2e`) para confirmar que instalar `@langchain/langgraph` y crear `src/agent/` no introduce regresiones; no se añaden endpoints HTTP en esta feature (llegan en `#15`).
- **Mocks / Fakes:** no existe I/O ni llamadas externas en esta feature; los nodos de la prueba `StateGraph` son funciones puras en memoria con fixtures estáticos. **Nunca** realizar llamadas reales a Gemini, Deezer ni iTunes.
