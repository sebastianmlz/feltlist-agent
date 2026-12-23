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
  return normalizeConstraints(parsePayload('ParsedConstraints', parsedConstraintsSchema, payload));
}

export function parsePlanAndProposeOutput(payload: unknown): PlanAndProposeOutput {
  const plan = parsePayload('PlanAndProposeOutput', planAndProposeOutputSchema, payload);
  return { ...plan, constraints: normalizeConstraints(plan.constraints) };
}

export function parseFillGapsOutput(payload: unknown): FillGapsOutput {
  return parsePayload('FillGapsOutput', fillGapsOutputSchema, payload);
}
