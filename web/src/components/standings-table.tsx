import { Fragment, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  Info,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DatasetMeta, NormalizedResult, ScoringMode, SpeedTier } from '@web/lib/results-schema';
import type {
  LeaderboardEntry,
  LeaderboardOutput,
  LeaderboardViewMode,
  ScoringFilter,
  SpeedTrackFilter,
} from '@web/lib/leaderboard';
import { cn, formatDuration, formatNumber, formatTokens, shortId } from '@web/lib/utils';
import { Badge, Button, Card, SegmentedTabs, Select, SelectItem } from './ui';

function secondaryHeaderFor(mode: ScoringMode): string {
  switch (mode) {
    case 'icpc':
      return '罚时';
    case 'cf':
      return '末次 AC';
    case 'ioi':
      return '最后提分';
    case 'last_ac':
      return '末次 AC';
  }
}

function formatSecondaryMetric(entry: LeaderboardEntry): string {
  const { scoring } = entry;
  if (scoring.scoring_unavailable) return '—';
  if (scoring.mode === 'icpc') {
    return `${formatNumber(scoring.penalty_minutes ?? scoring.secondary)} min`;
  }
  if (scoring.mode === 'ioi') {
    return formatDuration(scoring.tie_break_ms, true);
  }
  return formatDuration(scoring.last_ac_ms ?? scoring.tie_break_ms, true);
}

function speedTierBadgeTone(tier: SpeedTier): 'neutral' | 'warning' | 'teal' {
  if (tier === 'ultrafast') return 'warning';
  if (tier === 'fast') return 'teal';
  return 'neutral';
}

function speedTierLabel(tier: SpeedTier): string {
  if (tier === 'ultrafast') return 'ultrafast';
  if (tier === 'fast') return 'fast';
  return 'standard';
}

function ConfigBadges({ result, compact = false }: { result: NormalizedResult; compact?: boolean }) {
  const effort = result.model.reasoning_effort ?? 'default';
  return (
    <div className={cn('flex flex-wrap items-center gap-1', compact ? 'mt-1' : 'mt-1.5')}>
      <Badge tone="neutral">effort:{effort}</Badge>
      <Badge tone={speedTierBadgeTone(result.model.speed_tier)}>{speedTierLabel(result.model.speed_tier)}</Badge>
      <Badge tone="neutral">{result.harness.kind}</Badge>
      <span className="font-mono text-[10px] text-muted-foreground">rev {shortId(result.agent_revision)}</span>
      {result.model.vendor && (
        <span className="font-mono text-[10px] text-muted-foreground">· {result.model.vendor}</span>
      )}
    </div>
  );
}

function TelemetryCell({ result }: { result: NormalizedResult }) {
  const t = result.telemetry;
  if (!t) return <span className="font-mono text-[11px] text-muted-foreground">—</span>;
  const totalTok = (t.total_input_tokens ?? 0) + (t.total_output_tokens ?? 0);
  return (
    <div className="space-y-0.5 font-mono tabular-nums">
      <div className="text-xs text-foreground">
        {t.wall_ms !== undefined ? formatDuration(t.wall_ms, true) : formatDuration(t.model_wait_ms, true)}
      </div>
      <div className="text-[10px] text-muted-foreground">
        等待 {formatDuration(t.model_wait_ms, true)} · {t.model_turns} 轮
        {totalTok > 0 ? ` · ${formatTokens(totalTok)} tok` : ''}
      </div>
    </div>
  );
}

function ScoreCell({ entry, mode }: { entry: LeaderboardEntry; mode: ScoringMode }) {
  const { scoring, result } = entry;
  const isIcpc = mode === 'icpc';
  const solved = scoring.solved;
  const total = scoring.total_problems || result.total_problems;

  if (scoring.scoring_unavailable) {
    return (
      <div className="font-mono tabular-nums">
        <div className="text-xs font-medium text-warning">不可重算</div>
        <div className="mt-0.5 text-[10px] text-muted-foreground">
          原始 {formatNumber(scoring.raw_score)} / {formatNumber(scoring.raw_max_score)}
        </div>
      </div>
    );
  }

  if (isIcpc) {
    return (
      <div className="font-mono tabular-nums">
        <div className="text-sm font-semibold text-foreground">
          {total ? `${solved} / ${total} 题` : `${solved} 题`}
        </div>
        <div className="mt-0.5 text-[10px] text-muted-foreground">
          原始 {formatNumber(scoring.raw_score)} / {formatNumber(scoring.raw_max_score)}
        </div>
      </div>
    );
  }

  return (
    <div className="font-mono tabular-nums">
      <div className="text-sm font-semibold text-foreground">{formatNumber(scoring.primary)}</div>
      <div className="mt-0.5 text-[10px] text-muted-foreground">
        {total ? `${solved}/${total} AC` : `${solved} AC`} · 满分 {formatNumber(scoring.raw_max_score)}
      </div>
    </div>
  );
}

function RaceCheckbox({
  runId,
  label,
  selected,
  disabled,
  onToggle,
}: {
  runId: string;
  label: string;
  selected: boolean;
  disabled?: boolean;
  onToggle: (runId: string) => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={selected}
      aria-label={`${selected ? '移出' : '加入'}竞速 ${label}`}
      disabled={disabled}
      onClick={() => onToggle(runId)}
      className={cn(
        'inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-[2px] border px-2 text-[11px] font-medium transition-colors',
        selected
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-border bg-card text-ink-secondary hover:border-primary hover:text-foreground',
        disabled && 'cursor-not-allowed opacity-40',
      )}
    >
      {selected ? <Check className="size-3.5" /> : <Plus className="size-3.5" />}
      <span className="hidden xl:inline">{selected ? '已选' : '竞速'}</span>
    </button>
  );
}

export interface StandingsViewProps {
  output: LeaderboardOutput;
  datasetMeta?: DatasetMeta;
  viewMode: LeaderboardViewMode;
  onViewModeChange: (mode: LeaderboardViewMode) => void;
  speedTrack: SpeedTrackFilter;
  onSpeedTrackChange: (track: SpeedTrackFilter) => void;
  scoringFilter: ScoringFilter;
  onScoringFilterChange: (mode: ScoringFilter) => void;
  vendor: string;
  onVendorChange: (vendor: string) => void;
  harness: string;
  onHarnessChange: (harness: string) => void;
  search: string;
  onSearchChange: (value: string) => void;
  includeInconsistentImports: boolean;
  onIncludeInconsistentChange: (value: boolean) => void;
  selectedRaceIds: ReadonlySet<string>;
  onToggleRaceRun: (runId: string) => void;
  onOpenImport: () => void;
  onClearImports: () => void;
  onSwitchContest: (contestId: string) => void;
}

export function StandingsView({
  output,
  datasetMeta,
  viewMode,
  onViewModeChange,
  speedTrack,
  onSpeedTrackChange,
  scoringFilter,
  onScoringFilterChange,
  vendor,
  onVendorChange,
  harness,
  onHarnessChange,
  search,
  onSearchChange,
  includeInconsistentImports,
  onIncludeInconsistentChange,
  selectedRaceIds,
  onToggleRaceRun,
  onOpenImport,
  onClearImports,
  onSwitchContest,
}: StandingsViewProps) {
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [auditOpen, setAuditOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const toggleGroup = (key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const copyDigest = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(label);
      window.setTimeout(() => setCopiedKey(curr => (curr === label ? null : curr)), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const mode = output.effectiveScoringMode;
  const isIcpc = mode === 'icpc';
  const baseline = output.baseline;
  const contestMeta = baseline ? datasetMeta?.contests?.[baseline.contest_id] : undefined;

  return (
    <div className="space-y-4">
      {/* Filter & Policy Toolbar */}
      <Card className="p-3.5 sm:p-4">
        <div className="flex flex-col gap-3">
          {/* Primary row: View Mode (Policy C vs Policy A) + Speed Track + Scoring Mode */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex items-center gap-2">
                <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">视角</span>
                <SegmentedTabs
                  id="leaderboard-view-mode"
                  ariaLabel="榜单聚合视角"
                  size="sm"
                  value={viewMode}
                  onValueChange={onViewModeChange}
                  items={[
                    { value: 'grouped', label: '模型主代表' },
                    { value: 'flat', label: '全部配置' },
                  ]}
                />
              </div>

              <span className="hidden h-4 w-px bg-border-subtle sm:block" aria-hidden="true" />

              <div className="flex items-center gap-2">
                <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">赛道</span>
                <SegmentedTabs
                  id="leaderboard-speed-track"
                  ariaLabel="速度赛道筛选"
                  size="sm"
                  value={speedTrack}
                  onValueChange={onSpeedTrackChange}
                  items={[
                    { value: 'all', label: '全部赛道' },
                    { value: 'standard', label: '仅 Standard' },
                    { value: 'accelerated', label: 'Fast / Ultrafast' },
                  ]}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">计分口径</span>
              <Select
                value={scoringFilter}
                onValueChange={val => onScoringFilterChange(val as ScoringFilter)}
                ariaLabel="计分口径"
                triggerClassName="w-44"
              >
                <SelectItem value="auto">
                  赛制默认 ({(baseline?.default_scoring_mode ?? 'icpc').toUpperCase()})
                </SelectItem>
                <SelectItem value="icpc">ICPC 罚时</SelectItem>
                <SelectItem value="ioi">IOI 部分分</SelectItem>
                <SelectItem value="cf">Codeforces 积分</SelectItem>
                <SelectItem value="last_ac">最后 AC 时间</SelectItem>
              </Select>
            </div>
          </div>

          {/* Secondary row: Vendor / Harness chips + Search */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-border-subtle pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="模型厂商筛选">
                <span className="mr-1 font-mono text-[10px] text-muted-foreground">厂商</span>
                {['all', ...output.availableVendors].map(v => {
                  const active = vendor === v;
                  return (
                    <button
                      key={v}
                      type="button"
                      onClick={() => onVendorChange(v)}
                      aria-pressed={active}
                      className={cn(
                        'h-7 rounded-[2px] border px-2 font-mono text-[11px] transition-colors',
                        active
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border-subtle bg-surface-subtle text-ink-secondary hover:border-border hover:text-foreground',
                      )}
                    >
                      {v === 'all' ? '全部' : v}
                    </button>
                  );
                })}
              </div>

              <span className="hidden h-4 w-px bg-border-subtle sm:block" aria-hidden="true" />

              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Harness 筛选">
                <span className="mr-1 font-mono text-[10px] text-muted-foreground">Harness</span>
                {['all', ...output.availableHarnesses].map(h => {
                  const active = harness === h;
                  return (
                    <button
                      key={h}
                      type="button"
                      onClick={() => onHarnessChange(h)}
                      aria-pressed={active}
                      className={cn(
                        'h-7 rounded-[2px] border px-2 font-mono text-[11px] transition-colors',
                        active
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border-subtle bg-surface-subtle text-ink-secondary hover:border-border hover:text-foreground',
                      )}
                    >
                      {h === 'all' ? '全部' : h}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                value={search}
                onChange={e => onSearchChange(e.target.value)}
                aria-label="搜索模型、Agent 或配置"
                placeholder="搜索模型 / effort / harness..."
                className="h-8 w-full rounded-[2px] border bg-card pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>
        </div>
      </Card>

      {/* Caveat Strip (points_known / mixed speed disclosure) */}
      {output.caveats.length > 0 && (
        <div className="flex flex-wrap items-start gap-2 rounded-[3px] border border-border bg-surface-subtle px-3.5 py-2.5 text-xs text-ink-secondary">
          <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            {output.caveats.map((msg, i) => (
              <p key={i} className="leading-5">{msg}</p>
            ))}
          </div>
        </div>
      )}

      {/* Main Standings Table */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface-subtle/60 px-4 py-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold tracking-tight">{baseline?.contest_title ?? '公开榜单'}</h2>
              <Badge tone="solid">{mode.toUpperCase()}</Badge>
              {viewMode === 'grouped' ? (
                <span className="font-mono text-[11px] text-muted-foreground">
                  模型主代表（共 {output.rows.length} 组 / {output.totalFilteredRuns} 项配置）
                </span>
              ) : (
                <span className="font-mono text-[11px] text-muted-foreground">
                  全部配置事实层（共 {output.rows.length} 项）
                </span>
              )}
            </div>
            {contestMeta?.subtitle && (
              <p className="mt-1 text-xs text-muted-foreground">{contestMeta.subtitle}</p>
            )}
          </div>
          {output.consistentImportCount > 0 && (
            <div className="flex items-center gap-2">
              <Badge tone="teal">
                <CheckCircle2 className="size-3" />
                已并入 {output.consistentImportCount} 个协议一致自跑结果
              </Badge>
              <Button variant="ghost" size="sm" onClick={onClearImports}>
                <Trash2 className="size-3.5" />
                清空导入
              </Button>
            </div>
          )}
        </div>

        {output.rows.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <p className="text-sm font-medium text-foreground">当前筛选条件下没有匹配的配置</p>
            <p className="mt-1.5 text-xs text-muted-foreground">
              尝试切换速度赛道（全部赛道 / 仅 Standard）、厂商或清空搜索关键词。
            </p>
          </div>
        ) : (
          <div className="scrollbar-thin overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border-subtle bg-surface-subtle/75 text-[11px] font-medium text-muted-foreground">
                  <th className="w-16 whitespace-nowrap px-4 py-2.5">名次</th>
                  <th className="min-w-[300px] py-2.5 pr-3">模型 / Agent 与完整配置</th>
                  <th className="w-36 whitespace-nowrap py-2.5 pr-3">
                    {isIcpc ? '通过 / 原始分' : '得分 / 通过'}
                  </th>
                  <th className="w-28 whitespace-nowrap py-2.5 pr-3">{secondaryHeaderFor(mode)}</th>
                  <th className="w-44 whitespace-nowrap py-2.5 pr-3">遥测耗时</th>
                  <th className="w-24 whitespace-nowrap px-4 py-2.5 text-right">竞速</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {output.rows.map(row => {
                  const { result } = row;
                  const isImported = result.source === 'imported';
                  const hasVariants = viewMode === 'grouped' && row.variants.length > 1;
                  const isExpanded = hasVariants && expandedGroups.has(row.groupKey);

                  return (
                    <Fragment key={row.groupKey}>
                      <tr
                        data-testid={`standings-row-${result.agent_id}`}
                        data-source={result.source}
                        data-speed-tier={result.model.speed_tier}
                        className={cn(
                          'align-top transition-colors hover:bg-surface-subtle/45',
                          isImported && !row.isUnranked && 'bg-[var(--series-2)]/[0.045]',
                          isImported && row.isUnranked && 'bg-warning/[0.045]',
                        )}
                      >
                        <td
                          className={cn(
                            'whitespace-nowrap px-4 py-3.5 font-mono text-base font-semibold tabular-nums',
                            isImported && !row.isUnranked && 'border-l-2 border-l-[var(--series-2)]',
                            isImported && row.isUnranked && 'border-l-2 border-l-warning',
                            row.rank === null && 'text-muted-foreground',
                          )}
                        >
                          {row.rank !== null ? `#${row.rank}` : '—'}
                        </td>

                        <td className="py-3.5 pr-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] font-semibold text-foreground">
                              {viewMode === 'grouped' && !isImported ? row.groupLabel : result.agent_name}
                            </span>
                            {isImported && <Badge tone="teal">自跑导入</Badge>}
                            {isImported && !row.isUnranked && (
                              <Badge tone="teal">
                                <Check className="size-2.5" />
                                协议一致
                              </Badge>
                            )}
                            {isImported && row.isUnranked && (
                              <Badge tone="warning">
                                <AlertTriangle className="size-2.5" />
                                未计名次（不一致）
                              </Badge>
                            )}
                            {hasVariants && (
                              <button
                                type="button"
                                data-testid={`expand-variants-${row.groupLabel}`}
                                aria-expanded={isExpanded}
                                onClick={() => toggleGroup(row.groupKey)}
                                className={cn(
                                  'ml-1 inline-flex h-5 items-center gap-1 rounded-[2px] border px-1.5 font-mono text-[10px] font-medium transition-colors',
                                  isExpanded
                                    ? 'border-primary bg-primary text-primary-foreground'
                                    : 'border-border bg-surface-subtle text-ink-secondary hover:border-primary hover:text-foreground',
                                )}
                              >
                                {isExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                                <span>{row.variants.length} 个变体</span>
                              </button>
                            )}
                          </div>

                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            {viewMode === 'grouped' && !isImported && (
                              <span className="text-ink-secondary">主代表：{result.agent_name}</span>
                            )}
                            {(viewMode === 'flat' || isImported) && (
                              <span className="font-mono text-[10px]">{result.model.requested}</span>
                            )}
                            <span className="font-mono text-[10px] opacity-75">· {result.agent_id}</span>
                          </div>

                          <ConfigBadges result={result} />
                        </td>

                        <td className="whitespace-nowrap py-3.5 pr-3">
                          <ScoreCell entry={row} mode={mode} />
                        </td>

                        <td className="whitespace-nowrap py-3.5 pr-3 font-mono text-xs tabular-nums text-foreground">
                          {formatSecondaryMetric(row)}
                        </td>

                        <td className="whitespace-nowrap py-3.5 pr-3">
                          <TelemetryCell result={result} />
                        </td>

                        <td className="whitespace-nowrap px-4 py-3.5 text-right">
                          <RaceCheckbox
                            runId={result.run_id}
                            label={result.agent_name}
                            selected={selectedRaceIds.has(result.run_id)}
                            disabled={row.isUnranked}
                            onToggle={onToggleRaceRun}
                          />
                        </td>
                      </tr>

                      {/* Expanded inline variant rows (Policy C lossless drill-down) */}
                      {isExpanded &&
                        row.variants.map((variant, vIdx) => {
                          const vRes = variant.result;
                          const isPrimaryVariant = vIdx === 0;
                          return (
                            <tr
                              key={vRes.run_id}
                              data-testid={`variant-row-${vRes.agent_id}`}
                              className="bg-surface-subtle/65 align-top"
                            >
                              <td className="whitespace-nowrap border-l-2 border-l-border px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                                {isPrimaryVariant ? '主' : `V${vIdx + 1}`}
                              </td>
                              <td className="py-2.5 pr-3">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-medium text-foreground">{vRes.agent_name}</span>
                                  {isPrimaryVariant && <Badge tone="neutral">当前代表</Badge>}
                                  <span className="font-mono text-[10px] text-muted-foreground">{vRes.agent_id}</span>
                                </div>
                                <ConfigBadges result={vRes} compact />
                              </td>
                              <td className="whitespace-nowrap py-2.5 pr-3">
                                <ScoreCell entry={variant} mode={mode} />
                              </td>
                              <td className="whitespace-nowrap py-2.5 pr-3 font-mono text-xs tabular-nums text-ink-secondary">
                                {formatSecondaryMetric(variant)}
                              </td>
                              <td className="whitespace-nowrap py-2.5 pr-3">
                                <TelemetryCell result={vRes} />
                              </td>
                              <td className="whitespace-nowrap px-4 py-2.5 text-right">
                                <RaceCheckbox
                                  runId={vRes.run_id}
                                  label={vRes.agent_name}
                                  selected={selectedRaceIds.has(vRes.run_id)}
                                  disabled={variant.isUnranked}
                                  onToggle={onToggleRaceRun}
                                />
                              </td>
                            </tr>
                          );
                        })}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Isolated Mismatched Imports Panel */}
      {output.mismatchedContestImports.length > 0 && (
        <Card className="border-warning/45 bg-surface p-4" data-testid="mismatch-isolation-panel">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  {output.mismatchedContestImports.length} 个导入运行因协议或数据版本不一致已隔离
                </h3>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  ContestReplay 仅允许在场次 ID、数据版本（data_version）、场次修订（contest_revision）与评测协议（protocol_sha256）完全一致时并入正式排名。
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border-subtle bg-surface-subtle px-2.5 py-1.5 text-[11px] text-ink-secondary">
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
                查看完整校验报告
              </Button>
            </div>
          </div>

          <div className="mt-3 divide-y divide-border-subtle rounded-[3px] border border-border-subtle bg-surface-subtle/50">
            {output.mismatchedContestImports.map(({ result, consistency }) => (
              <div key={result.run_id} className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{result.agent_name}</span>
                    <Badge tone="warning">已隔离</Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">{result.model.requested}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {consistency.reasons.map(reason => (
                      <span
                        key={reason.code}
                        className="inline-flex items-center gap-1 rounded-[2px] border border-warning/35 bg-warning/10 px-1.5 py-0.5 font-mono text-[10px] text-warning"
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
                <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  原始分 {formatNumber(result.score)} / {formatNumber(result.max_score)}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Other-contest imports notice */}
      {output.otherContestImports.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-border-subtle bg-surface-subtle px-3.5 py-2.5 text-xs text-muted-foreground">
          <span>
            另有 {output.otherContestImports.length} 个已导入运行属于其他场次。
          </span>
          <div className="flex flex-wrap gap-1.5">
            {[...new Set(output.otherContestImports.map(item => item.result.contest_id))].map(cid => (
              <Button key={cid} variant="secondary" size="sm" onClick={() => onSwitchContest(cid)}>
                切换至 {cid}
              </Button>
            ))}
          </div>
        </div>
      )}

      {/* Expandable Protocol & Reproducibility Baseline Audit Card */}
      {baseline && (
        <Card className="overflow-hidden">
          <button
            type="button"
            aria-expanded={auditOpen}
            onClick={() => setAuditOpen(v => !v)}
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-subtle/60"
          >
            <div className="flex items-center gap-2">
              <FileCode2 className="size-4 text-muted-foreground" />
              <span className="text-xs font-semibold text-foreground">评测口径、协议摘要与数据基线说明</span>
              <Badge tone="neutral">{baseline.protocol_preset ?? baseline.protocol_id}</Badge>
              <span className="hidden font-mono text-[10px] text-muted-foreground sm:inline">
                sha256:{shortId(baseline.protocol_sha256)} · data v{baseline.data_version}
              </span>
            </div>
            {auditOpen ? <ChevronDown className="size-4 text-muted-foreground" /> : <ChevronRight className="size-4 text-muted-foreground" />}
          </button>

          {auditOpen && (
            <div className="space-y-3 border-t border-border-subtle bg-surface-subtle/40 px-4 py-3.5 text-xs">
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-1.5 rounded-[3px] border border-border-subtle bg-surface p-3">
                  <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    场次一致性校验锚点
                  </div>
                  <dl className="space-y-1.5 font-mono text-[11px]">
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
                        {baseline.protocol_preset ? ` (${baseline.protocol_preset})` : ''}
                      </dd>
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

                <div className="space-y-2 rounded-[3px] border border-border-subtle bg-surface p-3 leading-5 text-ink-secondary">
                  <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    公开榜单披露口径（方案 A + 方案 C）
                  </div>
                  <p>
                    所有运行完整保留 <code className="font-mono text-[11px]">(model, harness, reasoning_effort, speed_tier, agent_revision)</code> 事实层参数，绝不隐匿加速档位或折叠丢弃配置。
                  </p>
                  <p>
                    默认视图按模型家族展示当前赛道下的最优主代表，点击「N 个变体」可原位展开该模型全部配置；亦可一键切换「全部配置」平铺对照或限定「仅 Standard / Fast」。
                  </p>
                  {datasetMeta?.is_fixture && (
                    <p className="border-t border-border-subtle pt-2 text-[11px] text-muted-foreground">
                      <strong className="font-medium text-foreground">{datasetMeta.label}：</strong>
                      {datasetMeta.notice}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
