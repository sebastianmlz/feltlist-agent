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

export type AgentSchemaName = 'ParsedConstraints' | 'PlanAndProposeOutput' | 'FillGapsOutput';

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
  ) {
    const details = issues.map(({ path, message }) => `- ${path}: ${message}`).join('\n');
    super(`Invalid ${schemaName} payload:\n${details}`, options);
    this.name = 'AgentSchemaError';
    this.schemaName = schemaName;
    this.issues = Object.freeze(issues.map((issue) => Object.freeze({ ...issue })));
  }
}

function requiredText(maxLength: number) {
  return z.string().trim().min(1).max(maxLength);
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
  moodTags: z.array(requiredText(MAX_MOOD_TAG_LENGTH)).min(MIN_MOOD_TAGS).max(MAX_MOOD_TAGS),
  seedArtists: z
    .array(requiredText(MAX_ARTIST_NAME_LENGTH))
    .max(MAX_SEED_ARTISTS)
    .nullable()
    .optional(),
  excludedArtists: z
    .array(requiredText(MAX_ARTIST_NAME_LENGTH))
    .max(MAX_EXCLUDED_ARTISTS)
    .nullable()
    .optional(),
});

export const proposedTrackSchema = z.strictObject({
  artist: requiredText(MAX_ARTIST_NAME_LENGTH),
  title: requiredText(MAX_TRACK_TITLE_LENGTH),
  reason: requiredText(MAX_TRACK_REASON_LENGTH),
});

const proposedTracksSchema = z
  .array(proposedTrackSchema)
  .min(MIN_PROPOSED_TRACKS)
  .max(MAX_PROPOSED_TRACKS);

export const planAndProposeOutputSchema = z.strictObject({
  title: requiredText(MAX_PLAYLIST_TITLE_LENGTH),
  moodSummary: requiredText(MAX_MOOD_SUMMARY_LENGTH),
  constraints: parsedConstraintsSchema,
  proposedTracks: proposedTracksSchema,
});

export const fillGapsOutputSchema = z.strictObject({
  proposedTracks: proposedTracksSchema,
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

export function formatAgentSchemaIssues(error: z.ZodError): AgentSchemaIssue[] {
  return error.issues.map(({ path, message, code }) => ({
    path: path.length ? path.map(String).join('.') : '$root',
    message,
    code,
  }));
}

function parsePayload<T>(name: AgentSchemaName, schema: z.ZodType<T>, payload: unknown): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new AgentSchemaError(name, formatAgentSchemaIssues(result.error), {
      cause: result.error,
    });
  }
  return result.data;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copia solo las llaves del esquema: el LLM a veces agrega otras que no usamos. */
function pickKnownKeys(value: JsonRecord, schema: { shape: object }): JsonRecord {
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => Object.hasOwn(schema.shape, key)),
  );
}

function truncateText(value: unknown, maxLength: number): unknown {
  if (typeof value !== 'string') return value;
  // El corte puede partir un emoji: se quita la mitad suelta.
  return value
    .trim()
    .slice(0, maxLength)
    .replace(/[\uD800-\uDBFF]$/, '')
    .trim();
}

function keepValidItems(value: unknown, itemSchema: z.ZodType, maxItems: number): unknown {
  if (!Array.isArray(value)) return value;
  return value.filter((item) => itemSchema.safeParse(item).success).slice(0, maxItems);
}

/** Si ningún elemento es válido devuelve la lista intacta, para que el error indique cada ruta. */
function keepRequiredItems(value: unknown, itemSchema: z.ZodType, maxItems: number): unknown {
  const valid = keepValidItems(value, itemSchema, maxItems);
  return Array.isArray(valid) && !valid.length ? value : valid;
}

/** Un objetivo de cero o menos equivale a no haberlo pedido. */
function clampTarget(value: unknown, min: number, max: number): unknown {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  return value <= 0 ? null : Math.min(max, Math.max(min, Math.round(value)));
}

function dropBlankItems(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.filter((item) => typeof item !== 'string' || item.trim());
}

function repairConstraints(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const { targetDurationSec, targetTrackCount, moodTags, seedArtists, excludedArtists } = payload;
  return {
    ...pickKnownKeys(payload, parsedConstraintsSchema),
    targetDurationSec: clampTarget(
      targetDurationSec,
      MIN_TARGET_DURATION_SEC,
      MAX_TARGET_DURATION_SEC,
    ),
    targetTrackCount: clampTarget(targetTrackCount, MIN_TARGET_TRACK_COUNT, MAX_TARGET_TRACK_COUNT),
    moodTags: keepRequiredItems(moodTags, requiredText(MAX_MOOD_TAG_LENGTH), MAX_MOOD_TAGS),
    seedArtists: keepValidItems(
      seedArtists,
      requiredText(MAX_ARTIST_NAME_LENGTH),
      MAX_SEED_ARTISTS,
    ),
    // Recortar esta lista ignoraría en silencio una exclusión que pidió el usuario.
    excludedArtists: dropBlankItems(excludedArtists),
  };
}

function repairTracks(payload: unknown): unknown {
  if (!Array.isArray(payload)) return payload;
  const tracks = payload.map((track: unknown) =>
    isRecord(track)
      ? {
          ...pickKnownKeys(track, proposedTrackSchema),
          reason: truncateText(track.reason, MAX_TRACK_REASON_LENGTH),
        }
      : track,
  );
  return keepRequiredItems(tracks, proposedTrackSchema, MAX_PROPOSED_TRACKS);
}

function repairPlan(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  return {
    ...pickKnownKeys(payload, planAndProposeOutputSchema),
    title: truncateText(payload.title, MAX_PLAYLIST_TITLE_LENGTH),
    moodSummary: truncateText(payload.moodSummary, MAX_MOOD_SUMMARY_LENGTH),
    constraints: repairConstraints(payload.constraints),
    proposedTracks: repairTracks(payload.proposedTracks),
  };
}

function repairFillGaps(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  return { proposedTracks: repairTracks(payload.proposedTracks) };
}

function normalizeConstraints(raw: RawParsedConstraints): ParsedConstraints {
  const { targetDurationSec, targetTrackCount, seedArtists, excludedArtists, ...required } = raw;
  const constraints: ParsedConstraints = required;
  if (targetDurationSec != null) constraints.targetDurationSec = targetDurationSec;
  if (targetTrackCount != null) constraints.targetTrackCount = targetTrackCount;
  if (seedArtists?.length) constraints.seedArtists = seedArtists;
  if (excludedArtists?.length) constraints.excludedArtists = excludedArtists;
  return constraints;
}

export function parseParsedConstraints(payload: unknown): ParsedConstraints {
  return normalizeConstraints(
    parsePayload('ParsedConstraints', parsedConstraintsSchema, repairConstraints(payload)),
  );
}

export function parsePlanAndProposeOutput(payload: unknown): PlanAndProposeOutput {
  const plan = parsePayload(
    'PlanAndProposeOutput',
    planAndProposeOutputSchema,
    repairPlan(payload),
  );
  return { ...plan, constraints: normalizeConstraints(plan.constraints) };
}

export function parseFillGapsOutput(payload: unknown): FillGapsOutput {
  return parsePayload('FillGapsOutput', fillGapsOutputSchema, repairFillGaps(payload));
}
