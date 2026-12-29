import { DEFAULT_MAX_TRACKS, DEFAULT_MIN_TRACKS, DURATION_TOLERANCE_RATIO } from '@/agent/schemas';
import type { AssembledPlaylist, PlaylistGraphStateType } from '@/agent/state';
import { groupTracksByIdentity } from '@/catalog/track-matcher';
import { extractCreditedArtists, normalizeArtistKey } from '@/catalog/track-normalizer';
import {
  EVALUATOR_NAMES,
  type CaseEvaluatorScores,
  type EvalCaseResult,
  type EvaluatorName,
  type EvaluatorScore,
  type EvaluatorSummaryScores,
  type PlaylistEvalCase,
} from './eval.types';

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function mean(values: readonly number[]): number {
  if (!values.length) return 0;
  return roundScore(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function ratio(count: number, total: number, threshold: number): EvaluatorScore {
  if (!total) return { score: 0, passed: false, details: '0/0' };
  const value = Math.min(1, count / total);
  return { score: roundScore(value), passed: value >= threshold, details: `${count}/${total}` };
}

export function evaluateConstraintCompliance(
  evalCase: PlaylistEvalCase,
  playlist: AssembledPlaylist | null,
): EvaluatorScore {
  if (!playlist?.tracks.length) return { score: 0, passed: false, details: 'no_playlist' };

  const { tracks, trackCount, totalDurationSec, constraintsApplied } = playlist;
  const {
    targetDurationSec,
    targetTrackCount,
    defaultTrackRange,
    allowExplicit,
    excludedArtists,
    seedArtists,
  } = evalCase.expected;
  const checks: boolean[] = [];
  if (targetDurationSec !== undefined) {
    checks.push(
      Math.abs(totalDurationSec - targetDurationSec) <=
        targetDurationSec * DURATION_TOLERANCE_RATIO,
    );
  }
  if (targetTrackCount !== undefined) {
    checks.push(trackCount === targetTrackCount && tracks.length === targetTrackCount);
  }
  if (defaultTrackRange) {
    checks.push(trackCount >= DEFAULT_MIN_TRACKS && trackCount <= DEFAULT_MAX_TRACKS);
  }
  if (allowExplicit === false) {
    checks.push(
      constraintsApplied.allowExplicit === false && tracks.every((track) => !track.explicit),
    );
  }
  if (excludedArtists?.length || seedArtists?.length) {
    const artists = new Set(tracks.flatMap(extractCreditedArtists));
    const matches = (name: string) => artists.has(normalizeArtistKey(name));
    if (excludedArtists?.length) checks.push(!excludedArtists.some(matches));
    if (seedArtists?.length) checks.push(seedArtists.some(matches));
  }
  if (!checks.length) return { score: 1, passed: true, details: 'no_constraints' };
  return ratio(checks.filter(Boolean).length, checks.length, 1);
}

export function evaluateResolutionRate(
  state: Pick<PlaylistGraphStateType, 'proposedTracks' | 'resolvedTracks'> | null,
): EvaluatorScore {
  return ratio(state?.resolvedTracks.length ?? 0, state?.proposedTracks.length ?? 0, 0.7);
}

export function evaluateNoDuplicates(
  playlist: Pick<AssembledPlaylist, 'tracks'> | null,
): EvaluatorScore {
  if (!playlist?.tracks.length) return { score: 0, passed: false, details: '0 tracks' };
  const groups = groupTracksByIdentity(playlist.tracks);
  const result = ratio(groups.length, playlist.tracks.length, 1);
  if (result.passed) return result;

  const duplicates = groups
    .filter((group) => group.length > 1)
    .map((group) => `[${group.map((track) => track.deezerTrackId).join(', ')}]`);
  result.details += ` unique. Duplicate groups (Deezer IDs) ${duplicates.join(', ')}`;
  return result;
}

export function evaluatePreviewCoverage(
  playlist: Pick<AssembledPlaylist, 'tracks'> | null,
): EvaluatorScore {
  const tracks = playlist?.tracks ?? [];
  const withPreview = tracks.filter(
    (track) => track.previewUrl?.trim() && track.previewSource !== 'none',
  );
  return ratio(withPreview.length, tracks.length, 0.8);
}

export function evaluateLlmBudget(llmCalls: number | null): EvaluatorScore {
  if (llmCalls === null) {
    return { score: 0, passed: false, details: 'unknown calls (provider telemetry unavailable)' };
  }
  if (llmCalls === 1) return { score: 1, passed: true, details: '1 call (optimal)' };
  if (llmCalls === 2) return { score: 0.5, passed: true, details: '2 calls (1 retry)' };
  return { score: 0, passed: false, details: `${llmCalls} calls (out of budget)` };
}

export function evaluatePlaylistCase(
  evalCase: PlaylistEvalCase,
  state: PlaylistGraphStateType | null,
  { llmCalls = state?.metrics.llmCalls ?? null }: { llmCalls?: number | null } = {},
): { scores: CaseEvaluatorScores; overallScore: number } {
  const playlist = state?.finalPlaylist ?? null;
  const scores = {
    constraintCompliance: evaluateConstraintCompliance(evalCase, playlist),
    resolutionRate: evaluateResolutionRate(state),
    noDuplicates: evaluateNoDuplicates(playlist),
    previewCoverage: evaluatePreviewCoverage(playlist),
    llmBudget:
      state === null && llmCalls !== null && llmCalls > 0
        ? {
            score: 0,
            passed: false,
            details: `${llmCalls} ${llmCalls === 1 ? 'call' : 'calls'} (case failed)`,
          }
        : evaluateLlmBudget(llmCalls),
  };
  const overallScore = state === null ? 0 : mean(EVALUATOR_NAMES.map((name) => scores[name].score));
  return { scores, overallScore };
}

export function aggregateEvalScores(
  results: readonly Pick<EvalCaseResult, 'scores' | 'overallScore'>[],
): { averageScores: EvaluatorSummaryScores; overallScore: number } {
  const average = (name: EvaluatorName) => mean(results.map((result) => result.scores[name].score));
  return {
    averageScores: {
      constraintCompliance: average('constraintCompliance'),
      resolutionRate: average('resolutionRate'),
      noDuplicates: average('noDuplicates'),
      previewCoverage: average('previewCoverage'),
      llmBudget: average('llmBudget'),
    },
    overallScore: mean(results.map((result) => result.overallScore)),
  };
}
