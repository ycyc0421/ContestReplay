import {
  computeResultFingerprint,
  resolveNormalizedEnvironment,
  type DuplicateRunConflict,
  type NormalizedResult,
  type ScoringMode,
  type SpeedTier,
} from './results-schema';
import {
  compareProblemIds,
  compareScoredResults,
  scoreResult,
  verifyRunConsistency,
  type ConsistencyCheck,
  type ContestBaseline,
  type ScoredResult,
} from './scoring';

export type LeaderboardViewMode = 'grouped' | 'flat';
export type SpeedTrackFilter = 'all' | 'standard' | 'accelerated';
export type ScoringFilter = 'auto' | ScoringMode;

export interface LeaderboardQuery {
  contestId: string;
  viewMode: LeaderboardViewMode;
  speedTrack: SpeedTrackFilter;
  scoringMode: ScoringFilter;
  vendor: string; // 'all' or specific vendor
  harness: string; // 'all' or specific harness kind
  search: string;
  includeInconsistentImports: boolean;
  knownProblemIds?: readonly string[];
}

export interface AuditedImport {
  result: NormalizedResult;
  consistency: ConsistencyCheck;
}

export interface ImportInspectionResult {
  items: AuditedImport[];
  conflicts: DuplicateRunConflict[];
}

/** Single scored run (one execution) */
export interface ScoredRun {
  result: NormalizedResult;
  scoring: ScoredResult;
  consistency?: ConsistencyCheck;
  isUnranked: boolean;
}

/**
 * Policy A — Layer 1 (Always-on Repeat Run Aggregation):
 * Runs sharing (source, contest_id, agent_revision, environment, consistency_bucket) are aggregated
 * into ONE entrant config entry, sorted best-first under the active scoring mode.
 * Representative run defaults to Best Run (`runs[0]`).
 */
export interface EntrantConfigEntry {
  configKey: string;
  runs: ScoredRun[];
  bestRun: ScoredRun;
  // Ergonomic aliases pointing to bestRun
  result: NormalizedResult;
  scoring: ScoredResult;
  consistency?: ConsistencyCheck;
  isUnranked: boolean;
}

/** Backwards-compatible alias */
export type LeaderboardEntry = EntrantConfigEntry;

export interface LeaderboardRow extends EntrantConfigEntry {
  rank: number | null;
  groupKey: string;
  groupLabel: string;
  /**
   * Layer 2 (School Rank vs Team Rank):
   * - In School Rank (`grouped`): all distinct entrant configs for this model family, sorted best-first.
   * - In Team Rank (`flat`): single-element array `[self]`.
   */
  variants: EntrantConfigEntry[];
}

export interface FirstBloodRecord {
  time_ms: number;
  run_ids: string[];
}

export interface ProblemColumnStats {
  problem_id: string;
  ac_configs: number;
  total_configs: number;
  total_submissions: number;
}

export interface BoardSummaryStats {
  distinct_models: number;
  total_configs: number;
  ranked_configs: number;
  total_runs: number;
  avg_primary: number;
  avg_secondary: number;
}

export interface LeaderboardOutput {
  baseline?: ContestBaseline;
  effectiveScoringMode: ScoringMode;
  problemIds: string[];
  rows: LeaderboardRow[];
  firstBloodByProblem: Record<string, FirstBloodRecord>;
  problemStats: Record<string, ProblemColumnStats>;
  summaryStats: BoardSummaryStats;
  totalFilteredConfigs: number;
  totalFilteredRuns: number;
  officialRunCount: number;
  consistentImportCount: number;
  mismatchedContestImports: AuditedImport[];
  otherContestImports: AuditedImport[];
  duplicateConflicts: DuplicateRunConflict[];
  availableVendors: string[];
  availableHarnesses: string[];
  caveats: string[];
}

export function matchesSpeedTrack(tier: SpeedTier, track: SpeedTrackFilter): boolean {
  if (track === 'all') return true;
  if (track === 'standard') return tier === 'standard';
  return tier === 'fast' || tier === 'ultrafast';
}

function matchesSearch(run: NormalizedResult, needle: string): boolean {
  if (!needle) return true;
  const hay = [
    run.agent_name,
    run.agent_id,
    run.model.requested,
    run.modelFamily.label,
    run.model.vendor ?? '',
    run.model.reasoning_effort ?? 'default',
    run.model.speed_tier,
    run.harness.kind,
    run.agent_revision.slice(0, 8),
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(needle);
}

function sortScoredRuns(a: ScoredRun, b: ScoredRun): number {
  const aUnranked = a.isUnranked || Boolean(a.scoring.scoring_unavailable);
  const bUnranked = b.isUnranked || Boolean(b.scoring.scoring_unavailable);
  return (
    Number(aUnranked) - Number(bUnranked) ||
    compareScoredResults(a.scoring, b.scoring) ||
    a.result.run_id.localeCompare(b.result.run_id)
  );
}

function sortConfigEntries(a: EntrantConfigEntry, b: EntrantConfigEntry): number {
  return sortScoredRuns(a.bestRun, b.bestRun);
}

/**
 * Inspect imported runs against official runs and within the imported bundle itself,
 * deduplicating duplicate run_ids while explicitly distinguishing identical duplicates
 * from conflicting content so no conflict is silently swallowed and React keys stay unique.
 */
export function inspectImportedResults(
  importedResults: readonly NormalizedResult[],
  officialResults: readonly NormalizedResult[],
  baselines: readonly ContestBaseline[],
): ImportInspectionResult {
  const officialById = new Map<string, { result: NormalizedResult; fp: string }>();
  for (const run of officialResults) {
    if (!officialById.has(run.run_id)) {
      officialById.set(run.run_id, { result: run, fp: computeResultFingerprint(run) });
    }
  }

  const seenImportById = new Map<string, { result: NormalizedResult; fp: string }>();
  const items: AuditedImport[] = [];
  const conflicts: DuplicateRunConflict[] = [];

  for (const run of importedResults) {
    const fp = computeResultFingerprint(run);
    const officialMatch = officialById.get(run.run_id);
    if (officialMatch) {
      const identical = officialMatch.fp === fp;
      conflicts.push({
        run_id: run.run_id,
        kind: identical ? 'collides_with_official_identical' : 'collides_with_official_conflict',
        kept_source: 'official',
        existing_agent_name: officialMatch.result.agent_name,
        dropped_agent_name: run.agent_name,
        contest_id: run.contest_id,
        summary: identical
          ? `导入的 run_id（${run.run_id.slice(0, 8)}）与官方榜单记录完全一致，已保留官方条目避免重复。`
          : `导入的 run_id（${run.run_id.slice(0, 8)}）与官方条目「${officialMatch.result.agent_name}」存在内容冲突，已保留官方数据并忽略冲突导入。`,
      });
      continue;
    }

    const importMatch = seenImportById.get(run.run_id);
    if (importMatch) {
      const identical = importMatch.fp === fp;
      conflicts.push({
        run_id: run.run_id,
        kind: identical ? 'within_import_identical' : 'within_import_conflict',
        kept_source: 'imported',
        existing_agent_name: importMatch.result.agent_name,
        dropped_agent_name: run.agent_name,
        contest_id: run.contest_id,
        summary: identical
          ? `导入文件内存在内容一致的重复 run_id（${run.run_id.slice(0, 8)}），已自动去重保留首条记录。`
          : `导入文件内存在内容冲突的重复 run_id（${run.run_id.slice(0, 8)}）：「${run.agent_name}」与先载入的「${importMatch.result.agent_name}」内容不一致，已忽略冲突条目。`,
      });
      continue;
    }

    seenImportById.set(run.run_id, { result: run, fp });
    items.push({
      result: run,
      consistency: verifyRunConsistency(run, baselines),
    });
  }

  return { items, conflicts };
}

export function auditImportedResults(
  importedResults: readonly NormalizedResult[],
  baselines: readonly ContestBaseline[],
  officialResults: readonly NormalizedResult[] = [],
): AuditedImport[] {
  return inspectImportedResults(importedResults, officialResults, baselines).items;
}

/**
 * Policy A — Layer 1 Repeat Run Aggregation:
 * Group runs sharing `(source, contest_id, agent_revision, environment, consistency_bucket)` into
 * a single `EntrantConfigEntry`, sorted best-first under active scoring mode.
 */
function aggregateRepeatRuns(runs: readonly ScoredRun[]): EntrantConfigEntry[] {
  const buckets = new Map<string, ScoredRun[]>();

  for (const run of runs) {
    const consistencyBucket =
      run.result.source === 'imported'
        ? (run.isUnranked ? 'imported-mismatch' : 'imported')
        : 'official';
    const env = resolveNormalizedEnvironment(run.result);
    const environmentKey = [env.backend, env.abi_profile, env.topology, env.kernel_sha].join('|');
    const configKey = `${consistencyBucket}:${run.result.contest_id}:${run.result.agent_revision}:${environmentKey}`;
    const list = buckets.get(configKey);
    if (list) list.push(run);
    else buckets.set(configKey, [run]);
  }

  const entries: EntrantConfigEntry[] = [];
  for (const [configKey, groupRuns] of buckets) {
    const sortedRuns = [...groupRuns].sort(sortScoredRuns);
    const bestRun = sortedRuns[0]!;
    entries.push({
      configKey,
      runs: sortedRuns,
      bestRun,
      result: bestRun.result,
      scoring: bestRun.scoring,
      ...(bestRun.consistency ? { consistency: bestRun.consistency } : {}),
      isUnranked: bestRun.isUnranked,
    });
  }

  return entries.sort(sortConfigEntries);
}

function getFirstBloodTimeMs(
  run: ScoredRun,
  problemId: string,
  mode: ScoringMode,
): number | undefined {
  const pb = run.scoring.per_problem[problemId];
  if (!pb) return undefined;
  if (mode === 'ioi') {
    if (pb.solved && pb.first_ac_ms !== undefined) return pb.first_ac_ms;
    if (pb.max_points !== undefined && pb.max_points > 0 && pb.points >= pb.max_points && pb.best_score_ms !== undefined) {
      return pb.best_score_ms;
    }
    return undefined;
  }
  return pb.solved ? pb.first_ac_ms : undefined;
}

export function buildLeaderboard(
  officialResults: readonly NormalizedResult[],
  importedResults: readonly NormalizedResult[],
  baselines: readonly ContestBaseline[],
  query: LeaderboardQuery,
): LeaderboardOutput {
  const baseline = baselines.find(item => item.contest_id === query.contestId) ?? baselines[0];
  const activeContestId = baseline?.contest_id ?? query.contestId;
  const effectiveScoringMode: ScoringMode =
    query.scoringMode === 'auto' ? (baseline?.default_scoring_mode ?? 'icpc') : query.scoringMode;

  const contestOfficial = officialResults.filter(run => run.contest_id === activeContestId);
  const inspected = inspectImportedResults(importedResults, officialResults, baselines);
  const auditedImports = inspected.items;
  const duplicateConflicts = inspected.conflicts;

  const sameContestImports = auditedImports.filter(item => item.result.contest_id === activeContestId);
  const otherContestImports = auditedImports.filter(item => item.result.contest_id !== activeContestId);

  const consistentImports = sameContestImports.filter(item => item.consistency.status === 'consistent');
  const mismatchedContestImports = sameContestImports.filter(item => item.consistency.status === 'mismatch');

  // Derive ordered problem IDs from dataset-meta + all contest submissions (stable even while searching)
  const problemSet = new Set<string>(query.knownProblemIds ?? []);
  for (const run of contestOfficial) {
    for (const sub of run.submissions) problemSet.add(sub.problem_id);
  }
  for (const item of sameContestImports) {
    for (const sub of item.result.submissions) problemSet.add(sub.problem_id);
  }
  const problemIds = [...problemSet].sort(compareProblemIds);

  const allPoolForFacets = [
    ...contestOfficial,
    ...consistentImports.map(item => item.result),
    ...(query.includeInconsistentImports ? mismatchedContestImports.map(item => item.result) : []),
  ];

  const availableVendors = [...new Set(allPoolForFacets.map(r => r.model.vendor).filter((v): v is string => Boolean(v)))].sort();
  const availableHarnesses = [...new Set(allPoolForFacets.map(r => r.harness.kind))].sort();

  const needle = query.search.trim().toLowerCase();
  const passesFilters = (run: NormalizedResult) => {
    if (!matchesSpeedTrack(run.model.speed_tier, query.speedTrack)) return false;
    if (query.vendor !== 'all' && (run.model.vendor ?? '') !== query.vendor) return false;
    if (query.harness !== 'all' && run.harness.kind !== query.harness) return false;
    if (!matchesSearch(run, needle)) return false;
    return true;
  };

  // Deduplicate official runs by run_id (defensive)
  const seenRunIds = new Set<string>();
  const rawScoredRuns: ScoredRun[] = [];

  for (const run of contestOfficial) {
    if (!passesFilters(run) || seenRunIds.has(run.run_id)) continue;
    seenRunIds.add(run.run_id);
    rawScoredRuns.push({
      result: run,
      scoring: scoreResult(run, effectiveScoringMode),
      isUnranked: false,
    });
  }

  for (const item of consistentImports) {
    if (!passesFilters(item.result) || seenRunIds.has(item.result.run_id)) continue;
    seenRunIds.add(item.result.run_id);
    rawScoredRuns.push({
      result: item.result,
      scoring: scoreResult(item.result, effectiveScoringMode),
      consistency: item.consistency,
      isUnranked: false,
    });
  }

  if (query.includeInconsistentImports) {
    for (const item of mismatchedContestImports) {
      if (!passesFilters(item.result) || seenRunIds.has(item.result.run_id)) continue;
      seenRunIds.add(item.result.run_id);
      rawScoredRuns.push({
        result: item.result,
        scoring: scoreResult(item.result, effectiveScoringMode),
        consistency: item.consistency,
        isUnranked: true,
      });
    }
  }

  // Layer 1: Always-on Repeat Run Aggregation (Best Run default)
  const configEntries = aggregateRepeatRuns(rawScoredRuns);

  const caveats: string[] = [];
  if (baseline?.points_known === false && effectiveScoringMode === 'cf') {
    caveats.push('该场次标注 points_known=false，Codeforces 积分模式无法精确重算，受影响条目不计正式名次。');
  }
  const unavailableCount = configEntries.filter(e => e.scoring.scoring_unavailable).length;
  if (unavailableCount > 0 && caveats.length === 0) {
    caveats.push(
      `${unavailableCount} 组配置缺少 ${effectiveScoringMode.toUpperCase()} 口径所需的逐题分值权重，已标为未计名次并排在末尾。`,
    );
  }

  // Layer 2: School Rank (`grouped`) vs Team Rank (`flat`)
  let rows: LeaderboardRow[];
  if (query.viewMode === 'grouped') {
    const groups = new Map<string, { label: string; entries: EntrantConfigEntry[] }>();
    for (const entry of configEntries) {
      const bucketPrefix =
        entry.result.source === 'imported'
          ? (entry.isUnranked ? 'imported-mismatch' : 'imported')
          : 'official';
      const groupKey = `${bucketPrefix}:${entry.result.modelFamily.key}`;
      const existing = groups.get(groupKey);
      if (existing) {
        existing.entries.push(entry);
      } else {
        groups.set(groupKey, {
          label: entry.result.modelFamily.label,
          entries: [entry],
        });
      }
    }

    let rank = 0;
    let index = 0;
    let prev: EntrantConfigEntry | undefined;

    rows = [...groups.entries()].map(([groupKey, group]) => {
      const primary = group.entries[0]!;
      const unrankable = primary.isUnranked || Boolean(primary.scoring.scoring_unavailable);
      if (unrankable) {
        return {
          ...primary,
          rank: null,
          groupKey,
          groupLabel: group.label,
          variants: group.entries,
        };
      }
      index += 1;
      if (!prev || compareScoredResults(prev.scoring, primary.scoring) !== 0) {
        rank = index;
      }
      prev = primary;
      return {
        ...primary,
        rank,
        groupKey,
        groupLabel: group.label,
        variants: group.entries,
      };
    });
  } else {
    let rank = 0;
    let index = 0;
    let prev: EntrantConfigEntry | undefined;

    rows = configEntries.map(entry => {
      const unrankable = entry.isUnranked || Boolean(entry.scoring.scoring_unavailable);
      if (unrankable) {
        return {
          ...entry,
          rank: null,
          groupKey: entry.configKey,
          groupLabel: entry.result.modelFamily.label,
          variants: [entry],
        };
      }
      index += 1;
      if (!prev || compareScoredResults(prev.scoring, entry.scoring) !== 0) {
        rank = index;
      }
      prev = entry;
      return {
        ...entry,
        rank,
        groupKey: entry.configKey,
        groupLabel: entry.result.modelFamily.label,
        variants: [entry],
      };
    });
  }

  // Compute First Blood per problem across ranked entries (ties share First Blood)
  const firstBloodByProblem: Record<string, FirstBloodRecord> = {};
  const rankedRows = rows.filter(r => r.rank !== null);
  for (const pid of problemIds) {
    let bestTime = Number.POSITIVE_INFINITY;
    let winners: string[] = [];
    for (const row of rankedRows) {
      const t = getFirstBloodTimeMs(row.bestRun, pid, effectiveScoringMode);
      if (t === undefined) continue;
      if (t < bestTime) {
        bestTime = t;
        winners = [row.result.run_id];
      } else if (t === bestTime) {
        winners.push(row.result.run_id);
      }
    }
    if (winners.length > 0 && Number.isFinite(bestTime)) {
      firstBloodByProblem[pid] = { time_ms: bestTime, run_ids: winners };
    }
  }

  // Compute per-problem AC / total attempts statistics across all filtered configs
  const rankedConfigs = configEntries.filter(e => !e.isUnranked && !e.scoring.scoring_unavailable);
  const problemStats: Record<string, ProblemColumnStats> = {};
  for (const pid of problemIds) {
    let acConfigs = 0;
    let totalSubmissions = 0;
    for (const cfg of configEntries) {
      const pb = cfg.scoring.per_problem[pid];
      if (!pb) continue;
      totalSubmissions += pb.total_attempts;
      const isFull =
        effectiveScoringMode === 'ioi'
          ? pb.solved || (pb.max_points !== undefined && pb.max_points > 0 && pb.points >= pb.max_points)
          : pb.solved;
      if (isFull) acConfigs += 1;
    }
    problemStats[pid] = {
      problem_id: pid,
      ac_configs: acConfigs,
      total_configs: configEntries.length,
      total_submissions: totalSubmissions,
    };
  }

  const distinctModelKeys = new Set(
    configEntries.filter(c => !c.isUnranked).map(c => `${c.result.source}:${c.result.modelFamily.key}`),
  );
  const avgPrimary =
    rankedConfigs.length > 0
      ? Math.round((rankedConfigs.reduce((acc, c) => acc + c.scoring.primary, 0) / rankedConfigs.length) * 10) / 10
      : 0;
  const avgSecondary =
    rankedConfigs.length > 0
      ? Math.round(
          rankedConfigs.reduce(
            (acc, c) =>
              acc +
              (effectiveScoringMode === 'icpc'
                ? (c.scoring.penalty_minutes ?? c.scoring.secondary)
                : Math.floor(c.scoring.tie_break_ms / 60_000)),
            0,
          ) / rankedConfigs.length,
        )
      : 0;

  return {
    baseline,
    effectiveScoringMode,
    problemIds,
    rows,
    firstBloodByProblem,
    problemStats,
    summaryStats: {
      distinct_models: distinctModelKeys.size,
      total_configs: configEntries.length,
      ranked_configs: rankedConfigs.length,
      total_runs: rawScoredRuns.length,
      avg_primary: avgPrimary,
      avg_secondary: avgSecondary,
    },
    totalFilteredConfigs: configEntries.length,
    totalFilteredRuns: rawScoredRuns.length,
    officialRunCount: contestOfficial.length,
    consistentImportCount: consistentImports.length,
    mismatchedContestImports,
    otherContestImports,
    duplicateConflicts,
    availableVendors,
    availableHarnesses,
    caveats,
  };
}
