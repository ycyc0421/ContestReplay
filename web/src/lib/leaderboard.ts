import type { NormalizedResult, ScoringMode, SpeedTier } from './results-schema';
import {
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
}

export interface AuditedImport {
  result: NormalizedResult;
  consistency: ConsistencyCheck;
}

export interface LeaderboardEntry {
  result: NormalizedResult;
  scoring: ScoredResult;
  consistency?: ConsistencyCheck;
  isUnranked: boolean;
}

export interface LeaderboardRow extends LeaderboardEntry {
  rank: number | null;
  groupKey: string;
  groupLabel: string;
  variants: LeaderboardEntry[];
}

export interface LeaderboardOutput {
  baseline?: ContestBaseline;
  effectiveScoringMode: ScoringMode;
  rows: LeaderboardRow[];
  totalFilteredRuns: number;
  officialRunCount: number;
  consistentImportCount: number;
  mismatchedContestImports: AuditedImport[];
  otherContestImports: AuditedImport[];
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

function sortEntries(a: LeaderboardEntry, b: LeaderboardEntry): number {
  const aUnranked = a.isUnranked || Boolean(a.scoring.scoring_unavailable);
  const bUnranked = b.isUnranked || Boolean(b.scoring.scoring_unavailable);
  return (
    Number(aUnranked) - Number(bUnranked) ||
    compareScoredResults(a.scoring, b.scoring) ||
    a.result.run_id.localeCompare(b.result.run_id)
  );
}

export function auditImportedResults(
  importedResults: readonly NormalizedResult[],
  baselines: readonly ContestBaseline[],
): AuditedImport[] {
  return importedResults.map(result => ({
    result,
    consistency: verifyRunConsistency(result, baselines),
  }));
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
  const auditedImports = auditImportedResults(importedResults, baselines);
  const sameContestImports = auditedImports.filter(item => item.result.contest_id === activeContestId);
  const otherContestImports = auditedImports.filter(item => item.result.contest_id !== activeContestId);

  const consistentImports = sameContestImports.filter(item => item.consistency.status === 'consistent');
  const mismatchedContestImports = sameContestImports.filter(item => item.consistency.status === 'mismatch');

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

  // Deduplicate by run_id (prefer official if collision)
  const seenRunIds = new Set<string>();
  const rawEntries: LeaderboardEntry[] = [];

  for (const run of contestOfficial) {
    if (!passesFilters(run) || seenRunIds.has(run.run_id)) continue;
    seenRunIds.add(run.run_id);
    rawEntries.push({
      result: run,
      scoring: scoreResult(run, effectiveScoringMode),
      isUnranked: false,
    });
  }

  for (const item of consistentImports) {
    if (!passesFilters(item.result) || seenRunIds.has(item.result.run_id)) continue;
    seenRunIds.add(item.result.run_id);
    rawEntries.push({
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
      rawEntries.push({
        result: item.result,
        scoring: scoreResult(item.result, effectiveScoringMode),
        consistency: item.consistency,
        isUnranked: true,
      });
    }
  }

  const sorted = [...rawEntries].sort(sortEntries);

  const caveats: string[] = [];
  if (baseline?.points_known === false && effectiveScoringMode === 'cf') {
    caveats.push('该场次标注 points_known=false，Codeforces 积分模式无法精确重算，受影响条目不计正式名次。');
  }
  const unavailableCount = sorted.filter(e => e.scoring.scoring_unavailable).length;
  if (unavailableCount > 0 && caveats.length === 0) {
    caveats.push(
      `${unavailableCount} 个运行缺少 ${effectiveScoringMode.toUpperCase()} 口径所需的逐题分值权重，已标为未计名次并排在末尾。`,
    );
  }
  if (query.speedTrack === 'all' && sorted.some(e => e.result.model.speed_tier !== 'standard')) {
    caveats.push('当前视图同时包含 Standard 与 Fast/Ultrafast 加速档位，所有速度档位均已显式披露，可使用上方「速度赛道」筛选器单轨对比。');
  }

  if (query.viewMode === 'grouped') {
    // Policy C: Group by model family while keeping official vs imported distinct so imported self-runs
    // always remain immediately visible and clearly highlighted alongside official model representatives.
    const groups = new Map<string, { label: string; entries: LeaderboardEntry[] }>();
    for (const entry of sorted) {
      const bucketPrefix = entry.result.source === 'imported'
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
    let prev: LeaderboardEntry | undefined;

    const rows: LeaderboardRow[] = [...groups.entries()].map(([groupKey, group]) => {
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

    return {
      baseline,
      effectiveScoringMode,
      rows,
      totalFilteredRuns: sorted.length,
      officialRunCount: contestOfficial.length,
      consistentImportCount: consistentImports.length,
      mismatchedContestImports,
      otherContestImports,
      availableVendors,
      availableHarnesses,
      caveats,
    };
  }

  // Policy A: Flat factual view showing every single configuration row independently
  let rank = 0;
  let index = 0;
  let prev: LeaderboardEntry | undefined;

  const rows: LeaderboardRow[] = sorted.map(entry => {
    const unrankable = entry.isUnranked || Boolean(entry.scoring.scoring_unavailable);
    if (unrankable) {
      return {
        ...entry,
        rank: null,
        groupKey: entry.result.run_id,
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
      groupKey: entry.result.run_id,
      groupLabel: entry.result.modelFamily.label,
      variants: [entry],
    };
  });

  return {
    baseline,
    effectiveScoringMode,
    rows,
    totalFilteredRuns: sorted.length,
    officialRunCount: contestOfficial.length,
    consistentImportCount: consistentImports.length,
    mismatchedContestImports,
    otherContestImports,
    availableVendors,
    availableHarnesses,
    caveats,
  };
}
