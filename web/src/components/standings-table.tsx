import { Fragment, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Info,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DatasetMeta, ScoringMode, SpeedTier } from '@web/lib/results-schema';
import type {
  EntrantConfigEntry,
  LeaderboardOutput,
  LeaderboardViewMode,
  ScoredRun,
} from '@web/lib/leaderboard';
import { cn, formatDuration, formatNumber, shortId } from '@web/lib/utils';
import { Badge, Button, Card } from './ui';
import { VendorIcon } from './vendor-icon';
import { ProblemCellPopover } from './problem-cell-popover';
import { EntrantRunsPopover } from './entrant-runs-popover';

function formatModelDisplayName(entry: EntrantConfigEntry, viewMode: LeaderboardViewMode): string {
  const res = entry.result;
  if (res.source === 'imported' || viewMode === 'flat') {
    return res.agent_name;
  }
  // Extract crisp model title before " · " when present (e.g. "GPT-5.3 Codex · High (Fast)" -> "GPT-5.3 Codex")
  const sepIdx = res.agent_name.indexOf(' · ');
  if (sepIdx > 0) return res.agent_name.slice(0, sepIdx);
  return res.modelFamily.label;
}

function formatShortHarness(kind: string): string {
  if (kind === 'builtin-responses') return 'builtin';
  return kind;
}

function speedChipClass(tier: SpeedTier): string {
  if (tier === 'fast') {
    return 'border-[var(--xcpc-fast-border)] bg-[var(--xcpc-fast-bg)] text-[var(--xcpc-fast-ink)]';
  }
  if (tier === 'ultrafast') {
    return 'border-[var(--xcpc-ultra-border)] bg-[var(--xcpc-ultra-bg)] text-[var(--xcpc-ultra-ink)]';
  }
  return 'border-border bg-surface-subtle text-ink-secondary';
}

function medalClassForRank(rank: number | null, totalRanked: number): string {
  if (rank === null || rank <= 0) return '';
  if (rank === 1) return 'xcpc-medal-gold';
  if (totalRanked >= 5) {
    if (rank <= 3) return 'xcpc-medal-silver';
    if (rank <= 5) return 'xcpc-medal-bronze';
    return '';
  }
  if (rank === 2) return 'xcpc-medal-silver';
  if (rank === 3) return 'xcpc-medal-bronze';
  return '';
}

function formatSecondaryCell(run: ScoredRun, mode: ScoringMode): string {
  if (run.scoring.scoring_unavailable) return '—';
  if (mode === 'icpc') return String(run.scoring.penalty_minutes ?? run.scoring.secondary);
  if (mode === 'ioi') return formatDuration(run.scoring.tie_break_ms, true);
  return formatDuration(run.scoring.last_ac_ms ?? run.scoring.tie_break_ms, true);
}

function scoringSubtitleFor(mode: ScoringMode): string {
  switch (mode) {
    case 'icpc':
      return '罚时制（每次错误提交 +20 min，CE 不计罚时）';
    case 'cf':
      return 'Codeforces 动态衰减积分（按题目满分权重实时重算）';
    case 'ioi':
      return 'IOI 子任务部分分（取各题历史最高得分之和）';
    case 'last_ac':
      return '按原始分与最后 AC 时间排序';
  }
}

export interface StandingsViewProps {
  output: LeaderboardOutput;
  datasetMeta?: DatasetMeta;
  viewMode: LeaderboardViewMode;
  includeInconsistentImports: boolean;
  onIncludeInconsistentChange: (value: boolean) => void;
  selectedRaceIds: ReadonlySet<string>;
  onToggleRaceRun: (runId: string) => void;
  onOpenImport: () => void;
  onClearImports: () => void;
  onSwitchContest: (contestId: string) => void;
  auditOpen: boolean;
  onAuditOpenChange: (open: boolean) => void;
}

export function StandingsView({
  output,
  datasetMeta,
  viewMode,
  includeInconsistentImports,
  onIncludeInconsistentChange,
  selectedRaceIds,
  onToggleRaceRun,
  onOpenImport,
  onClearImports,
  onSwitchContest,
  auditOpen,
  onAuditOpenChange,
}: StandingsViewProps) {
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [selectedRunByConfig, setSelectedRunByConfig] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const toggleGroup = (key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const resolveActiveRun = (config: EntrantConfigEntry): { run: ScoredRun; index: number } => {
    const selectedId = selectedRunByConfig[config.configKey];
    if (selectedId) {
      const idx = config.runs.findIndex(r => r.result.run_id === selectedId);
      if (idx >= 0) return { run: config.runs[idx]!, index: idx };
    }
    return { run: config.bestRun, index: 0 };
  };

  const copyDigest = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(label);
      window.setTimeout(() => setCopiedKey(curr => (curr === label ? null : curr)), 1600);
    } catch {
      // Clipboard may be unavailable
    }
  };

  const mode = output.effectiveScoringMode;
  const isIcpc = mode === 'icpc';
  const isIoi = mode === 'ioi';
  const baseline = output.baseline;
  const contestMeta = baseline ? datasetMeta?.contests?.[baseline.contest_id] : undefined;
  const rankedRowCount = output.rows.filter(r => r.rank !== null).length;

  // Dynamic problem column width: 10 problems fit comfortably inside 1440px (84px each); fewer problems expand gently
  const problemColWidth = output.problemIds.length <= 4 ? 136 : output.problemIds.length <= 6 ? 112 : 84;
  const tableMinWidth = 46 + 288 + 56 + 64 + output.problemIds.length * problemColWidth + 46;

  return (
    <div className="space-y-3">
      {/* Compact Board Head Strip (Title + Scoring Rule + Legend) */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 min-w-0">
          <h1 className="text-[16px] font-bold tracking-[-0.015em] text-foreground">
            {baseline?.contest_title ?? '公开算法竞赛评测榜单'}
          </h1>
          <span className="text-[12.5px] text-ink-secondary">
            {contestMeta?.subtitle ? `${contestMeta.subtitle} · ` : ''}
            {scoringSubtitleFor(mode)}
          </span>
          {output.consistentImportCount > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-flex items-center rounded-[2px] border border-[var(--xcpc-imp-border)] bg-[var(--xcpc-imp-bg)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--xcpc-imp-ink)]">
                已并入 {output.consistentImportCount} 条自跑
              </span>
              <button
                type="button"
                onClick={onClearImports}
                className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Trash2 className="size-3" />
                <span>清空导入</span>
              </button>
            </span>
          )}
        </div>

        {/* Compact XCPC Legend */}
        <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-secondary" aria-label="题格图例">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-[2px] border border-[var(--xcpc-fb-border)] bg-[var(--xcpc-fb-bg)]" />
            <span>一血</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-[2px] border border-[var(--xcpc-ac-border)] bg-[var(--xcpc-ac-bg)]" />
            <span>{isIoi ? '满分' : isIcpc ? '通过 (+试错 / 分钟)' : '通过 (分 / 分钟)'}</span>
          </span>
          {isIoi && (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block size-2.5 rounded-[2px] border border-[var(--xcpc-partial-border)] bg-[var(--xcpc-partial-bg)]" />
              <span>部分分</span>
            </span>
          )}
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-[2px] border border-[var(--xcpc-wa-border)] bg-[var(--xcpc-wa-bg)]" />
            <span>未过 (-试错)</span>
          </span>
          {viewMode === 'grouped' && (
            <span className="inline-flex items-center gap-1">
              <span className="font-mono font-semibold text-muted-foreground">*</span>
              <span>展开变体（不占主名次）</span>
            </span>
          )}
        </div>
      </div>

      {/* Scoring Caveat Strip (only shown when scoring unavailable / points_known=false) */}
      {output.caveats.length > 0 && (
        <div className="flex items-start gap-2 rounded-[3px] border border-border bg-surface-subtle px-3 py-2 text-[12px] text-ink-secondary">
          <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="space-y-0.5">
            {output.caveats.map((msg, i) => (
              <p key={i}>{msg}</p>
            ))}
          </div>
        </div>
      )}

      {/* Duplicate run_id Conflict Warning Banner */}
      {output.duplicateConflicts.length > 0 && (
        <div
          data-testid="duplicate-run-conflict-banner"
          className="flex flex-wrap items-start justify-between gap-2 rounded-[3px] border border-warning/45 bg-surface px-3 py-2 text-[12px]"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <div className="space-y-0.5">
              <div className="font-semibold text-foreground">
                检测到 {output.duplicateConflicts.length} 条重复 run_id 记录（已按冲突规则安全去重）
              </div>
              {output.duplicateConflicts.slice(0, 3).map((c, idx) => (
                <p key={`${c.run_id}-${idx}`} className="text-[11.5px] text-ink-secondary">
                  {c.summary}
                </p>
              ))}
            </div>
          </div>
          <Button variant="secondary" size="sm" onClick={onOpenImport}>
            查看导入报告
          </Button>
        </div>
      )}

      {/* Classic XCPCIO Precision Board Table */}
      <div className="overflow-hidden rounded-[3px] border border-border bg-surface">
        {output.rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <p className="text-[13.5px] font-semibold text-foreground">当前筛选条件下没有匹配的参赛模型或配置</p>
            <p className="mt-1 text-[12px] text-muted-foreground">
              尝试切换速度赛道（全部赛道 / 仅 Standard）或清空右上角搜索关键词。
            </p>
          </div>
        ) : (
          <div className="xcpc-scroll-container scrollbar-thin overflow-x-auto">
            <table
              className="xcpc-board"
              style={{ minWidth: `${tableMinWidth}px` }}
              aria-label="XCPC 赛场排行榜"
            >
              <colgroup>
                <col style={{ width: '46px' }} />
                <col style={{ width: '288px' }} />
                <col style={{ width: '56px' }} />
                <col style={{ width: '64px' }} />
                {output.problemIds.map(pid => (
                  <col key={pid} style={{ width: `${problemColWidth}px` }} />
                ))}
                <col style={{ width: '46px' }} />
              </colgroup>

              <thead>
                <tr>
                  <th className="xcpc-sticky-rank px-1 py-1.5 text-center font-mono text-[12px] font-semibold">#</th>
                  <th className="xcpc-sticky-team px-3 py-1.5 text-left text-[12px] font-semibold">
                    参赛模型（点击 ×N 切局 / 点题格看罚时）
                  </th>
                  <th className="px-1 py-1.5 text-center text-[12px] font-semibold">
                    {isIcpc ? '过题' : '得分'}
                  </th>
                  <th className="px-1 py-1.5 text-center text-[12px] font-semibold">
                    {isIcpc ? '罚时' : isIoi ? '提分' : '末AC'}
                  </th>
                  {output.problemIds.map(pid => {
                    const st = output.problemStats[pid];
                    return (
                      <th key={pid} className="px-1 py-1.5 text-center">
                        <div className="font-mono text-[13px] font-bold leading-tight text-foreground">{pid}</div>
                        <div className="mt-0.5 font-mono text-[10.5px] font-medium tabular-nums text-ink-secondary">
                          {st ? `${st.ac_configs}/${st.total_configs}` : '0/0'}
                        </div>
                      </th>
                    );
                  })}
                  <th className="px-1 py-1.5 text-center text-[12px] font-semibold">竞速</th>
                </tr>
              </thead>

              <tbody>
                {output.rows.map(row => {
                  const { run: activeRun, index: activeRunIdx } = resolveActiveRun(row);
                  const res = activeRun.result;
                  const isImported = res.source === 'imported';
                  const hasVariants = viewMode === 'grouped' && row.variants.length > 1;
                  const isExpanded = hasVariants && expandedGroups.has(row.groupKey);
                  const displayName = formatModelDisplayName(row, viewMode);
                  const medalClass = !row.isUnranked ? medalClassForRank(row.rank, rankedRowCount) : '';
                  const rowSurfaceClass = isImported
                    ? row.isUnranked
                      ? 'xcpc-row-mismatch'
                      : 'xcpc-row-imported'
                    : 'xcpc-row-main';
                  const isRaceSelected = selectedRaceIds.has(res.run_id);

                  return (
                    <Fragment key={row.groupKey}>
                      <tr
                        data-testid={`standings-row-${res.agent_id}`}
                        data-source={res.source}
                        data-speed-tier={res.model.speed_tier}
                        data-active-run-id={res.run_id}
                        className={cn('h-[46px]', rowSurfaceClass)}
                      >
                        {/* Rank cell */}
                        <td
                          className={cn(
                            'xcpc-sticky-rank px-1 text-center font-mono text-[13px] font-bold tabular-nums',
                            medalClass,
                            row.rank === null && 'text-muted-foreground font-medium',
                          )}
                        >
                          {row.rank !== null ? row.rank : '—'}
                        </td>

                        {/* Entrant identity cell */}
                        <td className="xcpc-sticky-team px-2.5 py-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <VendorIcon
                              vendor={res.model.vendor}
                              requested={res.model.requested}
                              familyKey={res.modelFamily.key}
                              size="md"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <EntrantRunsPopover
                                  config={row}
                                  activeRun={activeRun}
                                  activeRunIndex={activeRunIdx}
                                  mode={mode}
                                  onSelectRun={runId =>
                                    setSelectedRunByConfig(prev => ({ ...prev, [row.configKey]: runId }))
                                  }
                                  trigger={
                                    <button
                                      type="button"
                                      data-testid={`entrant-trigger-${res.agent_id}`}
                                      className="min-w-0 truncate text-left text-[13px] font-semibold text-foreground hover:underline decoration-border underline-offset-2"
                                      title="查看完整配置、遥测耗时与重复运行"
                                    >
                                      {displayName}
                                    </button>
                                  }
                                />

                                {row.runs.length > 1 && (
                                  <EntrantRunsPopover
                                    config={row}
                                    activeRun={activeRun}
                                    activeRunIndex={activeRunIdx}
                                    mode={mode}
                                    onSelectRun={runId =>
                                      setSelectedRunByConfig(prev => ({ ...prev, [row.configKey]: runId }))
                                    }
                                    trigger={
                                      <button
                                        type="button"
                                        data-testid={`runs-badge-${res.agent_id}`}
                                        aria-label={`${displayName} 共 ${row.runs.length} 次重复运行，点击切换`}
                                        className={cn(
                                          'shrink-0 rounded-[2px] border px-1.5 py-[2px] font-mono text-[10.5px] font-semibold leading-none tabular-nums transition-colors',
                                          activeRunIdx > 0
                                            ? 'border-primary bg-primary text-primary-foreground'
                                            : 'border-border bg-muted text-foreground hover:border-primary',
                                        )}
                                      >
                                        ×{row.runs.length}
                                      </button>
                                    }
                                  />
                                )}

                                {isImported && (
                                  <span className="shrink-0 rounded-[2px] border border-[var(--xcpc-imp-border)] bg-[var(--xcpc-imp-bg)] px-1.5 py-[2px] font-mono text-[10px] font-semibold leading-none text-[var(--xcpc-imp-ink)]">
                                    自跑 {row.isUnranked ? '不一致' : '✓一致'}
                                  </span>
                                )}

                                {hasVariants && (
                                  <button
                                    type="button"
                                    data-testid={`expand-variants-${row.groupLabel}`}
                                    aria-expanded={isExpanded}
                                    aria-label={`${isExpanded ? '收起' : '展开'} ${displayName} 的 ${row.variants.length} 组配置`}
                                    onClick={() => toggleGroup(row.groupKey)}
                                    className={cn(
                                      'ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-[2px] border px-1.5 py-[2px] font-mono text-[11px] font-semibold leading-none tabular-nums transition-colors',
                                      isExpanded
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-border bg-surface text-foreground hover:border-primary',
                                    )}
                                  >
                                    <span>{isExpanded ? '▾' : '▸'}</span>
                                    <span>{row.variants.length}</span>
                                  </button>
                                )}
                              </div>

                              {/* Micro config chips */}
                              <div className="mt-1 flex items-center gap-1 overflow-hidden">
                                <span className="rounded-[2px] border border-border bg-surface-subtle px-1.5 py-[1.5px] font-mono text-[10px] leading-none text-ink-secondary whitespace-nowrap">
                                  {res.model.reasoning_effort ?? 'default'}
                                </span>
                                <span
                                  className={cn(
                                    'rounded-[2px] border px-1.5 py-[1.5px] font-mono text-[10px] leading-none whitespace-nowrap',
                                    speedChipClass(res.model.speed_tier),
                                  )}
                                >
                                  {res.model.speed_tier}
                                </span>
                                <span className="rounded-[2px] border border-border bg-surface-subtle px-1.5 py-[1.5px] font-mono text-[10px] leading-none text-ink-secondary whitespace-nowrap">
                                  {formatShortHarness(res.harness.kind)}
                                </span>
                                {activeRunIdx > 0 && (
                                  <span className="rounded-[2px] border border-primary/40 bg-surface-selected px-1 py-[1.5px] font-mono text-[10px] font-semibold leading-none text-foreground whitespace-nowrap">
                                    Run #{activeRunIdx + 1}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>

                        {/* Primary score / solved */}
                        <td className="px-1 text-center font-mono text-[15px] font-bold tabular-nums text-foreground">
                          {activeRun.scoring.scoring_unavailable
                            ? '—'
                            : isIcpc
                              ? activeRun.scoring.solved
                              : formatNumber(activeRun.scoring.primary)}
                        </td>

                        {/* Secondary penalty / time */}
                        <td className="px-1 text-center font-mono text-[12.5px] font-medium tabular-nums text-ink-secondary">
                          {formatSecondaryCell(activeRun, mode)}
                        </td>

                        {/* Per-problem XCPC cells */}
                        {output.problemIds.map(pid => {
                          const fb = output.firstBloodByProblem[pid];
                          const isFb = Boolean(fb && fb.run_ids.includes(res.run_id));
                          return (
                            <td key={pid} className="p-[3px] text-center">
                              <ProblemCellPopover
                                entrantLabel={displayName}
                                agentId={res.agent_id}
                                problemId={pid}
                                mode={mode}
                                breakdown={activeRun.scoring.per_problem[pid]}
                                isFirstBlood={isFb}
                              />
                            </td>
                          );
                        })}

                        {/* Race toggle button */}
                        <td className="px-1 text-center">
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isRaceSelected}
                            aria-label={`${isRaceSelected ? '移出' : '加入'}竞速 ${res.agent_name}`}
                            disabled={row.isUnranked}
                            onClick={() => onToggleRaceRun(res.run_id)}
                            className={cn(
                              'inline-grid size-[26px] place-items-center rounded-[2px] border font-mono text-[12px] font-semibold transition-colors',
                              isRaceSelected
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-border bg-surface text-ink-secondary hover:border-primary hover:text-foreground',
                              row.isUnranked && 'cursor-not-allowed opacity-35',
                            )}
                          >
                            {isRaceSelected ? <Check className="size-3.5" strokeWidth={2.4} /> : <Plus className="size-3.5" />}
                          </button>
                        </td>
                      </tr>

                      {/* Expanded sibling variant rows (School Rank lossless drill-down, aligned with A-J columns) */}
                      {isExpanded &&
                        row.variants.slice(1).map((variant, siblingIdx) => {
                          const { run: vRun, index: vRunIdx } = resolveActiveRun(variant);
                          const vRes = vRun.result;
                          const vSelected = selectedRaceIds.has(vRes.run_id);
                          const vLabel = `变体 ${siblingIdx + 2}`;

                          return (
                            <tr
                              key={variant.configKey}
                              data-testid={`variant-row-${vRes.agent_id}`}
                              data-active-run-id={vRes.run_id}
                              className="xcpc-row-variant h-[40px]"
                            >
                              <td
                                className="xcpc-sticky-rank px-1 text-center font-mono text-[12px] font-medium text-muted-foreground"
                                title="展开变体（不占主名次）"
                              >
                                *
                              </td>

                              <td className="xcpc-sticky-team py-1 pl-6 pr-2.5">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <VendorIcon
                                    vendor={vRes.model.vendor}
                                    requested={vRes.model.requested}
                                    familyKey={vRes.modelFamily.key}
                                    size="sm"
                                  />
                                  <EntrantRunsPopover
                                    config={variant}
                                    activeRun={vRun}
                                    activeRunIndex={vRunIdx}
                                    mode={mode}
                                    onSelectRun={runId =>
                                      setSelectedRunByConfig(prev => ({ ...prev, [variant.configKey]: runId }))
                                    }
                                    trigger={
                                      <button
                                        type="button"
                                        className="shrink-0 text-[12px] font-medium text-ink-secondary hover:text-foreground hover:underline"
                                        title={vRes.agent_name}
                                      >
                                        {vLabel}
                                      </button>
                                    }
                                  />
                                  <span className="rounded-[2px] border border-border bg-surface px-1.5 py-[1.5px] font-mono text-[10px] leading-none text-ink-secondary whitespace-nowrap">
                                    {vRes.model.reasoning_effort ?? 'default'}
                                  </span>
                                  <span
                                    className={cn(
                                      'rounded-[2px] border px-1.5 py-[1.5px] font-mono text-[10px] leading-none whitespace-nowrap',
                                      speedChipClass(vRes.model.speed_tier),
                                    )}
                                  >
                                    {vRes.model.speed_tier}
                                  </span>
                                  <span className="rounded-[2px] border border-border bg-surface px-1.5 py-[1.5px] font-mono text-[10px] leading-none text-ink-secondary whitespace-nowrap">
                                    {formatShortHarness(vRes.harness.kind)}
                                  </span>
                                  {variant.runs.length > 1 && (
                                    <EntrantRunsPopover
                                      config={variant}
                                      activeRun={vRun}
                                      activeRunIndex={vRunIdx}
                                      mode={mode}
                                      onSelectRun={runId =>
                                        setSelectedRunByConfig(prev => ({ ...prev, [variant.configKey]: runId }))
                                      }
                                      trigger={
                                        <button
                                          type="button"
                                          data-testid={`runs-badge-${vRes.agent_id}`}
                                          className="shrink-0 rounded-[2px] border border-border bg-muted px-1 py-[1.5px] font-mono text-[10px] font-semibold leading-none text-foreground"
                                        >
                                          ×{variant.runs.length}
                                        </button>
                                      }
                                    />
                                  )}
                                </div>
                              </td>

                              <td className="px-1 text-center font-mono text-[13.5px] font-semibold tabular-nums text-ink-secondary">
                                {vRun.scoring.scoring_unavailable
                                  ? '—'
                                  : isIcpc
                                    ? vRun.scoring.solved
                                    : formatNumber(vRun.scoring.primary)}
                              </td>

                              <td className="px-1 text-center font-mono text-[12px] tabular-nums text-ink-secondary">
                                {formatSecondaryCell(vRun, mode)}
                              </td>

                              {output.problemIds.map(pid => (
                                <td key={pid} className="p-[3px] text-center">
                                  <ProblemCellPopover
                                    entrantLabel={`${displayName} (${vRes.model.reasoning_effort ?? 'default'} · ${vRes.model.speed_tier})`}
                                    agentId={vRes.agent_id}
                                    problemId={pid}
                                    mode={mode}
                                    breakdown={vRun.scoring.per_problem[pid]}
                                    isFirstBlood={false}
                                  />
                                </td>
                              ))}

                              <td className="px-1 text-center">
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-checked={vSelected}
                                  aria-label={`${vSelected ? '移出' : '加入'}竞速 ${vRes.agent_name}`}
                                  disabled={variant.isUnranked}
                                  onClick={() => onToggleRaceRun(vRes.run_id)}
                                  className={cn(
                                    'inline-grid size-[24px] place-items-center rounded-[2px] border font-mono text-[12px] transition-colors',
                                    vSelected
                                      ? 'border-primary bg-primary text-primary-foreground'
                                      : 'border-border bg-surface text-ink-secondary hover:border-primary hover:text-foreground',
                                    variant.isUnranked && 'cursor-not-allowed opacity-35',
                                  )}
                                >
                                  {vSelected ? <Check className="size-3" strokeWidth={2.4} /> : <Plus className="size-3" />}
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>

              {/* Classic XCPC Σ Per-Problem AC / Total Attempts Summary Footer Row */}
              <tfoot>
                <tr data-testid="xcpc-summary-footer" className="h-[36px]">
                  <td className="xcpc-sticky-rank px-1 text-center font-mono text-[12px] font-bold text-ink-secondary">
                    Σ
                  </td>
                  <td className="xcpc-sticky-team px-3 text-left text-[12px] font-semibold text-foreground">
                    全场通过 / 提交统计（含变体共 {output.summaryStats.ranked_configs} 组配置）
                  </td>
                  <td className="px-1 text-center font-mono text-[12px] font-semibold tabular-nums text-ink-secondary">
                    {formatNumber(output.summaryStats.avg_primary)}
                  </td>
                  <td className="px-1 text-center font-mono text-[11.5px] tabular-nums text-ink-secondary">
                    {isIcpc ? output.summaryStats.avg_secondary : `${output.summaryStats.avg_secondary}m`}
                  </td>
                  {output.problemIds.map(pid => {
                    const st = output.problemStats[pid];
                    return (
                      <td key={pid} className="px-1 text-center font-mono text-[11.5px] tabular-nums text-ink-secondary">
                        <span className="font-bold text-[var(--xcpc-ac-ink)]">{st?.ac_configs ?? 0}</span>
                        <span>/{st?.total_submissions ?? 0}</span>
                      </td>
                    );
                  })}
                  <td className="px-1 text-center font-mono text-[11px] text-muted-foreground">—</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* Isolated Mismatched Imports Panel */}
      {output.mismatchedContestImports.length > 0 && (
        <Card className="border-warning/45 bg-surface p-3.5" data-testid="mismatch-isolation-panel">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div>
                <h2 className="text-[12.5px] font-semibold text-foreground">
                  {output.mismatchedContestImports.length} 个导入运行因协议、数据版本或执行环境不一致已隔离
                </h2>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  仅当场次 ID、data_version、contest_revision、protocol_sha256 与执行环境指纹完全一致时才并入正式排名。
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[2px] border border-border-subtle bg-surface-subtle px-2 py-1 text-[11.5px] text-ink-secondary">
                <input
                  type="checkbox"
                  checked={includeInconsistentImports}
                  onChange={e => onIncludeInconsistentChange(e.target.checked)}
                  className="size-3.5 accent-[var(--primary)]"
                />
                <span>在榜单末尾预览（未计名次）</span>
              </label>
              <Button variant="secondary" size="sm" onClick={onOpenImport}>
                <Upload className="size-3.5" />
                查看校验报告
              </Button>
            </div>
          </div>

          <div className="mt-2.5 divide-y divide-border-subtle rounded-[3px] border border-border-subtle bg-surface-subtle/50">
            {output.mismatchedContestImports.map(({ result, consistency }) => (
              <div
                key={result.run_id}
                className="flex flex-col gap-1.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <VendorIcon
                      vendor={result.model.vendor}
                      requested={result.model.requested}
                      familyKey={result.modelFamily.key}
                      size="xs"
                    />
                    <span className="text-[12px] font-medium text-foreground">{result.agent_name}</span>
                    <Badge tone="warning">已隔离</Badge>
                    <span className="font-mono text-[10.5px] text-muted-foreground">{result.model.requested}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {consistency.reasons.map(reason => (
                      <span
                        key={reason.code}
                        className="inline-flex max-w-full flex-wrap items-center gap-1 break-all rounded-[2px] border border-warning/35 bg-warning/10 px-1.5 py-0.5 font-mono text-[10.5px] text-warning"
                      >
                        <span>{reason.label}</span>
                        {reason.expected && reason.actual && (
                          <span className="opacity-85">
                            （基线 {reason.expected} ≠ 导入 {reason.actual}）
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="font-mono text-[11.5px] tabular-nums text-muted-foreground">
                  原始分 {formatNumber(result.score)} / {formatNumber(result.max_score)}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Other-contest imports notice */}
      {output.otherContestImports.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-border-subtle bg-surface-subtle px-3 py-2 text-[12px] text-muted-foreground">
          <span>另有 {output.otherContestImports.length} 个已导入运行属于其他场次。</span>
          <div className="flex flex-wrap gap-1.5">
            {[...new Map(output.otherContestImports.map(({ consistency }) => [
              consistency.contest_id, consistency.baseline,
            ]))].map(([cid, target]) => target ? (
              <Button key={cid} variant="secondary" size="sm" onClick={() => onSwitchContest(cid)}>
                切换至 {cid}
              </Button>
            ) : (
              <span key={cid} className="break-all">未知场次 {cid}（无官方基线）</span>
            ))}
          </div>
        </div>
      )}

      {/* Quiet Collapsible Protocol & Reproducibility Baseline Audit Disclosure */}
      {baseline && (
        <div className="rounded-[3px] border border-border bg-surface">
          <button
            type="button"
            aria-expanded={auditOpen}
            onClick={() => onAuditOpenChange(!auditOpen)}
            className="flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-surface-subtle"
          >
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              <FileCode2 className="size-3.5 text-muted-foreground" />
              <span className="font-semibold text-foreground">评测口径、协议摘要与数据基线</span>
              <Badge tone="neutral">{baseline.protocol_preset ?? baseline.protocol_id}</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">
                sha256:{shortId(baseline.protocol_sha256)} · data v{baseline.data_version}
              </span>
              {datasetMeta?.is_fixture && <Badge tone="neutral">{datasetMeta.label}</Badge>}
            </div>
            {auditOpen ? (
              <ChevronDown className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-3.5 text-muted-foreground" />
            )}
          </button>

          {auditOpen && (
            <div className="grid gap-3 border-t border-border-subtle bg-surface-subtle/50 px-3.5 py-3 text-[12px] md:grid-cols-2">
              <div className="space-y-1.5 rounded-[3px] border border-border-subtle bg-surface p-2.5">
                <div className="text-[11.5px] font-semibold text-foreground">场次一致性校验锚点</div>
                <dl className="space-y-1 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">contest_id</dt>
                    <dd className="text-foreground">{baseline.contest_id}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">data_version</dt>
                    <dd className="text-foreground">v{baseline.data_version}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">protocol</dt>
                    <dd className="text-foreground">
                      {baseline.protocol_id} v{baseline.protocol_version}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <dt className="text-muted-foreground">environment</dt>
                    <dd className="break-all text-right text-foreground">
                      {baseline.environment.backend} / {baseline.environment.abi_profile} / {baseline.environment.topology}
                    </dd>
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <dt className="text-muted-foreground">kernel_sha</dt>
                    <dd className="break-all text-right text-foreground">{baseline.environment.kernel_sha ?? '—'}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">protocol_sha256</dt>
                    <dd className="flex items-center gap-1.5 text-foreground">
                      <span>{shortId(baseline.protocol_sha256, 16)}…</span>
                      <button
                        type="button"
                        onClick={() => void copyDigest('protocol', baseline.protocol_sha256)}
                        className="inline-flex items-center gap-1 rounded-[2px] border border-border-subtle px-1.5 py-0.5 text-[10px] hover:border-primary"
                        aria-label="复制完整 protocol_sha256"
                      >
                        <Copy className="size-2.5" />
                        {copiedKey === 'protocol' ? '已复制' : '复制'}
                      </button>
                    </dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">contest_revision</dt>
                    <dd className="flex items-center gap-1.5 text-foreground">
                      <span>{shortId(baseline.contest_revision, 16)}…</span>
                      <button
                        type="button"
                        onClick={() => void copyDigest('contest', baseline.contest_revision)}
                        className="inline-flex items-center gap-1 rounded-[2px] border border-border-subtle px-1.5 py-0.5 text-[10px] hover:border-primary"
                        aria-label="复制完整 contest_revision"
                      >
                        <Copy className="size-2.5" />
                        {copiedKey === 'contest' ? '已复制' : '复制'}
                      </button>
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="space-y-1.5 rounded-[3px] border border-border-subtle bg-surface p-2.5 leading-5 text-ink-secondary">
                <div className="text-[11.5px] font-semibold text-foreground">两层聚合与披露规则（方案 A）</div>
                <p>
                  <strong>第一层（重复运行聚合）</strong>：同一 <code className="font-mono text-[11px]">agent_revision</code>  且执行环境一致的多次运行聚合为一条配置并默认展示最佳局（Best Run），点击 <code className="font-mono text-[11px]">×N</code> 可检视与切换任意单局及遥测耗时。
                </p>
                <p>
                  <strong>第二层（校排 / 队排切换）</strong>：默认「按模型合并（校排）」每模型占 1 个正式名次，点击 <code className="font-mono text-[11px]">▸ N</code> 在表内原位展开同模型其余配置（标为 <code className="font-mono text-[11px]">*</code>）；亦可一键切换「全部配置（队排）」或限定 Standard / Fast 赛道。
                </p>
                {datasetMeta?.is_fixture && (
                  <p className="border-t border-border-subtle pt-1.5 text-[11px] text-muted-foreground">
                    {datasetMeta.notice}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
