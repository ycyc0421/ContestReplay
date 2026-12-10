import type { CatalogAgent, CatalogContest } from '@studio-api';
import { judgeKindLabels } from '@/lib/utils';

export type CatalogViewMode = 'grouped' | 'flat';
export type AgentSpeedFilter = 'all' | 'standard' | 'fast' | 'ultrafast';
export type AgentReadinessFilter = 'all' | 'ready' | 'attention';
export type ContestScoringFilter = 'all' | 'icpc' | 'ioi' | 'cf' | 'last_ac';
export type ContestReadinessFilter = 'all' | 'ready' | 'invalid';

export interface AgentFilterOptions {
  query?: string;
  speedTier?: AgentSpeedFilter;
  harness?: string;
  vendor?: string;
  status?: AgentReadinessFilter;
}

export interface ContestFilterOptions {
  query?: string;
  platform?: string;
  scoringMode?: ContestScoringFilter;
  status?: ContestReadinessFilter;
}

export interface AgentModelGroup {
  key: string;
  label: string;
  vendors: string[];
  harnesses: string[];
  efforts: string[];
  speedTiers: Array<'standard' | 'fast' | 'ultrafast'>;
  items: CatalogAgent[];
  validCount: number;
  invalidCount: number;
  legacyCount: number;
  unreadyCount: number;
}

export interface ContestScoringCount {
  mode: string;
  label: string;
  count: number;
}

export interface ContestPlatformGroup {
  key: string;
  label: string;
  items: CatalogContest[];
  validCount: number;
  invalidCount: number;
  scoringBreakdown: ContestScoringCount[];
  protocolPresets: string[];
  totalProblems: number;
}

export type GroupSelectionState = 'unchecked' | 'indeterminate' | 'checked';

export interface GroupSelectionSummary {
  state: GroupSelectionState;
  checkedCount: number;
  validCount: number;
  validPaths: string[];
  disabled: boolean;
}

export const CANONICAL_PLATFORMS = ['codeforces', 'qoj', 'vjudge', 'hydro', 'local'] as const;
export const CANONICAL_SPEED_TIERS = ['standard', 'fast', 'ultrafast'] as const;
export const CANONICAL_SCORING_MODES = ['icpc', 'ioi', 'cf'] as const;

const EFFORT_RANK: Record<string, number> = {
  default: 0,
  none: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
};

const SPEED_RANK: Record<string, number> = {
  standard: 0,
  fast: 1,
  ultrafast: 2,
};

const PLATFORM_RANK: Record<string, number> = {
  codeforces: 0,
  qoj: 1,
  vjudge: 2,
  hydro: 3,
  local: 4,
};

export const SCORING_MODE_LABELS: Record<string, string> = {
  icpc: 'ICPC',
  ioi: 'IOI',
  cf: 'CF',
  last_ac: 'Last AC',
};

export function formatScoringMode(mode?: string): string {
  if (!mode) return '默认计分';
  return SCORING_MODE_LABELS[mode.toLowerCase()] ?? mode.toUpperCase();
}

export function formatPlatformLabel(judgeKind: string): string {
  return judgeKindLabels[judgeKind] ?? judgeKind;
}

/**
 * Derive a stable model-family key and clean display label from an Agent's model string.
 * Examples:
 * - "gpt-5.3-codex" -> { key: "gpt-5.3-codex", label: "gpt-5.3-codex" }
 * - "openai/gpt-5.3-codex:fast" -> { key: "gpt-5.3-codex", label: "gpt-5.3-codex" }
 * - "anthropic/claude-sonnet-4-5-20250929" -> { key: "claude-sonnet-4-5", label: "claude-sonnet-4-5" }
 * - "google/gemini-2.5-pro-preview-06-05" -> { key: "gemini-2.5-pro", label: "gemini-2.5-pro" }
 */
export function deriveAgentModelFamily(model: string): { key: string; label: string } {
  const trimmed = model.trim();
  if (!trimmed) return { key: 'unknown-model', label: '未指定模型' };

  // Strip provider/router namespace prefixes (e.g. "openai/gpt-5.3-codex", "accounts/x/models/y")
  const slashParts = trimmed.split('/').filter(Boolean);
  let stem = slashParts.length > 0 ? slashParts[slashParts.length - 1]! : trimmed;

  // Strip routing/tier tag suffixes (e.g. ":fast", ":thinking", "@20250929")
  stem = stem.replace(/[:@][A-Za-z0-9._-]+$/, '');

  // Strip trailing snapshot date or release channel suffixes while preserving model version stems
  stem = stem
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-preview(?:-\d{2}-\d{2})?$/i, '')
    .replace(/-exp(?:-\d{2}-\d{2}|-\d{4})?$/i, '')
    .replace(/-latest$/i, '');

  const cleanLabel = stem.trim() || trimmed;
  return {
    key: cleanLabel.toLowerCase(),
    label: cleanLabel,
  };
}

export function isAgentReady(agent: CatalogAgent): boolean {
  if (!agent.valid) return false;
  if (agent.provider_mode === 'legacy_env') return false;
  if (!agent.provider_available) return false;
  if (agent.credential_ready === false) return false;
  return true;
}

export function isAgentAttention(agent: CatalogAgent): boolean {
  return !isAgentReady(agent);
}

export function filterCatalogAgents(
  agents: readonly CatalogAgent[],
  options: AgentFilterOptions,
): CatalogAgent[] {
  const query = (options.query ?? '').trim().toLowerCase();
  const speedTier = options.speedTier ?? 'all';
  const harness = options.harness ?? 'all';
  const vendor = options.vendor ?? 'all';
  const status = options.status ?? 'all';

  return agents.filter(agent => {
    if (query) {
      const family = deriveAgentModelFamily(agent.model);
      const haystack = [
        agent.id,
        agent.name ?? '',
        agent.model,
        family.label,
        agent.vendor ?? '',
        agent.harness,
        agent.provider ?? '',
        agent.reasoning_effort ?? '',
        agent.speed_tier ?? 'standard',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    if (speedTier !== 'all') {
      const effectiveSpeed = agent.speed_tier ?? 'standard';
      if (effectiveSpeed !== speedTier) return false;
    }

    if (harness !== 'all' && agent.harness !== harness) return false;
    if (vendor !== 'all' && agent.vendor !== vendor) return false;

    if (status === 'ready' && !isAgentReady(agent)) return false;
    if (status === 'attention' && !isAgentAttention(agent)) return false;

    return true;
  });
}

function compareAgentsWithinGroup(a: CatalogAgent, b: CatalogAgent): number {
  const effortA = EFFORT_RANK[(a.reasoning_effort ?? 'default').toLowerCase()] ?? 99;
  const effortB = EFFORT_RANK[(b.reasoning_effort ?? 'default').toLowerCase()] ?? 99;
  if (effortA !== effortB) return effortA - effortB;

  const speedA = SPEED_RANK[(a.speed_tier ?? 'standard').toLowerCase()] ?? 99;
  const speedB = SPEED_RANK[(b.speed_tier ?? 'standard').toLowerCase()] ?? 99;
  if (speedA !== speedB) return speedA - speedB;

  const harnessCmp = a.harness.localeCompare(b.harness, 'en', { sensitivity: 'base' });
  if (harnessCmp !== 0) return harnessCmp;

  const labelA = (a.name?.trim() || a.id);
  const labelB = (b.name?.trim() || b.id);
  const nameCmp = labelA.localeCompare(labelB, 'en', { numeric: true, sensitivity: 'base' });
  if (nameCmp !== 0) return nameCmp;

  return a.path.localeCompare(b.path, 'en');
}

export function groupAgentsByModelFamily(agents: readonly CatalogAgent[]): AgentModelGroup[] {
  const map = new Map<string, { label: string; items: CatalogAgent[] }>();

  for (const agent of agents) {
    const { key, label } = deriveAgentModelFamily(agent.model);
    const existing = map.get(key);
    if (existing) {
      existing.items.push(agent);
    } else {
      map.set(key, { label, items: [agent] });
    }
  }

  const groups: AgentModelGroup[] = [];
  for (const [key, entry] of map.entries()) {
    const items = [...entry.items].sort(compareAgentsWithinGroup);
    const vendorSet = new Set<string>();
    const harnessSet = new Set<string>();
    const effortSet = new Set<string>();
    const speedSet = new Set<'standard' | 'fast' | 'ultrafast'>();

    let validCount = 0;
    let invalidCount = 0;
    let legacyCount = 0;
    let unreadyCount = 0;

    for (const agent of items) {
      if (agent.vendor) vendorSet.add(agent.vendor);
      harnessSet.add(agent.harness);
      if (agent.reasoning_effort && agent.reasoning_effort !== 'default') {
        effortSet.add(agent.reasoning_effort);
      }
      speedSet.add(agent.speed_tier ?? 'standard');

      if (agent.valid) validCount += 1;
      else invalidCount += 1;

      if (agent.provider_mode === 'legacy_env') legacyCount += 1;
      else if (agent.valid && (!agent.provider_available || agent.credential_ready === false)) {
        unreadyCount += 1;
      }
    }

    const efforts = [...effortSet].sort(
      (a, b) => (EFFORT_RANK[a.toLowerCase()] ?? 99) - (EFFORT_RANK[b.toLowerCase()] ?? 99) || a.localeCompare(b),
    );
    const speedTiers = [...speedSet].sort(
      (a, b) => (SPEED_RANK[a] ?? 99) - (SPEED_RANK[b] ?? 99),
    );

    groups.push({
      key,
      label: entry.label,
      vendors: [...vendorSet].sort((a, b) => a.localeCompare(b, 'en')),
      harnesses: [...harnessSet].sort((a, b) => a.localeCompare(b, 'en')),
      efforts,
      speedTiers,
      items,
      validCount,
      invalidCount,
      legacyCount,
      unreadyCount,
    });
  }

  return groups.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true, sensitivity: 'base' }));
}

export function filterCatalogContests(
  contests: readonly CatalogContest[],
  options: ContestFilterOptions,
): CatalogContest[] {
  const query = (options.query ?? '').trim().toLowerCase();
  const platform = options.platform ?? 'all';
  const scoringMode = options.scoringMode ?? 'all';
  const status = options.status ?? 'all';

  return contests.filter(contest => {
    if (query) {
      const platformLabel = formatPlatformLabel(contest.judge_kind);
      const haystack = [
        contest.id,
        contest.title,
        contest.judge_kind,
        platformLabel,
        contest.scoring_mode ?? '',
        formatScoringMode(contest.scoring_mode),
        contest.protocol_preset ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    if (platform !== 'all' && contest.judge_kind !== platform) return false;

    if (scoringMode !== 'all') {
      if ((contest.scoring_mode ?? '').toLowerCase() !== scoringMode) return false;
    }

    if (status === 'ready' && !contest.valid) return false;
    if (status === 'invalid' && contest.valid) return false;

    return true;
  });
}

function compareContestsWithinGroup(a: CatalogContest, b: CatalogContest): number {
  const titleCmp = a.title.localeCompare(b.title, 'zh-CN', { numeric: true, sensitivity: 'base' });
  if (titleCmp !== 0) return titleCmp;
  const idCmp = a.id.localeCompare(b.id, 'en', { numeric: true, sensitivity: 'base' });
  if (idCmp !== 0) return idCmp;
  return a.path.localeCompare(b.path, 'en');
}

export function groupContestsByPlatform(contests: readonly CatalogContest[]): ContestPlatformGroup[] {
  const map = new Map<string, CatalogContest[]>();

  for (const contest of contests) {
    const key = contest.judge_kind || 'local';
    const list = map.get(key);
    if (list) list.push(contest);
    else map.set(key, [contest]);
  }

  const groups: ContestPlatformGroup[] = [];
  for (const [key, rawItems] of map.entries()) {
    const items = [...rawItems].sort(compareContestsWithinGroup);
    const scoringCounts = new Map<string, number>();
    const presetSet = new Set<string>();
    let validCount = 0;
    let invalidCount = 0;
    let totalProblems = 0;

    for (const contest of items) {
      if (contest.valid) validCount += 1;
      else invalidCount += 1;
      totalProblems += contest.problem_count;
      const modeKey = (contest.scoring_mode ?? 'default').toLowerCase();
      scoringCounts.set(modeKey, (scoringCounts.get(modeKey) ?? 0) + 1);
      if (contest.protocol_preset) presetSet.add(contest.protocol_preset);
    }

    const scoringBreakdown: ContestScoringCount[] = [...scoringCounts.entries()]
      .map(([mode, count]) => ({
        mode,
        label: mode === 'default' ? '默认' : formatScoringMode(mode),
        count,
      }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'en'));

    groups.push({
      key,
      label: formatPlatformLabel(key),
      items,
      validCount,
      invalidCount,
      scoringBreakdown,
      protocolPresets: [...presetSet].sort((a, b) => a.localeCompare(b, 'en')),
      totalProblems,
    });
  }

  return groups.sort((a, b) => {
    const rankA = PLATFORM_RANK[a.key] ?? 99;
    const rankB = PLATFORM_RANK[b.key] ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    return a.label.localeCompare(b.label, 'en', { sensitivity: 'base' });
  });
}

/**
 * Default to grouped mode when at least 2 items share a group, keeping small workspaces flat & effortless.
 */
export function shouldDefaultGrouped(groups: ReadonlyArray<{ items: readonly unknown[] }>): boolean {
  return groups.some(group => group.items.length >= 2);
}

/**
 * Compute tri-state checkbox metadata for a group of catalog items.
 */
export function getGroupSelectionSummary<T extends { path: string; valid: boolean }>(
  items: readonly T[],
  selected: ReadonlySet<string>,
): GroupSelectionSummary {
  const validPaths = items.filter(item => item.valid).map(item => item.path);
  const validCount = validPaths.length;
  let checkedCount = 0;
  for (const path of validPaths) {
    if (selected.has(path)) checkedCount += 1;
  }

  const state: GroupSelectionState =
    validCount === 0 || checkedCount === 0
      ? 'unchecked'
      : checkedCount === validCount
        ? 'checked'
        : 'indeterminate';

  return {
    state,
    checkedCount,
    validCount,
    validPaths,
    disabled: validCount === 0,
  };
}

/**
 * Return ordered platform keys to render as quick filter chips:
 * canonical platforms plus any custom platforms present in the workspace.
 */
export function collectContestPlatforms(contests: readonly CatalogContest[]): string[] {
  const seen = new Set<string>(CANONICAL_PLATFORMS);
  const extras: string[] = [];
  for (const contest of contests) {
    if (contest.judge_kind && !seen.has(contest.judge_kind)) {
      seen.add(contest.judge_kind);
      extras.push(contest.judge_kind);
    }
  }
  extras.sort((a, b) => a.localeCompare(b, 'en'));
  return [...CANONICAL_PLATFORMS, ...extras];
}
