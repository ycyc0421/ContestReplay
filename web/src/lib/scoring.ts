import {
  resolveNormalizedEnvironment,
  type NormalizedEnvironmentKey,
  type NormalizedResult,
  type ResultSubmission,
  type ScoringMode,
} from './results-schema';
import { shortId } from './utils';

export function isAcceptedVerdict(verdict: string): boolean {
  return ['accepted', 'OK', 'AC'].includes(verdict);
}

export function isNonPenalizedVerdict(verdict: string): boolean {
  return [
    'CE',
    'COMPILATION_ERROR',
    'compilation_error',
    'pending',
    'already_accepted',
    'invalid_submission',
    'SKIPPED',
    'REJECTED',
  ].includes(verdict);
}

function isUnambiguouslyZeroVerdict(verdict: string): boolean {
  return [
    'wrong_answer',
    'WRONG_ANSWER',
    'WA',
    'time_limit_exceeded',
    'TIME_LIMIT_EXCEEDED',
    'TLE',
    'memory_limit_exceeded',
    'MEMORY_LIMIT_EXCEEDED',
    'MLE',
    'runtime_error',
    'RUNTIME_ERROR',
    'RE',
    'compilation_error',
    'COMPILATION_ERROR',
    'CE',
    'presentation_error',
    'PE',
    'idleness_limit_exceeded',
    'ILE',
    'invalid_submission',
    'SKIPPED',
    'REJECTED',
    'pending',
    'already_accepted',
  ].includes(verdict);
}

export interface ProblemScoreBreakdown {
  solved: boolean;
  attempts_before_ac: number;
  first_ac_ms?: number;
  penalty_minutes?: number;
  points: number;
}

export interface ScoredResult {
  mode: ScoringMode;
  primary: number;
  secondary: number;
  solved: number;
  total_problems: number;
  raw_score: number;
  raw_max_score: number;
  penalty_minutes?: number;
  points?: number;
  tie_break_ms: number;
  last_ac_ms?: number;
  scoring_unavailable?: boolean;
  caveat?: string;
  per_problem: Record<string, ProblemScoreBreakdown>;
}

/**
 * Pure client-side multi-scoring calculator matching ContestReplay runner semantics.
 */
export function scoreResult(
  result: Pick<NormalizedResult, 'submissions' | 'score' | 'max_score' | 'total_problems' | 'scoring_mode' | 'points_known'>,
  mode: ScoringMode = result.scoring_mode ?? 'last_ac',
): ScoredResult {
  const byProblem = new Map<string, ResultSubmission[]>();
  for (const sub of result.submissions) {
    const list = byProblem.get(sub.problem_id) ?? [];
    list.push(sub);
    byProblem.set(sub.problem_id, list);
  }

  const per_problem: Record<string, ProblemScoreBreakdown> = {};
  let solved = 0;
  let penaltyMinutes = 0;
  let ioiPoints = 0;
  let cfPoints = 0;
  let missingCfWeight = false;
  let lastAcMs = 0;
  let lastImproveMs = 0;

  const hasCompleteIoiEvidence = result.submissions.every(s => {
    if (typeof s.score === 'number') return true;
    if (isAcceptedVerdict(s.verdict)) return typeof s.max_points === 'number';
    return isUnambiguouslyZeroVerdict(s.verdict);
  });
  const hasAnyIoiScoreEvidence = result.submissions.some(
    s => typeof s.score === 'number' || (isAcceptedVerdict(s.verdict) && typeof s.max_points === 'number'),
  );
  const canComputeIoiFromSubs = hasCompleteIoiEvidence && (hasAnyIoiScoreEvidence || result.score === 0);

  for (const [problemId, subs] of byProblem) {
    const ordered = subs
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => a.s.elapsed_ms - b.s.elapsed_ms || a.idx - b.idx)
      .map(x => x.s);

    let firstAc: ResultSubmission | undefined;
    let wrongBeforeAc = 0;
    let bestSubScore = 0;
    let bestSubElapsed = 0;

    for (const s of ordered) {
      const subPts = typeof s.score === 'number' ? s.score : isAcceptedVerdict(s.verdict) ? (s.max_points ?? 0) : 0;
      if (subPts > bestSubScore) {
        bestSubScore = subPts;
        bestSubElapsed = s.elapsed_ms;
      }
      if (!firstAc) {
        if (isAcceptedVerdict(s.verdict)) {
          firstAc = s;
        } else if (!isNonPenalizedVerdict(s.verdict)) {
          wrongBeforeAc++;
        }
      }
    }

    if (bestSubScore > 0) {
      ioiPoints += bestSubScore;
      lastImproveMs = Math.max(lastImproveMs, bestSubElapsed);
    }

    if (firstAc) {
      solved++;
      lastAcMs = Math.max(lastAcMs, firstAc.elapsed_ms);
      const minutes = Math.floor(firstAc.elapsed_ms / 60_000);
      const icpcPen = minutes + 20 * wrongBeforeAc;
      penaltyMinutes += icpcPen;

      const explicitCfBase =
        typeof firstAc.max_points === 'number'
          ? firstAc.max_points
          : typeof firstAc.score === 'number' && firstAc.score > 0
            ? firstAc.score
            : undefined;
      let problemCf = 0;
      if (explicitCfBase !== undefined) {
        const wrongDeduction = explicitCfBase >= 500 ? 50 : explicitCfBase * 0.1;
        const rawCf = Math.max(0.3 * explicitCfBase, explicitCfBase * (1 - minutes / 250) - wrongDeduction * wrongBeforeAc);
        problemCf = explicitCfBase >= 100 ? Math.round(rawCf) : Math.round(rawCf * 100) / 100;
        cfPoints += problemCf;
      } else {
        missingCfWeight = true;
      }

      per_problem[problemId] = {
        solved: true,
        attempts_before_ac: wrongBeforeAc,
        first_ac_ms: firstAc.elapsed_ms,
        ...(mode === 'icpc' ? { penalty_minutes: icpcPen } : {}),
        points: mode === 'cf' ? problemCf : mode === 'ioi' ? bestSubScore : (firstAc.score ?? firstAc.max_points ?? 1),
      };
    } else {
      per_problem[problemId] = {
        solved: false,
        attempts_before_ac: wrongBeforeAc,
        points: mode === 'ioi' ? bestSubScore : 0,
      };
    }
  }

  const resolvedLastAc = solved > 0 ? lastAcMs : undefined;
  const totalProblems = result.total_problems ?? Object.keys(per_problem).length;

  if (mode === 'icpc') {
    return {
      mode,
      primary: solved,
      secondary: penaltyMinutes,
      solved,
      total_problems: totalProblems,
      raw_score: result.score,
      raw_max_score: result.max_score,
      penalty_minutes: penaltyMinutes,
      tie_break_ms: lastAcMs,
      ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
      per_problem,
    };
  }

  if (mode === 'ioi') {
    if (canComputeIoiFromSubs) {
      const total = Math.round(ioiPoints * 1000) / 1000;
      return {
        mode,
        primary: total,
        secondary: lastImproveMs,
        solved,
        total_problems: totalProblems,
        raw_score: result.score,
        raw_max_score: result.max_score,
        points: total,
        tie_break_ms: lastImproveMs,
        ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
        per_problem,
      };
    }
    return {
      mode,
      primary: result.score,
      secondary: lastAcMs,
      solved,
      total_problems: totalProblems,
      raw_score: result.score,
      raw_max_score: result.max_score,
      points: result.score,
      tie_break_ms: lastAcMs,
      ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
      scoring_unavailable: true,
      caveat: '缺少逐题子任务得分记录，无法按 IOI 口径精确重算',
      per_problem,
    };
  }

  if (mode === 'cf') {
    if (result.points_known === false || missingCfWeight) {
      return {
        mode,
        primary: result.score,
        secondary: lastAcMs,
        solved,
        total_problems: totalProblems,
        raw_score: result.score,
        raw_max_score: result.max_score,
        points: result.score,
        tie_break_ms: lastAcMs,
        ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
        scoring_unavailable: true,
        caveat:
          result.points_known === false
            ? '场次声明 points_known=false，无法按 Codeforces 题目分值重算'
            : '提交记录缺少题目满分权重（max_points），无法按 Codeforces 动态衰减口径重算',
        per_problem,
      };
    }
    const total = Math.round(cfPoints * 100) / 100;
    return {
      mode,
      primary: total,
      secondary: lastAcMs,
      solved,
      total_problems: totalProblems,
      raw_score: result.score,
      raw_max_score: result.max_score,
      points: total,
      tie_break_ms: lastAcMs,
      ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
      per_problem,
    };
  }

  return {
    mode: 'last_ac',
    primary: result.score,
    secondary: lastAcMs,
    solved,
    total_problems: totalProblems,
    raw_score: result.score,
    raw_max_score: result.max_score,
    points: result.score,
    tie_break_ms: lastAcMs,
    ...(resolvedLastAc !== undefined ? { last_ac_ms: resolvedLastAc } : {}),
    per_problem,
  };
}

export function compareScoredResults(a: ScoredResult, b: ScoredResult): number {
  if (a.mode === 'cf' && b.mode === 'cf') {
    return b.primary - a.primary || b.solved - a.solved || a.secondary - b.secondary || a.tie_break_ms - b.tie_break_ms;
  }
  return b.primary - a.primary || a.secondary - b.secondary || a.tie_break_ms - b.tie_break_ms;
}

export interface ContestBaseline {
  contest_id: string;
  contest_title: string;
  data_version: number;
  contest_revision: string;
  protocol_id: string;
  protocol_version: number;
  protocol_sha256: string;
  protocol_preset?: string;
  default_scoring_mode: ScoringMode;
  points_known?: boolean;
  total_problems?: number;
  official_run_count: number;
  environment: NormalizedEnvironmentKey;
}

export type ConsistencyMismatchCode =
  | 'protocol_mismatch'
  | 'data_version_mismatch'
  | 'contest_revision_mismatch'
  | 'environment_mismatch'
  | 'unknown_contest';

export interface ConsistencyReason {
  code: ConsistencyMismatchCode;
  label: string;
  expected?: string;
  actual?: string;
}

export interface ConsistencyCheck {
  status: 'consistent' | 'mismatch';
  contest_id: string;
  baseline?: ContestBaseline;
  reasons: ConsistencyReason[];
}

export function extractContestBaselines(officialResults: readonly NormalizedResult[]): ContestBaseline[] {
  const map = new Map<string, ContestBaseline>();
  for (const run of officialResults) {
    const existing = map.get(run.contest_id);
    if (!existing) {
      map.set(run.contest_id, {
        contest_id: run.contest_id,
        contest_title: run.contest_title,
        data_version: run.data_version,
        contest_revision: run.contest_revision,
        protocol_id: run.protocol_id,
        protocol_version: run.protocol_version,
        protocol_sha256: run.protocol_sha256,
        ...(run.protocol_preset ? { protocol_preset: run.protocol_preset } : {}),
        default_scoring_mode: run.scoring_mode ?? 'icpc',
        ...(run.points_known !== undefined ? { points_known: run.points_known } : {}),
        ...(run.total_problems !== undefined ? { total_problems: run.total_problems } : {}),
        official_run_count: 1,
        environment: resolveNormalizedEnvironment(run),
      });
    } else {
      existing.official_run_count += 1;
      if (run.total_problems !== undefined && existing.total_problems === undefined) {
        existing.total_problems = run.total_problems;
      }
    }
  }
  return [...map.values()];
}

export function verifyRunConsistency(
  run: NormalizedResult,
  baselines: readonly ContestBaseline[],
): ConsistencyCheck {
  const baseline = baselines.find(item => item.contest_id === run.contest_id);
  if (!baseline) {
    return {
      status: 'mismatch',
      contest_id: run.contest_id,
      reasons: [
        {
          code: 'unknown_contest',
          label: '未匹配到官方场次基线',
          actual: run.contest_id,
        },
      ],
    };
  }

  const reasons: ConsistencyReason[] = [];

  if (
    run.protocol_sha256 !== baseline.protocol_sha256 ||
    run.protocol_id !== baseline.protocol_id ||
    run.protocol_version !== baseline.protocol_version
  ) {
    reasons.push({
      code: 'protocol_mismatch',
      label: '评测协议摘要不一致',
      expected: `${baseline.protocol_id} v${baseline.protocol_version} (${shortId(baseline.protocol_sha256)})`,
      actual: `${run.protocol_id} v${run.protocol_version} (${shortId(run.protocol_sha256)})`,
    });
  }

  if (run.data_version !== baseline.data_version) {
    reasons.push({
      code: 'data_version_mismatch',
      label: '场次数据版本不一致',
      expected: `v${baseline.data_version}`,
      actual: `v${run.data_version}`,
    });
  }

  if (run.contest_revision !== baseline.contest_revision) {
    reasons.push({
      code: 'contest_revision_mismatch',
      label: '场次材料修订不一致',
      expected: shortId(baseline.contest_revision),
      actual: shortId(run.contest_revision),
    });
  }

  const runEnv = resolveNormalizedEnvironment(run);
  const baseEnv = baseline.environment;
  if (
    runEnv.backend !== baseEnv.backend ||
    runEnv.abi_profile !== baseEnv.abi_profile ||
    runEnv.topology !== baseEnv.topology ||
    runEnv.kernel_sha !== baseEnv.kernel_sha
  ) {
    const fmtEnv = (env: NormalizedEnvironmentKey) =>
      `${env.backend}/${env.abi_profile}/${env.topology}/${env.kernel_sha ? shortId(env.kernel_sha.replace(/^sha256:/, '')) : 'null'}`;
    reasons.push({
      code: 'environment_mismatch',
      label: '执行环境指纹不一致（禁止跨后端/内核/ABI/拓扑混榜）',
      expected: fmtEnv(baseEnv),
      actual: fmtEnv(runEnv),
    });
  }

  return {
    status: reasons.length === 0 ? 'consistent' : 'mismatch',
    contest_id: run.contest_id,
    baseline,
    reasons,
  };
}
