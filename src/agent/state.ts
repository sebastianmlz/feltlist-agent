import { Annotation } from '@langchain/langgraph';
import {
  buildTrackFallbackKey,
  deduplicateTracks,
  DEEZER_ATTRIBUTION,
  ITUNES_ATTRIBUTION,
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

function uniqueBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mergeProposedTracks(
  left: readonly ProposedTrack[],
  right: readonly ProposedTrack[],
): ProposedTrack[] {
  return uniqueBy(
    [...left, ...right],
    ({ artist, title }) =>
      buildTrackFallbackKey(artist, title) ??
      `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`,
  );
}

export function mergeResolvedTracks(
  left: readonly ResolvedCatalogTrack[],
  right: readonly ResolvedCatalogTrack[],
): ResolvedCatalogTrack[] {
  return deduplicateTracks([...left, ...right]);
}

export function mergeUnresolvedProposals(
  left: readonly UnresolvedCatalogProposal[],
  right: readonly UnresolvedCatalogProposal[],
): UnresolvedCatalogProposal[] {
  return uniqueBy([...left, ...right], ({ proposal, reason }) => {
    const artist = proposal.artist.trim();
    const title = proposal.title.trim();
    return buildTrackFallbackKey(artist, title) ?? `invalid::${artist}::${title}::${reason}`;
  });
}

export function mergeCatalogAttribution(
  left: CatalogAttribution,
  right: CatalogAttribution,
): CatalogAttribution {
  const providers = [...left.providers, ...right.providers];
  if (providers.includes('itunes') || left.itunes || right.itunes) {
    return {
      providers: ['deezer', 'itunes'],
      deezer: DEEZER_ATTRIBUTION,
      itunes: right.itunes ?? left.itunes ?? ITUNES_ATTRIBUTION,
    };
  }
  return {
    providers: providers.includes('deezer') ? ['deezer'] : [],
    deezer: DEEZER_ATTRIBUTION,
  };
}

function nonNegativeInteger(value = 0): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

export function mergePlaylistMetrics(
  left: PlaylistGraphMetrics,
  right: PlaylistGraphMetricsUpdate,
): PlaylistGraphMetrics {
  const { startedAtMs = 0 } = right;
  return {
    llmCalls: left.llmCalls + nonNegativeInteger(right.llmCallsDelta),
    fallbackUsedCount: left.fallbackUsedCount + nonNegativeInteger(right.fallbackUsedDelta),
    startedAtMs: Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : left.startedAtMs,
  };
}

export function mergeRetryCount(left: number, right: number): number {
  return Math.max(nonNegativeInteger(left), nonNegativeInteger(right));
}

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
    reducer: mergeProposedTracks,
    default: () => [],
  }),
  resolvedTracks: Annotation<ResolvedCatalogTrack[]>({
    reducer: mergeResolvedTracks,
    default: () => [],
  }),
  unresolvedProposals: Annotation<UnresolvedCatalogProposal[]>({
    reducer: mergeUnresolvedProposals,
    default: () => [],
  }),
  attribution: Annotation<CatalogAttribution>({
    reducer: mergeCatalogAttribution,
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
    reducer: mergeRetryCount,
    default: () => 0,
  }),
  metrics: Annotation<PlaylistGraphMetrics, PlaylistGraphMetricsUpdate>({
    reducer: mergePlaylistMetrics,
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
