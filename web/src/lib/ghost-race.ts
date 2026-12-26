import type { NormalizedResult, ResultSource, ScoringMode, SpeedTier } from './results-schema';
import { compareScoredResults, isAcceptedVerdict, scoreResult } from './scoring';

export interface SeriesStyle {
  index: number;
  token: string;
  name: string;
  dash: string | undefined;
  marker: 'circle' | 'square' | 'diamond' | 'ring';
}

export const GHOST_RACE_SERIES: readonly SeriesStyle[] = [
  { index: 0, token: 'var(--series-1)', name: 'slate-ink', dash: undefined, marker: 'circle' },
  { index: 1, token: 'var(--series-2)', name: 'deep-teal', dash: '8 3', marker: 'square' },
  { index: 2, token: 'var(--series-3)', name: 'warm-ochre', dash: '4 3', marker: 'diamond' },
  { index: 3, token: 'var(--series-4)', name: 'muted-cobalt', dash: '10 3 2 3', marker: 'ring' },
  { index: 4, token: 'var(--series-5)', name: 'terracotta-clay', dash: '2 2.5', marker: 'circle' },
  { index: 5, token: 'var(--series-6)', name: 'sage-olive', dash: '6 2 2 2', marker: 'square' },
] as const;

export function getSeriesStyle(index: number): SeriesStyle {
  return GHOST_RACE_SERIES[index % GHOST_RACE_SERIES.length]!;
}

export interface GhostRaceParticipant {
  run_id: string;
  agent_id: string;
  agent_name: string;
  model_requested: string;
  model_family_key: string;
  model_vendor?: string;
  reasoning_effort?: string;
  speed_tier: SpeedTier;
  harness_kind: string;
  source: ResultSource;
  unranked: boolean;
  final_primary: number;
  final_max_score: number;
  final_solved: number;
}

export interface GhostRaceProblemState {
  id: string;
  status: 'accepted' | 'partial' | 'attempted' | 'unattempted';
  attempts: number;
  score: number;
}

export interface GhostRaceStanding {
  run_id: string;
  agent_id: string;
  agent_name: string;
  model_requested: string;
  model_family_key: string;
  model_vendor?: string;
  source: ResultSource;
  speed_tier: SpeedTier;
  reasoning_effort?: string;
  rank: number | null;
  unranked: boolean;
  primary: number;
  max_score: number;
  solved_count: number;
  secondary_label: string;
  secondary_value: number;
  problems: GhostRaceProblemState[];
}

export interface GhostRaceSnapshot {
  at_elapsed_ms: number;
  standings: GhostRaceStanding[];
}

export interface GhostRaceMilestone {
  seq: number;
  run_id: string;
  agent_id: string;
  agent_name: string;
  source: ResultSource;
  elapsed_ms: number;
  problem_id: string;
  verdict: string;
  score?: number;
  kind: 'accepted' | 'partial_progress' | 'submission';
  summary: string;
}

export interface GhostRaceTimeline {
  contest_id: string;
  contest_title: string;
  data_version: number;
  scoring_mode: ScoringMode;
  timeline_end_ms: number;
  problem_ids: string[];
  participants: GhostRaceParticipant[];
  samples: GhostRaceSnapshot[];
  milestones: GhostRaceMilestone[];
}

function compareProblemIds(a: string, b: string): number {
  const numA = Number(a);
  const numB = Number(b);
  if (Number.isFinite(numA) && Number.isFinite(numB)) return numA - numB;
  return a.localeCompare(b, undefined, { numeric: true });
}

export function buildGhostRaceTimeline(
  entries: readonly { result: NormalizedResult; unranked?: boolean }[],
  scoringMode: ScoringMode,
  knownProblemIds?: readonly string[],
): GhostRaceTimeline | null {
  if (entries.length === 0) return null;
  const first = entries[0]!.result;

  const problemSet = new Set<string>(knownProblemIds ?? []);
  let maxElapsed = 0;

  for (const { result } of entries) {
    if (result.telemetry?.wall_ms && result.telemetry.wall_ms > maxElapsed) {
      maxElapsed = result.telemetry.wall_ms;
    }
    for (const sub of result.submissions) {
      problemSet.add(sub.problem_id);
      if (sub.elapsed_ms > maxElapsed) maxElapsed = sub.elapsed_ms;
    }
  }

  const problem_ids = [...problemSet].sort(compareProblemIds);
  const timeline_end_ms = Math.max(maxElapsed, 60_000);

  const sampleTimestamps = new Set<number>([0, timeline_end_ms]);
  for (const { result } of entries) {
    for (const sub of result.submissions) {
      sampleTimestamps.add(Math.min(timeline_end_ms, Math.max(0, sub.elapsed_ms)));
    }
  }
  const orderedTimes = [...sampleTimestamps].sort((a, b) => a - b);

  // Build milestones across all participants
  const rawMilestones: Omit<GhostRaceMilestone, 'seq'>[] = [];
  for (const { result } of entries) {
    const solvedSet = new Set<string>();
    const bestScoreByProblem = new Map<string, number>();
    const orderedSubs = [...result.submissions].sort((a, b) => a.elapsed_ms - b.elapsed_ms);

    for (const sub of orderedSubs) {
      const accepted = isAcceptedVerdict(sub.verdict);
      const subScore = typeof sub.score === 'number' ? sub.score : accepted ? (sub.max_points ?? 1) : 0;
      const prevBest = bestScoreByProblem.get(sub.problem_id) ?? 0;

      if (accepted && !solvedSet.has(sub.problem_id)) {
        solvedSet.add(sub.problem_id);
        bestScoreByProblem.set(sub.problem_id, Math.max(prevBest, subScore));
        const ptsText = typeof sub.score === 'number' && sub.score > 1 ? ` (+${sub.score})` : '';
        rawMilestones.push({
          run_id: result.run_id,
          agent_id: result.agent_id,
          agent_name: result.agent_name,
          source: result.source,
          elapsed_ms: sub.elapsed_ms,
          problem_id: sub.problem_id,
          verdict: 'AC',
          score: subScore,
          kind: 'accepted',
          summary: `${result.agent_name} 通过题 ${sub.problem_id}${ptsText}`,
        });
      } else if (subScore > prevBest) {
        bestScoreByProblem.set(sub.problem_id, subScore);
        rawMilestones.push({
          run_id: result.run_id,
          agent_id: result.agent_id,
          agent_name: result.agent_name,
          source: result.source,
          elapsed_ms: sub.elapsed_ms,
          problem_id: sub.problem_id,
          verdict: sub.verdict,
          score: subScore,
          kind: 'partial_progress',
          summary: `${result.agent_name} 在题 ${sub.problem_id} 提分至 ${subScore}`,
        });
      }
    }
  }

  rawMilestones.sort((a, b) => a.elapsed_ms - b.elapsed_ms || a.run_id.localeCompare(b.run_id));
  const milestones: GhostRaceMilestone[] = rawMilestones.map((item, idx) => ({ ...item, seq: idx + 1 }));

  // Compute participants metadata using final state
  const participants: GhostRaceParticipant[] = entries.map(({ result, unranked = false }) => {
    const finalScoring = scoreResult(result, scoringMode);
    const maxScale =
      scoringMode === 'icpc'
        ? Math.max(1, result.total_problems ?? problem_ids.length, result.max_score)
        : Math.max(1, result.max_score, finalScoring.primary);
    return {
      run_id: result.run_id,
      agent_id: result.agent_id,
      agent_name: result.agent_name,
      model_requested: result.model.requested,
      model_family_key: result.modelFamily.key,
      ...(result.model.vendor ? { model_vendor: result.model.vendor } : {}),
      ...(result.model.reasoning_effort ? { reasoning_effort: result.model.reasoning_effort } : {}),
      speed_tier: result.model.speed_tier,
      harness_kind: result.harness.kind,
      source: result.source,
      unranked: unranked || Boolean(finalScoring.scoring_unavailable),
      final_primary: finalScoring.primary,
      final_max_score: maxScale,
      final_solved: finalScoring.solved,
    };
  });

  // Compute snapshots at every timestamp
  const samples: GhostRaceSnapshot[] = orderedTimes.map(atElapsedMs => {
    const scoredList = entries.map(({ result, unranked = false }, idx) => {
      const subsAtT = result.submissions.filter(s => s.elapsed_ms <= atElapsedMs);
      const scoringAtT = scoreResult(
        {
          submissions: subsAtT,
          score: subsAtT.length === result.submissions.length ? result.score : 0,
          max_score: result.max_score,
          total_problems: result.total_problems ?? problem_ids.length,
          scoring_mode: result.scoring_mode,
          points_known: result.points_known,
        },
        scoringMode,
      );

      // For last_ac mode, recompute partial cumulative score from submissions up to t
      const livePrimary =
        scoringMode === 'last_ac'
          ? Object.values(scoringAtT.per_problem).reduce((acc, p) => acc + p.points, 0)
          : scoringAtT.primary;

      const problems: GhostRaceProblemState[] = problem_ids.map(pid => {
        const subForProb = subsAtT.filter(s => s.problem_id === pid);
        const breakdown = scoringAtT.per_problem[pid];
        if (breakdown?.solved) {
          return { id: pid, status: 'accepted', attempts: subForProb.length, score: breakdown.points };
        }
        if (breakdown && breakdown.points > 0) {
          return { id: pid, status: 'partial', attempts: subForProb.length, score: breakdown.points };
        }
        if (subForProb.length > 0) {
          return { id: pid, status: 'attempted', attempts: subForProb.length, score: 0 };
        }
        return { id: pid, status: 'unattempted', attempts: 0, score: 0 };
      });

      const participant = participants[idx]!;
      return {
        result,
        unranked: unranked || Boolean(scoringAtT.scoring_unavailable),
        scoring: { ...scoringAtT, primary: livePrimary },
        maxScale: participant.final_max_score,
        problems,
      };
    });

    scoredList.sort((a, b) => {
      return (
        Number(a.unranked) - Number(b.unranked) ||
        compareScoredResults(a.scoring, b.scoring) ||
        a.result.run_id.localeCompare(b.result.run_id)
      );
    });

    let rank = 0;
    let index = 0;
    let prev: (typeof scoredList)[number] | undefined;

    const standings: GhostRaceStanding[] = scoredList.map(item => {
      let assignedRank: number | null = null;
      if (!item.unranked) {
        index += 1;
        if (!prev || compareScoredResults(prev.scoring, item.scoring) !== 0) {
          rank = index;
        }
        prev = item;
        assignedRank = rank;
      }

      const secondaryLabel =
        scoringMode === 'icpc'
          ? `${item.scoring.penalty_minutes ?? item.scoring.secondary} min`
          : scoringMode === 'ioi'
            ? `${Math.floor(item.scoring.tie_break_ms / 60_000)}m`
            : `${Math.floor((item.scoring.last_ac_ms ?? item.scoring.tie_break_ms) / 60_000)}m`;

      return {
        run_id: item.result.run_id,
        agent_id: item.result.agent_id,
        agent_name: item.result.agent_name,
        model_requested: item.result.model.requested,
        model_family_key: item.result.modelFamily.key,
        ...(item.result.model.vendor ? { model_vendor: item.result.model.vendor } : {}),
        source: item.result.source,
        speed_tier: item.result.model.speed_tier,
        ...(item.result.model.reasoning_effort ? { reasoning_effort: item.result.model.reasoning_effort } : {}),
        rank: assignedRank,
        unranked: item.unranked,
        primary: item.scoring.primary,
        max_score: item.maxScale,
        solved_count: item.scoring.solved,
        secondary_label: secondaryLabel,
        secondary_value: item.scoring.secondary,
        problems: item.problems,
      };
    });

    return {
      at_elapsed_ms: atElapsedMs,
      standings,
    };
  });

  return {
    contest_id: first.contest_id,
    contest_title: first.contest_title,
    data_version: first.data_version,
    scoring_mode: scoringMode,
    timeline_end_ms,
    problem_ids,
    participants,
    samples,
    milestones,
  };
}

export interface PlaybackState {
  cursor: number;
  playing: boolean;
  speed: string;
}

export type PlaybackAction =
  | { type: 'RESET'; cursor?: number; speed?: string }
  | { type: 'TOGGLE_PLAY'; duration: number }
  | { type: 'TICK'; duration: number; intervalMs: number }
  | { type: 'SEEK'; cursor: number }
  | { type: 'SET_SPEED'; speed: string };

export function createPlaybackState(initialCursor = 0, defaultSpeed = '16'): PlaybackState {
  return { cursor: initialCursor, playing: false, speed: defaultSpeed };
}

export function playbackReducer(state: PlaybackState, action: PlaybackAction): PlaybackState {
  switch (action.type) {
    case 'RESET':
      return {
        cursor: action.cursor ?? 0,
        playing: false,
        speed: action.speed ?? state.speed,
      };
    case 'TOGGLE_PLAY': {
      if (state.playing) return { ...state, playing: false };
      const atEnd = state.cursor >= action.duration;
      return {
        ...state,
        cursor: atEnd ? 0 : state.cursor,
        playing: action.duration > 0,
      };
    }
    case 'TICK': {
      if (!state.playing || action.duration <= 0) return state;
      const step = action.intervalMs * Number(state.speed) * 4;
      const next = Math.min(action.duration, state.cursor + step);
      return {
        ...state,
        cursor: next,
        playing: next < action.duration,
      };
    }
    case 'SEEK':
      return {
        ...state,
        cursor: Math.max(0, action.cursor),
        playing: false,
      };
    case 'SET_SPEED':
      return {
        ...state,
        speed: action.speed,
      };
  }
}
