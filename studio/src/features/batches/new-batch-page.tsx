import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCheck2,
  Grid3X3,
  Layers,
  List,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Wrench,
  X,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { toast } from 'sonner';
import { executionConfigSchema, type CatalogAgent, type CatalogContest } from '@studio-api';
import { studioApi } from '@/lib/api';
import { cn, formatCatalogIssue, judgeKindLabels } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import {
  batchComposerReducer,
  cellKey,
  createInitialBatchComposerState,
  extractRerunToken,
  parseCell,
  readRerunHandoff,
  resolveRerunHandoff,
  sanitizeBatchDraft,
  type BatchDraft,
} from '@/state/batch-composer.machine';
import {
  CANONICAL_SPEED_TIERS,
  collectContestPlatforms,
  filterCatalogAgents,
  filterCatalogContests,
  formatPlatformLabel,
  formatScoringMode,
  getGroupSelectionSummary,
  groupAgentsByModelFamily,
  groupContestsByPlatform,
  shouldDefaultGrouped,
  type AgentSpeedFilter,
  type CatalogViewMode,
  type GroupSelectionState,
} from '@/features/configs/catalog-grouping';
import { Button } from '@/components/ui/button';
import { Card, PageHeader } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/fields';
import { Select, SelectItem } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { AnimatedPanel, PANEL_TRANSITION, SPRING_INDICATOR } from '@/design-system/motion';
import { SegmentedTabs } from '@/design-system/segmented-tabs';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '@/design-system/virtual-list';
import { ExecutionMatrix, formatContestDuration } from './execution-matrix';

interface RerunBannerState {
  matchedCount: number;
  skippedCount: number;
  warnings: string[];
}

const stages = [['catalog', '选择配置'], ['matrix', '调整矩阵'], ['review', '核对启动']] as const;
const draftKey = 'cr.batch.draft';

function readDraft(): BatchDraft {
  try {
    const raw = JSON.parse(sessionStorage.getItem(draftKey) ?? '{"agents":[],"contests":[],"cells":[]}') as unknown;
    return sanitizeBatchDraft(raw);
  } catch {
    return { agents: [], contests: [], cells: [] };
  }
}

function findUniqueCatalogMatch<T extends { path: string }>(entries: T[], requestedPath: string): T | undefined {
  const exact = entries.find(item => item.path === requestedPath);
  if (exact) return exact;
  const suffixMatches = entries.filter(item => requestedPath.endsWith(`/${item.path}`));
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

function Mark({ selected, state }: { selected?: boolean; state?: GroupSelectionState }) {
  const resolved: GroupSelectionState = state ?? (selected ? 'checked' : 'unchecked');
  return (
    <span
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[2px] border transition-colors',
        resolved === 'checked'
          ? 'border-primary bg-primary text-primary-foreground'
          : resolved === 'indeterminate'
            ? 'border-primary bg-primary/15 text-primary'
            : 'border-muted-foreground/35 bg-surface',
      )}
    >
      {resolved === 'checked' && <Check className="size-3" />}
      {resolved === 'indeterminate' && <Minus className="size-3" strokeWidth={2.5} />}
    </span>
  );
}

function CompactViewToggle({
  value,
  onChange,
  ariaLabel,
}: {
  value: CatalogViewMode;
  onChange: (next: CatalogViewMode) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="inline-flex h-7 items-center rounded-[3px] border border-border bg-muted/65 p-0.5"
    >
      <button
        type="button"
        aria-pressed={value === 'grouped'}
        onClick={() => onChange('grouped')}
        className={cn(
          'inline-flex h-full items-center gap-1 rounded-[2px] px-2 text-[11px] font-medium transition-colors',
          value === 'grouped'
            ? 'border border-border/80 bg-surface text-foreground shadow-xs'
            : 'border border-transparent text-muted-foreground hover:text-foreground',
        )}
      >
        <Layers className="size-3" />
        <span>分组</span>
      </button>
      <button
        type="button"
        aria-pressed={value === 'flat'}
        onClick={() => onChange('flat')}
        className={cn(
          'inline-flex h-full items-center gap-1 rounded-[2px] px-2 text-[11px] font-medium transition-colors',
          value === 'flat'
            ? 'border border-border/80 bg-surface text-foreground shadow-xs'
            : 'border border-transparent text-muted-foreground hover:text-foreground',
        )}
      >
        <List className="size-3" />
        <span>平铺</span>
      </button>
    </div>
  );
}

function QuickFilterChip({
  label,
  active,
  count,
  mono,
  onClick,
}: {
  label: string;
  active: boolean;
  count?: number;
  mono?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-[2px] border px-2 text-[11px] transition-colors active:scale-[0.98]',
        mono && 'font-mono text-[10px]',
        active
          ? 'border-primary bg-primary font-medium text-primary-foreground'
          : 'border-border-subtle bg-surface-subtle/65 text-muted-foreground hover:border-border hover:text-foreground',
      )}
    >
      <span>{label}</span>
      {count !== undefined && (
        <span className={cn('font-mono text-[9px] tabular-nums', active ? 'opacity-80' : 'opacity-65')}>
          {count}
        </span>
      )}
    </button>
  );
}

function FilterMenu({ count, onReset, children }: { count: number; onReset: () => void; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className={cn(count && 'text-primary')}>
          <SlidersHorizontal className="size-3.5" />筛选{count > 0 && <span className="ml-0.5 font-mono text-[10px]">{count}</span>}<ChevronDown className="size-3" />
        </Button>
      </PopoverTrigger>
      <PopoverContent>
        <div className="mb-4 flex items-center justify-between"><span className="text-xs font-semibold">筛选条件</span><button className="text-[11px] text-muted-foreground hover:text-primary" onClick={onReset}>重置</button></div>
        <div className="space-y-4">{children}</div>
      </PopoverContent>
    </Popover>
  );
}

function AgentRow({
  agent,
  selected,
  grouped,
  onToggle,
}: {
  agent: CatalogAgent;
  selected: boolean;
  grouped: boolean;
  onToggle: (path: string) => void;
}) {
  const distinctName = Boolean(agent.name && agent.name.trim() && agent.name.trim() !== agent.id);
  const isLegacyEnv = agent.provider_mode === 'legacy_env';
  const formattedIssues = agent.issues.map(formatCatalogIssue);
  return (
    <div
      className={cn(
        'py-3 transition-colors',
        grouped ? 'pl-9 pr-4' : 'px-4',
        agent.valid ? 'hover:bg-surface-subtle/75' : 'bg-muted/15',
        selected && agent.valid && 'bg-surface-selected/45',
      )}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        disabled={!agent.valid}
        onClick={() => onToggle(agent.path)}
        className="flex w-full items-start gap-3 text-left disabled:cursor-not-allowed disabled:opacity-65"
      >
        <span className="mt-0.5"><Mark selected={selected} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">{distinctName ? agent.name : agent.id}</span>
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{agent.harness}</span>
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
            {distinctName ? `${agent.id} · ${agent.model}` : agent.model}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
            <span>{agent.vendor ?? '未标厂商'}</span>
            {agent.reasoning_effort && agent.reasoning_effort !== 'default' && (
              <Badge className="px-1.5 py-0 text-[9px]">{agent.reasoning_effort}</Badge>
            )}
            {agent.speed_tier && agent.speed_tier !== 'standard' && (
              <Badge className="px-1.5 py-0 text-[9px]">{agent.speed_tier}</Badge>
            )}
            {isLegacyEnv ? (
              <>
                <Badge className="px-1.5 py-0 text-[9px]">环境变量（旧版）</Badge>
                {agent.credential_ready === false && <span className="text-warning">环境变量未就绪</span>}
              </>
            ) : (
              !agent.provider_available && <span className="text-warning">Provider 未就绪</span>
            )}
            {!agent.valid && <span className="text-danger">配置无效</span>}
          </div>
        </div>
      </button>
      {!agent.valid && (
        <div className="mt-2 ml-7 flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger/50 pl-2.5 text-[11px] text-danger">
          <span className="min-w-0 flex-1 leading-4">{formattedIssues.join('；') || '配置校验未通过'}</span>
          <Link
            to="/configs"
            search={{ tab: 'agents', drawer: 'edit-agent', path: agent.path }}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
          >
            <Wrench className="size-3" />前往修复
          </Link>
        </div>
      )}
    </div>
  );
}

function AgentList({
  items,
  totalCount,
  isLoading,
  isError,
  errorMessage,
  onRetry,
  selected,
  viewMode,
  collapsedGroups,
  onToggleCollapse,
  onToggle,
  onToggleGroup,
  onResetFilters,
}: {
  items: CatalogAgent[];
  totalCount: number;
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
  selected: Set<string>;
  viewMode: CatalogViewMode;
  collapsedGroups: Set<string>;
  onToggleCollapse: (groupKey: string) => void;
  onToggle: (path: string) => void;
  onToggleGroup: (paths: string[]) => void;
  onResetFilters: () => void;
}) {
  const reducedMotion = useReducedMotion();
  const groups = useMemo(() => groupAgentsByModelFamily(items), [items]);

  if (isLoading) {
    return (
      <div
        data-testid="batch-agents-loading"
        aria-busy="true"
        aria-label="正在加载 Agent 目录"
        className="divide-y divide-border-subtle"
      >
        {[0, 1, 2, 3].map(idx => (
          <div key={idx} className="flex items-start gap-3 px-4 py-3.5">
            <div className="skeleton mt-0.5 size-4 shrink-0 rounded-[2px] bg-muted/60" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="skeleton h-3.5 w-36 rounded-[2px] bg-muted/60" />
                <div className="skeleton h-3 w-14 rounded-[2px] bg-muted/45" />
              </div>
              <div className="skeleton h-2.5 w-48 rounded-[2px] bg-muted/45" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (isError) {
    return (
      <div
        data-testid="batch-agents-error"
        role="alert"
        className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 py-8 text-center"
      >
        <div className="mb-3 flex size-9 items-center justify-center rounded-[3px] border border-danger/30 bg-danger/5 text-danger">
          <AlertTriangle className="size-4" />
        </div>
        <div className="text-sm font-medium text-foreground">无法加载 Agent 目录</div>
        <p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">
          {errorMessage || '读取工作区 Agent 配置失败，请稍后重试。'}
        </p>
        <Button type="button" variant="secondary" size="sm" className="mt-4" onClick={onRetry}>
          <RefreshCw className="size-3.5" />重试
        </Button>
      </div>
    );
  }
  if (totalCount === 0) {
    return (
      <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 py-8 text-center">
        <div className="mb-3 flex size-10 items-center justify-center rounded-[3px] border bg-muted/40 text-muted-foreground">
          <Bot className="size-4" />
        </div>
        <div className="text-sm font-medium">尚未创建 Agent</div>
        <p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">先在配置库中登记模型与 Harness 参数，保存后可立即加入本批次。</p>
        <Button asChild variant="secondary" size="sm" className="mt-4">
          <Link to="/configs" search={{ tab: 'agents', drawer: 'new-agent' }}><Plus className="size-3.5" />新建 Agent</Link>
        </Button>
      </div>
    );
  }
  if (!items.length) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
        <p className="text-xs text-muted-foreground">没有匹配的 Agent</p>
        <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={onResetFilters}>清空筛选条件</Button>
      </div>
    );
  }
  if (viewMode === 'flat') {
    return (
      <VirtualList
        items={items}
        estimateSize={74}
        maxHeight={360}
        getKey={agent => agent.path}
        renderItem={agent => (
          <AgentRow agent={agent} selected={selected.has(agent.path)} grouped={false} onToggle={onToggle} />
        )}
        listClassName="divide-y divide-border-subtle"
        testId="batch-agents-flat-list"
        ariaLabel="Agent 选择列表"
        itemLabel="个 Agent"
      />
    );
  }

  return (
    <div className="divide-y divide-border" data-testid="batch-agents-grouped-list">
      {groups.map(group => {
        const collapsed = collapsedGroups.has(group.key);
        const isLargeGroup = group.items.length > DEFAULT_VIRTUAL_THRESHOLD;
        const summary = getGroupSelectionSummary(group.items, selected);
        const ariaChecked: boolean | 'mixed' =
          summary.state === 'checked' ? true : summary.state === 'indeterminate' ? 'mixed' : false;
        return (
          <div key={group.key} data-testid={`batch-agent-group-${group.key}`}>
            <div className="flex items-center gap-2 bg-surface-subtle/85 px-4 py-2 transition-colors hover:bg-surface-selected/55">
              <button
                type="button"
                role="checkbox"
                aria-checked={ariaChecked}
                aria-label={`全选模型组 ${group.label}`}
                disabled={summary.disabled}
                onClick={() => onToggleGroup(summary.validPaths)}
                className="flex shrink-0 items-center justify-center rounded-[2px] p-0.5 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Mark state={summary.state} />
              </button>
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={() => onToggleCollapse(group.key)}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-xs font-semibold text-foreground">{group.label}</span>
                  {group.vendors.length === 1 && (
                    <span className="hidden font-mono text-[10px] uppercase tracking-[0.06em] text-muted-foreground sm:inline">
                      {group.vendors[0]}
                    </span>
                  )}
                  {group.invalidCount > 0 && (
                    <Badge className="border-danger/30 bg-danger/10 px-1.5 py-0 text-[9px] text-danger tabular-nums">
                      {group.invalidCount} 无效
                    </Badge>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      'font-mono text-[10px] tabular-nums',
                      summary.checkedCount > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {summary.checkedCount > 0
                      ? `${summary.checkedCount}/${summary.validCount} 已选`
                      : `${group.items.length} 个变体`}
                  </span>
                  <ChevronDown
                    className={cn(
                      'size-3.5 text-muted-foreground transition-transform duration-150',
                      collapsed && '-rotate-90',
                    )}
                  />
                </span>
              </button>
            </div>
            {reducedMotion || isLargeGroup ? (
              !collapsed && (
                <div className="border-t border-border-subtle bg-surface">
                  <VirtualList
                    items={group.items}
                    estimateSize={74}
                    maxHeight={280}
                    getKey={agent => agent.path}
                    renderItem={agent => (
                      <AgentRow agent={agent} selected={selected.has(agent.path)} grouped onToggle={onToggle} />
                    )}
                    listClassName="divide-y divide-border-subtle"
                    testId={`batch-agent-group-list-${group.key}`}
                    itemLabel="个变体"
                  />
                </div>
              )
            ) : (
              <AnimatePresence initial={false}>
                {!collapsed && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={PANEL_TRANSITION}
                    className="overflow-hidden border-t border-border-subtle bg-surface"
                  >
                    <div className="divide-y divide-border-subtle">
                      {group.items.map(agent => (
                        <AgentRow key={agent.path} agent={agent} selected={selected.has(agent.path)} grouped onToggle={onToggle} />
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ContestRow({
  contest,
  selected,
  grouped,
  onToggle,
}: {
  contest: CatalogContest;
  selected: boolean;
  grouped: boolean;
  onToggle: (path: string) => void;
}) {
  return (
    <div
      className={cn(
        'py-3 transition-colors',
        grouped ? 'pl-9 pr-4' : 'px-4',
        contest.valid ? 'hover:bg-surface-subtle/75' : 'bg-muted/15',
        selected && contest.valid && 'bg-surface-selected/45',
      )}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        disabled={!contest.valid}
        onClick={() => onToggle(contest.path)}
        className="flex w-full items-start gap-3 text-left disabled:cursor-not-allowed disabled:opacity-65"
      >
        <span className="mt-0.5"><Mark selected={selected} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">{contest.title}</span>
            <Badge>v{contest.data_version}</Badge>
          </div>
          <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">{contest.id}</div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
            <span>{contest.problem_count} 题</span>
            <span>{judgeKindLabels[contest.judge_kind] ?? contest.judge_kind}</span>
            <span>{Math.round(contest.time_limit_ms / 60_000)} 分钟</span>
            {contest.scoring_mode && <Badge className="px-1.5 py-0 text-[9px]">{formatScoringMode(contest.scoring_mode)}</Badge>}
            {!contest.valid && <span className="text-danger">配置无效</span>}
          </div>
        </div>
      </button>
      {!contest.valid && (
        <div className="mt-2 ml-7 flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger/50 pl-2.5 text-[11px] text-danger">
          <span className="min-w-0 flex-1 leading-4">{contest.issues.map(formatCatalogIssue).join('；') || '配置校验未通过'}</span>
          <Link
            to="/configs/contests/edit"
            search={{ path: contest.path, returnTab: 'contests' }}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
          >
            <Wrench className="size-3" />前往修复
          </Link>
        </div>
      )}
    </div>
  );
}

function ContestList({
  items,
  totalCount,
  isLoading,
  isError,
  errorMessage,
  onRetry,
  selected,
  viewMode,
  collapsedGroups,
  onToggleCollapse,
  onToggle,
  onToggleGroup,
  onResetFilters,
}: {
  items: CatalogContest[];
  totalCount: number;
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
  selected: Set<string>;
  viewMode: CatalogViewMode;
  collapsedGroups: Set<string>;
  onToggleCollapse: (groupKey: string) => void;
  onToggle: (path: string) => void;
  onToggleGroup: (paths: string[]) => void;
  onResetFilters: () => void;
}) {
  const reducedMotion = useReducedMotion();
  const groups = useMemo(() => groupContestsByPlatform(items), [items]);

  if (isLoading) {
    return (
      <div
        data-testid="batch-contests-loading"
        aria-busy="true"
        aria-label="正在加载 Contest 目录"
        className="divide-y divide-border-subtle"
      >
        {[0, 1, 2, 3].map(idx => (
          <div key={idx} className="flex items-start gap-3 px-4 py-3.5">
            <div className="skeleton mt-0.5 size-4 shrink-0 rounded-[2px] bg-muted/60" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="skeleton h-3.5 w-40 rounded-[2px] bg-muted/60" />
                <div className="skeleton h-4 w-8 rounded-[2px] bg-muted/45" />
              </div>
              <div className="skeleton h-2.5 w-44 rounded-[2px] bg-muted/45" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (isError) {
    return (
      <div
        data-testid="batch-contests-error"
        role="alert"
        className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 py-8 text-center"
      >
        <div className="mb-3 flex size-9 items-center justify-center rounded-[3px] border border-danger/30 bg-danger/5 text-danger">
          <AlertTriangle className="size-4" />
        </div>
        <div className="text-sm font-medium text-foreground">无法加载 Contest 目录</div>
        <p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">
          {errorMessage || '读取工作区 Contest 配置失败，请稍后重试。'}
        </p>
        <Button type="button" variant="secondary" size="sm" className="mt-4" onClick={onRetry}>
          <RefreshCw className="size-3.5" />重试
        </Button>
      </div>
    );
  }
  if (totalCount === 0) {
    return (
      <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-6 py-8 text-center">
        <div className="mb-3 flex size-10 items-center justify-center rounded-[3px] border bg-muted/40 text-muted-foreground">
          <FileCheck2 className="size-4" />
        </div>
        <div className="text-sm font-medium">尚未创建 Contest</div>
        <p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">上传比赛题面并配置本地答案或远端 OJ 判题，即可加入评测批次。</p>
        <Button asChild variant="secondary" size="sm" className="mt-4">
          <Link to="/configs/contests/new" search={{ returnTab: 'contests' }}><Plus className="size-3.5" />新建 Contest</Link>
        </Button>
      </div>
    );
  }
  if (!items.length) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
        <p className="text-xs text-muted-foreground">没有匹配的 Contest</p>
        <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={onResetFilters}>清空筛选条件</Button>
      </div>
    );
  }
  if (viewMode === 'flat') {
    return (
      <VirtualList
        items={items}
        estimateSize={74}
        maxHeight={360}
        getKey={contest => contest.path}
        renderItem={contest => (
          <ContestRow contest={contest} selected={selected.has(contest.path)} grouped={false} onToggle={onToggle} />
        )}
        listClassName="divide-y divide-border-subtle"
        testId="batch-contests-flat-list"
        ariaLabel="Contest 选择列表"
        itemLabel="场赛事"
      />
    );
  }

  return (
    <div className="divide-y divide-border" data-testid="batch-contests-grouped-list">
      {groups.map(group => {
        const collapsed = collapsedGroups.has(group.key);
        const isLargeGroup = group.items.length > DEFAULT_VIRTUAL_THRESHOLD;
        const summary = getGroupSelectionSummary(group.items, selected);
        const ariaChecked: boolean | 'mixed' =
          summary.state === 'checked' ? true : summary.state === 'indeterminate' ? 'mixed' : false;
        return (
          <div key={group.key} data-testid={`batch-contest-group-${group.key}`}>
            <div className="flex items-center gap-2 bg-surface-subtle/85 px-4 py-2 transition-colors hover:bg-surface-selected/55">
              <button
                type="button"
                role="checkbox"
                aria-checked={ariaChecked}
                aria-label={`全选平台组 ${group.label}`}
                disabled={summary.disabled}
                onClick={() => onToggleGroup(summary.validPaths)}
                className="flex shrink-0 items-center justify-center rounded-[2px] p-0.5 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Mark state={summary.state} />
              </button>
              <button
                type="button"
                aria-expanded={!collapsed}
                onClick={() => onToggleCollapse(group.key)}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-semibold text-foreground">{group.label}</span>
                  {group.invalidCount > 0 && (
                    <Badge className="border-danger/30 bg-danger/10 px-1.5 py-0 text-[9px] text-danger tabular-nums">
                      {group.invalidCount} 无效
                    </Badge>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span
                    className={cn(
                      'font-mono text-[10px] tabular-nums',
                      summary.checkedCount > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {summary.checkedCount > 0
                      ? `${summary.checkedCount}/${summary.validCount} 已选`
                      : `${group.items.length} 场赛事`}
                  </span>
                  <ChevronDown
                    className={cn(
                      'size-3.5 text-muted-foreground transition-transform duration-150',
                      collapsed && '-rotate-90',
                    )}
                  />
                </span>
              </button>
            </div>
            {reducedMotion || isLargeGroup ? (
              !collapsed && (
                <div className="border-t border-border-subtle bg-surface">
                  <VirtualList
                    items={group.items}
                    estimateSize={74}
                    maxHeight={280}
                    getKey={contest => contest.path}
                    renderItem={contest => (
                      <ContestRow contest={contest} selected={selected.has(contest.path)} grouped onToggle={onToggle} />
                    )}
                    listClassName="divide-y divide-border-subtle"
                    testId={`batch-contest-group-list-${group.key}`}
                    itemLabel="场赛事"
                  />
                </div>
              )
            ) : (
              <AnimatePresence initial={false}>
                {!collapsed && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={PANEL_TRANSITION}
                    className="overflow-hidden border-t border-border-subtle bg-surface"
                  >
                    <div className="divide-y divide-border-subtle">
                      {group.items.map(contest => (
                        <ContestRow key={contest.path} contest={contest} selected={selected.has(contest.path)} grouped onToggle={onToggle} />
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            )}
          </div>
        );
      })}
    </div>
  );
}

function MatrixAgentPicker({
  agents,
  selectedAgents,
  selectedContests,
  onToggle,
  onToggleGroup,
}: {
  agents: CatalogAgent[];
  selectedAgents: Set<string>;
  selectedContests: CatalogContest[];
  onToggle: (path: string) => void;
  onToggleGroup: (paths: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const validCount = agents.filter(agent => agent.valid).length;
  const allSelectedContestsRemote =
    selectedContests.length > 0 && selectedContests.every(contest => contest.judge_kind !== 'local');

  const filtered = useMemo(
    () => filterCatalogAgents(agents, { query }),
    [agents, query],
  );
  const groups = useMemo(() => groupAgentsByModelFamily(filtered), [filtered]);

  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery(''); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted active:scale-[0.98]',
            open && 'border-primary/60 bg-muted',
          )}
        >
          <Plus className="size-3.5" />
          <span>调整 Agent</span>
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {selectedAgents.size}/{validCount}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        collisionPadding={16}
        className="flex max-h-[min(420px,var(--radix-popover-content-available-height))] w-[356px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0"
      >
        <div className="shrink-0 border-b px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">原地调整 Agent</span>
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
              已选 {selectedAgents.size} / {validCount} 可用
            </span>
          </div>
          <label className="relative mt-2 block">
            <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
            <Input
              className="h-8 pl-8 text-xs"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="搜索 Agent、模型或 Harness"
              aria-label="在矩阵中搜索 Agent"
            />
          </label>
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 divide-y divide-border overflow-y-auto" data-testid="matrix-agent-picker-list">
          {groups.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-muted-foreground">没有匹配的 Agent</div>
          ) : (
            groups.map(group => {
              const summary = getGroupSelectionSummary(group.items, selectedAgents);
              const allGroupSelected = summary.state === 'checked';
              return (
                <div key={group.key} data-testid={`matrix-agent-group-${group.key}`}>
                  <div className="flex items-center justify-between gap-2 bg-surface-subtle/90 px-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-mono text-[11px] font-semibold text-foreground">{group.label}</span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {summary.checkedCount}/{summary.validCount}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={summary.disabled}
                      aria-label={`${allGroupSelected ? '取消本组' : '全选本组'} ${group.label}`}
                      onClick={() => onToggleGroup(summary.validPaths)}
                      className="shrink-0 text-[11px] font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {allGroupSelected ? '取消本组' : '全选本组'}
                    </button>
                  </div>
                  <div className="border-t border-border-subtle bg-surface">
                    <VirtualList
                      items={group.items}
                      estimateSize={54}
                      maxHeight={240}
                      getKey={agent => agent.path}
                      listClassName="divide-y divide-border-subtle"
                      itemLabel="个变体"
                      renderItem={agent => {
                        const checked = selectedAgents.has(agent.path);
                        const display = agent.name?.trim() || agent.id;
                        const isLegacyEnv = agent.provider_mode === 'legacy_env';
                        const notReady = isLegacyEnv ? agent.credential_ready === false : !agent.provider_available;
                        const localOnlyWarn = agent.harness === 'builtin-responses' && allSelectedContestsRemote;
                        return (
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            disabled={!agent.valid}
                            onClick={() => onToggle(agent.path)}
                            className={cn(
                              'flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-subtle/75 disabled:cursor-not-allowed disabled:opacity-55',
                              checked && 'bg-surface-selected/45',
                            )}
                          >
                            <span className="mt-0.5"><Mark selected={checked} /></span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">{display}</span>
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{agent.harness}</span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                                <span className="truncate font-mono text-muted-foreground">{agent.model}</span>
                                {agent.reasoning_effort && agent.reasoning_effort !== 'default' && (
                                  <Badge className="px-1.5 py-0 text-[9px]">{agent.reasoning_effort}</Badge>
                                )}
                                {agent.speed_tier && agent.speed_tier !== 'standard' && (
                                  <Badge className="px-1.5 py-0 text-[9px]">{agent.speed_tier}</Badge>
                                )}
                                {!agent.valid && <span className="text-danger">配置无效</span>}
                                {agent.valid && notReady && (
                                  <span className="text-warning">{isLegacyEnv ? '环境变量未就绪' : 'Provider 未就绪'}</span>
                                )}
                                {agent.valid && localOnlyWarn && (
                                  <span className="text-warning">仅支持本地赛</span>
                                )}
                              </div>
                            </div>
                          </button>
                        );
                      }}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div className="flex shrink-0 items-center justify-between border-t bg-muted/20 px-3 py-2 text-[10px] text-muted-foreground">
          <span>增删即时生效，保留其余行勾选</span>
          <Link to="/configs" search={{ tab: 'agents' }} className="text-primary hover:underline">配置库</Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function MatrixContestPicker({
  contests,
  selectedContests,
  selectedAgents,
  onToggle,
  onToggleGroup,
}: {
  contests: CatalogContest[];
  selectedContests: Set<string>;
  selectedAgents: CatalogAgent[];
  onToggle: (path: string) => void;
  onToggleGroup: (paths: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const validCount = contests.filter(contest => contest.valid).length;
  const allSelectedAgentsBuiltin =
    selectedAgents.length > 0 && selectedAgents.every(agent => agent.harness === 'builtin-responses');

  const filtered = useMemo(
    () => filterCatalogContests(contests, { query }),
    [contests, query],
  );
  const groups = useMemo(() => groupContestsByPlatform(filtered), [filtered]);

  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery(''); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted active:scale-[0.98]',
            open && 'border-primary/60 bg-muted',
          )}
        >
          <Plus className="size-3.5" />
          <span>调整 Contest</span>
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {selectedContests.size}/{validCount}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        collisionPadding={16}
        className="flex max-h-[min(420px,var(--radix-popover-content-available-height))] w-[356px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden p-0"
      >
        <div className="shrink-0 border-b px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold">原地调整 Contest</span>
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
              已选 {selectedContests.size} / {validCount} 可用
            </span>
          </div>
          <label className="relative mt-2 block">
            <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
            <Input
              className="h-8 pl-8 text-xs"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="搜索赛事名称、ID 或判题平台"
              aria-label="在矩阵中搜索 Contest"
            />
          </label>
        </div>
        <div className="scrollbar-thin min-h-0 flex-1 divide-y divide-border overflow-y-auto" data-testid="matrix-contest-picker-list">
          {groups.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-muted-foreground">没有匹配的 Contest</div>
          ) : (
            groups.map(group => {
              const summary = getGroupSelectionSummary(group.items, selectedContests);
              const allGroupSelected = summary.state === 'checked';
              return (
                <div key={group.key} data-testid={`matrix-contest-group-${group.key}`}>
                  <div className="flex items-center justify-between gap-2 bg-surface-subtle/90 px-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[11px] font-semibold text-foreground">{group.label}</span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {summary.checkedCount}/{summary.validCount}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={summary.disabled}
                      aria-label={`${allGroupSelected ? '取消本组' : '全选本组'} ${group.label}`}
                      onClick={() => onToggleGroup(summary.validPaths)}
                      className="shrink-0 text-[11px] font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {allGroupSelected ? '取消本组' : '全选本组'}
                    </button>
                  </div>
                  <div className="border-t border-border-subtle bg-surface">
                    <VirtualList
                      items={group.items}
                      estimateSize={54}
                      maxHeight={240}
                      getKey={contest => contest.path}
                      listClassName="divide-y divide-border-subtle"
                      itemLabel="场赛事"
                      renderItem={contest => {
                        const checked = selectedContests.has(contest.path);
                        const incompatibleWarn = allSelectedAgentsBuiltin && contest.judge_kind !== 'local';
                        return (
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            disabled={!contest.valid}
                            onClick={() => onToggle(contest.path)}
                            className={cn(
                              'flex w-full items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-surface-subtle/75 disabled:cursor-not-allowed disabled:opacity-55',
                              checked && 'bg-surface-selected/45',
                            )}
                          >
                            <span className="mt-0.5"><Mark selected={checked} /></span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate text-xs font-medium text-foreground">{contest.title}</span>
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                  {formatContestDuration(contest.time_limit_ms)} · v{contest.data_version}
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                                <span className="font-mono text-muted-foreground">{contest.problem_count} 题</span>
                                {contest.scoring_mode && (
                                  <Badge className="px-1.5 py-0 text-[9px]">{formatScoringMode(contest.scoring_mode)}</Badge>
                                )}
                                {!contest.valid && <span className="text-danger">配置无效</span>}
                                {contest.valid && incompatibleWarn && <span className="text-warning">与当前 Agent 不兼容</span>}
                              </div>
                            </div>
                          </button>
                        );
                      }}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div className="flex shrink-0 items-center justify-between border-t bg-muted/20 px-3 py-2 text-[10px] text-muted-foreground">
          <span>增删即时生效，保留其余列勾选</span>
          <Link to="/configs" search={{ tab: 'contests' }} className="text-primary hover:underline">配置库</Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export const MAX_CHUNKED_PLAN_CELLS = 50_000;
export const MAX_SERVER_MATRIX_CELLS = MAX_CHUNKED_PLAN_CELLS;

export function deriveCatalogCompatibility(
  agent: CatalogAgent,
  contest: CatalogContest,
  docker = true,
): { agent: string; contest: string; compatible: boolean; reason?: string } {
  if (!agent.valid) {
    return { agent: agent.path, contest: contest.path, compatible: false, reason: agent.issues[0] ?? 'Agent 配置无效' };
  }
  if (!contest.valid) {
    return { agent: agent.path, contest: contest.path, compatible: false, reason: contest.issues[0] ?? 'Contest 配置无效' };
  }
  if (docker && agent.harness === 'builtin-responses' && (contest.judge_kind !== 'local' || (contest.attachment_count ?? 0) > 0)) {
    return {
      agent: agent.path,
      contest: contest.path,
      compatible: false,
      reason: `Incompatible cell ${agent.id} × ${contest.id}: built-in Responses supports PDF and local answers only`,
    };
  }
  return { agent: agent.path, contest: contest.path, compatible: true };
}

function buildCatalogCompatibilityMap(
  selectedAgents: readonly CatalogAgent[],
  selectedContests: readonly CatalogContest[],
  docker: boolean,
) {
  const map = new Map<string, { agent: string; contest: string; compatible: boolean; reason?: string }>();
  for (const agent of selectedAgents) {
    for (const contest of selectedContests) {
      map.set(cellKey(agent.path, contest.path), deriveCatalogCompatibility(agent, contest, docker));
    }
  }
  return map;
}

export function NewBatchPage() {
  const search = useSearch({ strict: false }) as { addAgent?: string; addContest?: string };
  const location = useLocation();
  const [composer, dispatch] = useReducer(batchComposerReducer, undefined, () => createInitialBatchComposerState(readDraft()));
  const [backend, setBackend] = useState('docker');
  const [vmJson, setVmJson] = useState(() => JSON.stringify({
    kernel_sha: 'sha256:', rootfs_sha: 'sha256:', backend_version: '', harness_version: '',
    bin_path: '/bin/agent', managed: { rootfs_path: '', kernel_path: '' },
  }, null, 2));
  const execution = useMemo(() => {
    if (backend === 'docker') return executionConfigSchema.parse({ backend });
    try {
      const config = JSON.parse(vmJson);
      const parsed = executionConfigSchema.safeParse({ ...config, backend: 'vexelos-vm', topology: backend });
      return parsed.data;
    } catch {
      return undefined;
    }
  }, [backend, vmJson]);
  const [rerunBanner, setRerunBanner] = useState<RerunBannerState | null>(null);
  const [agentSearch, setAgentSearch] = useState('');
  const [contestSearch, setContestSearch] = useState('');
  const [vendor, setVendor] = useState('all');
  const [harness, setHarness] = useState('all');
  const [speedTier, setSpeedTier] = useState<AgentSpeedFilter>('all');
  const [judge, setJudge] = useState('all');
  const [agentsOnlySelected, setAgentsOnlySelected] = useState(false);
  const [contestsOnlySelected, setContestsOnlySelected] = useState(false);
  const [agentViewOverride, setAgentViewOverride] = useState<CatalogViewMode | undefined>(undefined);
  const [contestViewOverride, setContestViewOverride] = useState<CatalogViewMode | undefined>(undefined);
  const [collapsedAgentGroups, setCollapsedAgentGroups] = useState<Set<string>>(() => new Set());
  const [collapsedContestGroups, setCollapsedContestGroups] = useState<Set<string>>(() => new Set());
  const autoPreflightGenRef = useRef<number | null>(null);
  const autoChunkPlanGenRef = useRef<number | null>(null);
  const consumedRerunTokenRef = useRef<string | null>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const agentsQuery = useQuery({ queryKey: queryKeys.catalogAgents, queryFn: studioApi.catalogAgents, refetchOnMount: 'always' });
  const contestsQuery = useQuery({ queryKey: queryKeys.catalogContests, queryFn: studioApi.catalogContests, refetchOnMount: 'always' });
  const batches = useQuery({ queryKey: queryKeys.batches, queryFn: studioApi.batches });

  const selectedAgents = useMemo(() => new Set(composer.selectedAgents), [composer.selectedAgents]);
  const selectedContests = useMemo(() => new Set(composer.selectedContests), [composer.selectedContests]);
  const selectedCells = useMemo(() => new Set(composer.selectedCells), [composer.selectedCells]);
  const agentPaths = useMemo(() => [...composer.selectedAgents].sort(), [composer.selectedAgents]);
  const contestPaths = useMemo(() => [...composer.selectedContests].sort(), [composer.selectedContests]);
  const exceedsServerMatrixLimit = agentPaths.length * contestPaths.length > MAX_SERVER_MATRIX_CELLS;
  const exceedsChunkedPlanLimit = selectedCells.size > MAX_CHUNKED_PLAN_CELLS;

  const matrixBackend = backend === 'docker' ? 'docker' : 'vexelos-vm';
  const matrix = useQuery({
    queryKey: [...queryKeys.matrix(agentPaths, contestPaths), matrixBackend],
    queryFn: () => studioApi.matrix(agentPaths, contestPaths, matrixBackend),
    enabled:
      composer.stage !== 'catalog' &&
      agentPaths.length > 0 &&
      contestPaths.length > 0 &&
      !exceedsServerMatrixLimit,
    placeholderData: previousData => previousData,
  });
  const coverage = useQuery({
    queryKey: queryKeys.coverage,
    queryFn: studioApi.coverage,
    enabled: composer.stage === 'matrix',
  });
  const coverageStatus: 'loading' | 'ready' | 'error' = coverage.isError
    ? 'error'
    : coverage.isSuccess
      ? 'ready'
      : 'loading';
  const agents = agentsQuery.data?.agents ?? [];
  const contests = contestsQuery.data?.contests ?? [];
  const selectedAgentEntries = useMemo(
    () => agents.filter(agent => selectedAgents.has(agent.path)),
    [agents, selectedAgents],
  );
  const selectedContestEntries = useMemo(
    () => contests.filter(contest => selectedContests.has(contest.path)),
    [contests, selectedContests],
  );
  const agentByPath = useMemo(
    () => new Map(agents.map(agent => [agent.path, agent])),
    [agents],
  );
  const contestByPath = useMemo(
    () => new Map(contests.map(contest => [contest.path, contest])),
    [contests],
  );
  const compatibility = useMemo(() => {
    if (composer.stage === 'catalog') {
      return new Map<string, { agent: string; contest: string; compatible: boolean; reason?: string }>();
    }
    if (exceedsServerMatrixLimit) {
      return buildCatalogCompatibilityMap(selectedAgentEntries, selectedContestEntries, matrixBackend === 'docker');
    }
    return new Map(matrix.data?.cells.map(cell => [cellKey(cell.agent, cell.contest), cell]));
  }, [composer.stage, exceedsServerMatrixLimit, selectedAgentEntries, selectedContestEntries, matrix.data, matrixBackend]);

  useEffect(() => {
    if (!agentsQuery.isFetchedAfterMount || agentsQuery.isFetching || !agentsQuery.isSuccess) return;
    dispatch({ type: 'RECONCILE_AGENTS', validPaths: new Set(agentsQuery.data.agents.filter(a => a.valid).map(a => a.path)) });
  }, [agentsQuery.data, agentsQuery.isFetchedAfterMount, agentsQuery.isFetching, agentsQuery.isSuccess]);
  useEffect(() => {
    if (!contestsQuery.isFetchedAfterMount || contestsQuery.isFetching || !contestsQuery.isSuccess) return;
    dispatch({ type: 'RECONCILE_CONTESTS', validPaths: new Set(contestsQuery.data.contests.filter(c => c.valid).map(c => c.path)) });
  }, [contestsQuery.data, contestsQuery.isFetchedAfterMount, contestsQuery.isFetching, contestsQuery.isSuccess]);
  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({
        agents: composer.selectedAgents,
        contests: composer.selectedContests,
        cells: composer.selectedCells.length > MAX_CHUNKED_PLAN_CELLS ? [] : composer.selectedCells,
      }));
    } catch {
      // Ignore sessionStorage quota or availability failures on very large drafts.
    }
  }, [composer.selectedAgents, composer.selectedContests, composer.selectedCells]);
  useEffect(() => {
    if (composer.stage === 'catalog') return;
    if (exceedsServerMatrixLimit) {
      if (compatibility.size === 0) return;
      let hasIncompatible = false;
      for (const cell of compatibility.values()) {
        if (!cell.compatible) {
          hasIncompatible = true;
          break;
        }
      }
      if (!hasIncompatible) return;
      const compatibleMap = new Map<string, boolean>();
      for (const [key, cell] of compatibility) {
        if (!cell.compatible) compatibleMap.set(key, false);
      }
      dispatch({ type: 'FILTER_INCOMPATIBLE', compatibleMap });
      return;
    }
    if (!matrix.data || matrix.isPlaceholderData) return;
    dispatch({ type: 'FILTER_INCOMPATIBLE', compatibleMap: new Map(matrix.data.cells.map(cell => [cellKey(cell.agent, cell.contest), cell.compatible])) });
  }, [composer.stage, exceedsServerMatrixLimit, compatibility, matrix.data, matrix.isPlaceholderData]);

  useEffect(() => {
    const token = extractRerunToken(location.hash || location.searchStr || '');
    if (!token || consumedRerunTokenRef.current === token) return;

    const agentsReady = agentsQuery.isFetchedAfterMount && !agentsQuery.isFetching && agentsQuery.isSuccess;
    const contestsReady = contestsQuery.isFetchedAfterMount && !contestsQuery.isFetching && contestsQuery.isSuccess;
    if (!agentsReady || !contestsReady) return;

    consumedRerunTokenRef.current = token;
    const handoff = readRerunHandoff(token);

    void navigate({
      to: '/batches/new',
      search: (prev: Record<string, unknown>) => prev,
      hash: '',
      replace: true,
    } as never);

    if (!handoff || handoff.pairs.length === 0) {
      toast.warning('未找到有效的补跑组合', { description: '请返回覆盖率页面重新勾选需要补跑的条目。' });
      return;
    }

    const resolved = resolveRerunHandoff(handoff, agents, contests);
    if (resolved.cellKeys.length > 0) {
      dispatch({
        type: 'HYDRATE_RERUN',
        agents: resolved.agentPaths,
        contests: resolved.contestPaths,
        cells: resolved.cellKeys,
      });
    }
    setRerunBanner({
      matchedCount: resolved.matchedCount,
      skippedCount: resolved.skippedCount,
      warnings: resolved.warnings,
    });
    if (resolved.cellKeys.length === 0 && resolved.warnings.length > 0) {
      toast.warning('所选补跑组合在目录中不可用', { description: resolved.warnings.slice(0, 2).join('；') });
    }
  }, [
    location.hash,
    location.searchStr,
    agentsQuery.data,
    contestsQuery.data,
    agentsQuery.isFetchedAfterMount,
    contestsQuery.isFetchedAfterMount,
    agentsQuery.isFetching,
    contestsQuery.isFetching,
    agentsQuery.isSuccess,
    contestsQuery.isSuccess,
    agents,
    contests,
    navigate,
  ]);

  useEffect(() => {
    const legacyRaw = sessionStorage.getItem('cr.batch.pending');
    let legacyPending: { kind: 'agent' | 'contest'; path: string } | null = null;
    if (legacyRaw) {
      try {
        const parsed = JSON.parse(legacyRaw) as { kind?: unknown; path?: unknown };
        if (
          (parsed?.kind === 'agent' || parsed?.kind === 'contest') &&
          typeof parsed.path === 'string' &&
          parsed.path.trim().length > 0
        ) {
          legacyPending = { kind: parsed.kind, path: parsed.path };
        } else {
          sessionStorage.removeItem('cr.batch.pending');
        }
      } catch {
        sessionStorage.removeItem('cr.batch.pending');
      }
    }

    const reqAgent = search.addAgent ?? (legacyPending?.kind === 'agent' ? legacyPending.path : undefined);
    const reqContest = search.addContest ?? (legacyPending?.kind === 'contest' ? legacyPending.path : undefined);
    if (!reqAgent && !reqContest) return;

    const agentsReady = agentsQuery.isFetchedAfterMount && !agentsQuery.isFetching && agentsQuery.isSuccess;
    const contestsReady = contestsQuery.isFetchedAfterMount && !contestsQuery.isFetching && contestsQuery.isSuccess;

    let consumedAgent = false;
    let consumedContest = false;

    if (reqAgent && agentsReady) {
      consumedAgent = true;
      const entry = findUniqueCatalogMatch(agents, reqAgent);
      if (entry?.valid) {
        const validContests = contestsReady ? new Set(contests.filter(c => c.valid).map(c => c.path)) : undefined;
        dispatch({ type: 'ADD_PENDING', kind: 'agent', path: entry.path, validOpposite: validContests });
      } else {
        toast.warning('未能将指定 Agent 加入批次', { description: entry ? '该 Agent 当前配置无效' : `未找到 ${reqAgent}` });
      }
    }

    if (reqContest && contestsReady) {
      consumedContest = true;
      const entry = findUniqueCatalogMatch(contests, reqContest);
      if (entry?.valid) {
        const validAgents = agentsReady ? new Set(agents.filter(a => a.valid).map(a => a.path)) : undefined;
        dispatch({ type: 'ADD_PENDING', kind: 'contest', path: entry.path, validOpposite: validAgents });
      } else {
        toast.warning('未能将指定 Contest 加入批次', { description: entry ? '该 Contest 当前配置无效' : `未找到 ${reqContest}` });
      }
    }

    if (consumedAgent || consumedContest) {
      if ((consumedAgent && search.addAgent) || (consumedContest && search.addContest)) {
        void navigate({
          search: (prev: Record<string, unknown>) => {
            const next = { ...prev };
            if (consumedAgent) delete next.addAgent;
            if (consumedContest) delete next.addContest;
            return next;
          },
          replace: true,
        } as never);
      }
      if ((consumedAgent && legacyPending?.kind === 'agent') || (consumedContest && legacyPending?.kind === 'contest')) {
        sessionStorage.removeItem('cr.batch.pending');
      }
    }
  }, [
    search.addAgent, search.addContest,
    agentsQuery.data, contestsQuery.data,
    agentsQuery.isFetchedAfterMount, contestsQuery.isFetchedAfterMount,
    agentsQuery.isFetching, contestsQuery.isFetching,
    agentsQuery.isSuccess, contestsQuery.isSuccess,
    agents, contests, navigate,
  ]);

  const toggleRow = (agent: string) => {
    const keys = contestPaths.map(contest => cellKey(agent, contest)).filter(key => compatibility.get(key)?.compatible);
    dispatch({ type: 'TOGGLE_CELL_GROUP', keys });
  };
  const toggleColumn = (contest: string) => {
    const keys = agentPaths.map(agent => cellKey(agent, contest)).filter(key => compatibility.get(key)?.compatible);
    dispatch({ type: 'TOGGLE_CELL_GROUP', keys });
  };

  const agentFilterCount = Number(vendor !== 'all') + Number(harness !== 'all') + Number(speedTier !== 'all');
  const filteredAgents = useMemo(() => {
    const base = filterCatalogAgents(agents, {
      query: agentSearch,
      vendor,
      harness,
      speedTier,
    });
    return agentsOnlySelected ? base.filter(agent => selectedAgents.has(agent.path)) : base;
  }, [agents, agentSearch, vendor, harness, speedTier, agentsOnlySelected, selectedAgents]);

  const filteredContests = useMemo(() => {
    const base = filterCatalogContests(contests, {
      query: contestSearch,
      platform: judge,
    });
    return contestsOnlySelected ? base.filter(contest => selectedContests.has(contest.path)) : base;
  }, [contests, contestSearch, judge, contestsOnlySelected, selectedContests]);

  const allAgentGroups = useMemo(() => groupAgentsByModelFamily(agents), [agents]);
  const allContestGroups = useMemo(() => groupContestsByPlatform(contests), [contests]);
  const agentViewMode: CatalogViewMode = agentViewOverride ?? (shouldDefaultGrouped(allAgentGroups) ? 'grouped' : 'flat');
  const contestViewMode: CatalogViewMode = contestViewOverride ?? (shouldDefaultGrouped(allContestGroups) ? 'grouped' : 'flat');
  const filteredAgentGroupKeys = useMemo(() => groupAgentsByModelFamily(filteredAgents).map(g => g.key), [filteredAgents]);
  const filteredContestGroupKeys = useMemo(() => groupContestsByPlatform(filteredContests).map(g => g.key), [filteredContests]);
  const allAgentsCollapsed = filteredAgentGroupKeys.length > 0 && filteredAgentGroupKeys.every(k => collapsedAgentGroups.has(k));
  const allContestsCollapsed = filteredContestGroupKeys.length > 0 && filteredContestGroupKeys.every(k => collapsedContestGroups.has(k));

  const agentHarnesses = useMemo(() => [...new Set(agents.map(a => a.harness))].sort((a, b) => a.localeCompare(b, 'en')), [agents]);
  const contestPlatformCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const contest of contests) {
      counts.set(contest.judge_kind, (counts.get(contest.judge_kind) ?? 0) + 1);
    }
    return counts;
  }, [contests]);
  const activeContestPlatforms = useMemo(
    () => collectContestPlatforms(contests).filter(platform => (contestPlatformCounts.get(platform) ?? 0) > 0),
    [contests, contestPlatformCounts],
  );

  const buildSelectedPairs = () => composer.selectedCells.map(key => {
    const [agent, contest] = parseCell(key);
    return { agent, contest };
  });
  const reviewPairs = useMemo(
    () => (composer.stage === 'review' ? buildSelectedPairs() : []),
    [composer.stage, composer.selectedCells],
  );
  const preview = useMutation({
    mutationFn: async (vars: { gen: number; chunkSize: number | null }) => {
      const pairs = composer.stage === 'review' ? reviewPairs : buildSelectedPairs();
      const result = await studioApi.planCells(
        pairs.map(cell => ({ ...cell, ...(composer.repeats > 1 ? { repeats: composer.repeats } : {}) })),
        vars.chunkSize ?? undefined, execution,
      );
      return { gen: vars.gen, result };
    },
    onSuccess: ({ gen, result }) => dispatch({ type: 'PLAN_READY', plan: result, gen }),
    onError: (error: Error) => toast.error('计划生成失败', { description: error.message }),
  });
  const preflightCheck = useMutation({
    mutationFn: async (gen: number) => {
      const pairs = composer.stage === 'review' ? reviewPairs : buildSelectedPairs();
      const report = await studioApi.preflight(pairs, execution);
      return { gen, report };
    },
    onSuccess: ({ gen, report }) => dispatch({ type: 'SET_PREFLIGHT', preflight: report, gen }),
    onError: (error: Error) => toast.error('Preflight 执行失败', { description: error.message }),
  });

  const planValid = Boolean(composer.plan && composer.planGen === composer.selectionGen);

  // Re-plan automatically in Step 3 when chunk size changes.
  useEffect(() => {
    if (composer.stage !== 'review' || planValid || composer.selectedCells.length === 0) return;
    if (autoChunkPlanGenRef.current === composer.selectionGen) return;
    autoChunkPlanGenRef.current = composer.selectionGen;
    preview.mutate({ gen: composer.selectionGen, chunkSize: composer.chunkSize });
  }, [composer.stage, composer.selectionGen, composer.chunkSize, planValid, composer.selectedCells.length]);

  // Auto-run Preflight once upon entering Step 3 for the current selection generation
  useEffect(() => {
    if (composer.stage !== 'review' || !planValid || composer.selectedCells.length === 0) return;
    if (composer.preflight && composer.preflightGen === composer.selectionGen) return;
    if (autoPreflightGenRef.current === composer.selectionGen) return;
    autoPreflightGenRef.current = composer.selectionGen;
    preflightCheck.mutate(composer.selectionGen);
  }, [composer.stage, composer.selectionGen, composer.preflight, composer.preflightGen, planValid, composer.selectedCells.length]);

  const start = useMutation({
    mutationFn: () => {
      if (!composer.plan || composer.planGen !== composer.selectionGen) {
        return Promise.reject(new Error('选择已变更，请重新生成执行计划'));
      }
      if (composer.plan.chunked && (composer.plan.chunk_count ?? 1) > 1) {
        return studioApi.startChunkedBatch({
          token: composer.plan.token,
          ...(composer.concurrency ? { concurrency: composer.concurrency } : {}),
        });
      }
      return studioApi.startBatch(composer.plan.token, composer.concurrency);
    },
    onSuccess: async result => {
      sessionStorage.removeItem(draftKey);
      if (result.chunk_count && result.chunk_count > 1) {
        toast.success(`已排队启动 ${result.chunk_count} 个分片批次`, {
          description: `首个批次 ${result.id.slice(0, 8)} · 分片组 ${result.chunk_group_id?.slice(0, 12) ?? ''}`,
        });
      } else {
        toast.success('批次已启动', { description: `批次 ${result.id.slice(0, 8)}` });
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.batches });
      void navigate({ to: '/' });
    },
    onError: (error: Error) => toast.error('批次启动失败', { description: error.message }),
  });

  const goReview = () => {
    if (exceedsChunkedPlanLimit) {
      toast.warning('超出单次分片计划容量上限', {
        description: `当前已选 ${selectedCells.size.toLocaleString()} 个组合，请缩减至 ${MAX_CHUNKED_PLAN_CELLS.toLocaleString()} 格以内后再核对计划。`,
      });
      return;
    }
    if (planValid) dispatch({ type: 'SET_STAGE', stage: 'review' });
    else preview.mutate({ gen: composer.selectionGen, chunkSize: composer.chunkSize });
  };
  const matrixRecalculating = !exceedsServerMatrixLimit && matrix.isFetching && Boolean(matrix.data);
  const ready = useMemo(() => {
    if (composer.stage !== 'matrix' || selectedCells.size === 0 || exceedsChunkedPlanLimit) return false;
    if (!exceedsServerMatrixLimit && (matrix.isPlaceholderData || matrix.isFetching)) return false;
    for (const key of selectedCells) {
      if (!compatibility.get(key)?.compatible) return false;
    }
    return true;
  }, [
    composer.stage,
    selectedCells,
    exceedsChunkedPlanLimit,
    exceedsServerMatrixLimit,
    matrix.isPlaceholderData,
    matrix.isFetching,
    compatibility,
  ]);
  const hasCompatibleCells = useMemo(() => {
    for (const cell of compatibility.values()) {
      if (cell.compatible) return true;
    }
    return false;
  }, [compatibility]);
  const estimatedMs = useMemo(() => {
    if (composer.stage !== 'review') return 0;
    let total = 0;
    for (const pair of reviewPairs) {
      total += contestByPath.get(pair.contest)?.time_limit_ms ?? 0;
    }
    return total * composer.repeats;
  }, [composer.stage, reviewPairs, contestByPath, composer.repeats]);
  const totalJobs = selectedCells.size * composer.repeats;
  const isChunkedPlan = Boolean(composer.plan?.chunked && (composer.plan.chunk_count ?? 1) > 1);
  const planTotalJobs = composer.plan?.total_jobs ?? composer.plan?.jobs.length ?? totalJobs;
  const planChunkCount = composer.plan?.chunk_count ?? 1;
  const stageIndex = stages.findIndex(([id]) => id === composer.stage);
  const agentFlatVirtualized = agentViewMode === 'flat' && filteredAgents.length > DEFAULT_VIRTUAL_THRESHOLD;
  const contestFlatVirtualized = contestViewMode === 'flat' && filteredContests.length > DEFAULT_VIRTUAL_THRESHOLD;

  return <div className="pb-6">
    <Link to="/" className="mb-5 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-primary"><ArrowLeft className="size-3.5" />返回运行总览</Link>
    <PageHeader eyebrow="02 · 新建批次" title="新建评测批次" description="先检索配置，再精修矩阵，最后锁定修订并启动执行计划。" />
    <ol className="mb-7 flex items-center border-y" aria-label="批次创建步骤">
      {stages.map(([id, label], index) => (
        <li key={id} className="flex-1">
          <button
            disabled={index >= stageIndex}
            onClick={() => dispatch({ type: 'SET_STAGE', stage: id })}
            className={cn('relative flex h-12 w-full items-center justify-center gap-2 text-xs text-muted-foreground disabled:cursor-default', index === stageIndex && 'font-medium text-foreground', index < stageIndex && 'text-foreground hover:bg-muted/30')}
          >
            {index === stageIndex && <motion.span layoutId="batch-stage" transition={SPRING_INDICATOR} className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />}
            <span className="font-mono text-[10px] opacity-65">0{index + 1}</span>{label}
          </button>
        </li>
      ))}
    </ol>

    {rerunBanner && (
      <div
        role="status"
        data-testid="rerun-handoff-banner"
        className={cn(
          'mb-5 flex items-start justify-between gap-3 rounded-[3px] border border-l-2 bg-card px-4 py-3 text-xs',
          rerunBanner.warnings.length > 0 ? 'border-l-warning' : 'border-l-primary',
        )}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          {rerunBanner.warnings.length > 0 ? (
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          ) : (
            <RotateCcw className="mt-0.5 size-4 shrink-0 text-primary" />
          )}
          <div className="min-w-0">
            <div className="font-medium text-foreground">
              {rerunBanner.matchedCount > 0
                ? `已从覆盖率带入 ${rerunBanner.matchedCount} 个补跑组合`
                : '覆盖率带入的补跑组合均不可用'}
            </div>
            {rerunBanner.matchedCount > 0 && (
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                仅勾选了指定的稀疏组合，未展开完整笛卡尔积；可直接在矩阵中增删配置或调整勾选。
              </p>
            )}
            {rerunBanner.warnings.length > 0 && (
              <p className="mt-1 text-[11px] text-warning">
                已跳过 {rerunBanner.skippedCount} 项不可用组合：{rerunBanner.warnings.slice(0, 3).join('；')}
                {rerunBanner.warnings.length > 3 ? ` 等 ${rerunBanner.warnings.length} 项` : ''}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭补跑提示"
          onClick={() => setRerunBanner(null)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-[2px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <X className="size-3.5" />
        </button>
      </div>
    )}

    <AnimatedPanel panelKey={composer.stage}>
      {composer.stage === 'catalog' && <>
        <div className="grid items-start gap-5 xl:grid-cols-2">
          <Card className="overflow-hidden">
            <div className="border-b p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Agent 目录</h2>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {agentsQuery.isLoading
                      ? '正在加载目录…'
                      : agentsQuery.isError
                        ? '目录加载失败'
                        : `${filteredAgents.length} 个结果 · ${selectedAgents.size} 已选`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <CompactViewToggle ariaLabel="Agent 视图模式" value={agentViewMode} onChange={setAgentViewOverride} />
                  {agentViewMode === 'grouped' && filteredAgentGroupKeys.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      aria-label={allAgentsCollapsed ? '展开全部 Agent 分组' : '折叠全部 Agent 分组'}
                      onClick={() => setCollapsedAgentGroups(allAgentsCollapsed ? new Set() : new Set(filteredAgentGroupKeys))}
                    >
                      {allAgentsCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" className={cn('h-7 px-2 text-xs', agentsOnlySelected && 'bg-muted text-primary')} onClick={() => setAgentsOnlySelected(value => !value)}>已选 {selectedAgents.size}</Button>
                  <Button variant="ghost" size="icon" className="size-7" aria-label="刷新 Agent 目录" onClick={() => void agentsQuery.refetch()}>
                    <RefreshCw className={cn('size-3.5', agentsQuery.isFetching && 'animate-spin')} />
                  </Button>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <label className="relative flex-1"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input className="h-9 pl-9 text-xs" value={agentSearch} onChange={event => setAgentSearch(event.target.value)} placeholder="搜索模型或 Agent" aria-label="搜索 Agent" /></label>
                <FilterMenu count={agentFilterCount} onReset={() => { setVendor('all'); setHarness('all'); setSpeedTier('all'); }}>
                  <Field label="模型厂商"><Select value={vendor} onValueChange={setVendor}><SelectItem value="all">全部厂商</SelectItem>{[...new Set(agents.map(agent => agent.vendor).filter((value): value is string => Boolean(value)))].map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</Select></Field>
                  <Field label="Harness"><Select value={harness} onValueChange={setHarness}><SelectItem value="all">全部 Harness</SelectItem>{[...new Set(agents.map(agent => agent.harness))].map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}</Select></Field>
                </FilterMenu>
              </div>
              {agents.length > 0 && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    {CANONICAL_SPEED_TIERS.map(tier => (
                      <QuickFilterChip
                        key={tier}
                        label={tier}
                        mono
                        active={speedTier === tier}
                        onClick={() => setSpeedTier(current => (current === tier ? 'all' : tier))}
                      />
                    ))}
                    {agentHarnesses.length > 1 && (
                      <>
                        <span className="mx-1 h-3.5 w-px bg-border-subtle" aria-hidden="true" />
                        {agentHarnesses.map(item => (
                          <QuickFilterChip
                            key={item}
                            label={item}
                            mono
                            active={harness === item}
                            onClick={() => setHarness(current => (current === item ? 'all' : item))}
                          />
                        ))}
                      </>
                    )}
                    {vendor !== 'all' && <Badge className="px-1.5 py-0 text-[10px]">{vendor}</Badge>}
                  </div>
                  <button type="button" className="shrink-0 text-[11px] font-medium text-primary hover:underline" onClick={() => dispatch({ type: 'SELECT_AGENTS', paths: filteredAgents.filter(a => a.valid).map(a => a.path) })}>选择当前结果</button>
                </div>
              )}
            </div>
            {agentFlatVirtualized ? (
              <AgentList
                items={filteredAgents}
                totalCount={agents.length}
                isLoading={agentsQuery.isLoading}
                isError={agentsQuery.isError}
                errorMessage={agentsQuery.error instanceof Error ? agentsQuery.error.message : undefined}
                onRetry={() => void agentsQuery.refetch()}
                selected={selectedAgents}
                viewMode={agentViewMode}
                collapsedGroups={collapsedAgentGroups}
                onToggleCollapse={key => setCollapsedAgentGroups(prev => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}
                onToggle={path => dispatch({ type: 'TOGGLE_AGENT', path })}
                onToggleGroup={paths => dispatch({ type: 'TOGGLE_AGENT_GROUP', paths })}
                onResetFilters={() => { setAgentSearch(''); setVendor('all'); setHarness('all'); setSpeedTier('all'); setAgentsOnlySelected(false); }}
              />
            ) : (
              <ScrollArea className="h-[360px]">
                <AgentList
                  items={filteredAgents}
                  totalCount={agents.length}
                  isLoading={agentsQuery.isLoading}
                  isError={agentsQuery.isError}
                  errorMessage={agentsQuery.error instanceof Error ? agentsQuery.error.message : undefined}
                  onRetry={() => void agentsQuery.refetch()}
                  selected={selectedAgents}
                  viewMode={agentViewMode}
                  collapsedGroups={collapsedAgentGroups}
                  onToggleCollapse={key => setCollapsedAgentGroups(prev => {
                    const next = new Set(prev);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })}
                  onToggle={path => dispatch({ type: 'TOGGLE_AGENT', path })}
                  onToggleGroup={paths => dispatch({ type: 'TOGGLE_AGENT_GROUP', paths })}
                  onResetFilters={() => { setAgentSearch(''); setVendor('all'); setHarness('all'); setSpeedTier('all'); setAgentsOnlySelected(false); }}
                />
              </ScrollArea>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="border-b p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Contest 目录</h2>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {contestsQuery.isLoading
                      ? '正在加载目录…'
                      : contestsQuery.isError
                        ? '目录加载失败'
                        : `${filteredContests.length} 个结果 · ${selectedContests.size} 已选`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <CompactViewToggle ariaLabel="Contest 视图模式" value={contestViewMode} onChange={setContestViewOverride} />
                  {contestViewMode === 'grouped' && filteredContestGroupKeys.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      aria-label={allContestsCollapsed ? '展开全部 Contest 分组' : '折叠全部 Contest 分组'}
                      onClick={() => setCollapsedContestGroups(allContestsCollapsed ? new Set() : new Set(filteredContestGroupKeys))}
                    >
                      {allContestsCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" className={cn('h-7 px-2 text-xs', contestsOnlySelected && 'bg-muted text-primary')} onClick={() => setContestsOnlySelected(value => !value)}>已选 {selectedContests.size}</Button>
                  <Button variant="ghost" size="icon" className="size-7" aria-label="刷新 Contest 目录" onClick={() => void contestsQuery.refetch()}>
                    <RefreshCw className={cn('size-3.5', contestsQuery.isFetching && 'animate-spin')} />
                  </Button>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <label className="relative flex-1"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input className="h-9 pl-9 text-xs" value={contestSearch} onChange={event => setContestSearch(event.target.value)} placeholder="搜索赛事或 Contest" aria-label="搜索 Contest" /></label>
                <FilterMenu count={Number(judge !== 'all')} onReset={() => setJudge('all')}>
                  <Field label="判题方式"><Select value={judge} onValueChange={setJudge}><SelectItem value="all">全部判题方式</SelectItem>{[...new Set(contests.map(contest => contest.judge_kind))].map(value => <SelectItem key={value} value={value}>{judgeKindLabels[value] ?? value}</SelectItem>)}</Select></Field>
                </FilterMenu>
              </div>
              {contests.length > 0 && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <QuickFilterChip label="全部" active={judge === 'all'} count={contests.length} onClick={() => setJudge('all')} />
                    {activeContestPlatforms.map(platform => (
                      <QuickFilterChip
                        key={platform}
                        label={formatPlatformLabel(platform)}
                        active={judge === platform}
                        count={contestPlatformCounts.get(platform)}
                        onClick={() => setJudge(current => (current === platform ? 'all' : platform))}
                      />
                    ))}
                  </div>
                  <button type="button" className="shrink-0 text-[11px] font-medium text-primary hover:underline" onClick={() => dispatch({ type: 'SELECT_CONTESTS', paths: filteredContests.filter(c => c.valid).map(c => c.path) })}>选择当前结果</button>
                </div>
              )}
            </div>
            {contestFlatVirtualized ? (
              <ContestList
                items={filteredContests}
                totalCount={contests.length}
                isLoading={contestsQuery.isLoading}
                isError={contestsQuery.isError}
                errorMessage={contestsQuery.error instanceof Error ? contestsQuery.error.message : undefined}
                onRetry={() => void contestsQuery.refetch()}
                selected={selectedContests}
                viewMode={contestViewMode}
                collapsedGroups={collapsedContestGroups}
                onToggleCollapse={key => setCollapsedContestGroups(prev => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}
                onToggle={path => dispatch({ type: 'TOGGLE_CONTEST', path })}
                onToggleGroup={paths => dispatch({ type: 'TOGGLE_CONTEST_GROUP', paths })}
                onResetFilters={() => { setContestSearch(''); setJudge('all'); setContestsOnlySelected(false); }}
              />
            ) : (
              <ScrollArea className="h-[360px]">
                <ContestList
                  items={filteredContests}
                  totalCount={contests.length}
                  isLoading={contestsQuery.isLoading}
                  isError={contestsQuery.isError}
                  errorMessage={contestsQuery.error instanceof Error ? contestsQuery.error.message : undefined}
                  onRetry={() => void contestsQuery.refetch()}
                  selected={selectedContests}
                  viewMode={contestViewMode}
                  collapsedGroups={collapsedContestGroups}
                  onToggleCollapse={key => setCollapsedContestGroups(prev => {
                    const next = new Set(prev);
                    if (next.has(key)) next.delete(key);
                    else next.add(key);
                    return next;
                  })}
                  onToggle={path => dispatch({ type: 'TOGGLE_CONTEST', path })}
                  onToggleGroup={paths => dispatch({ type: 'TOGGLE_CONTEST_GROUP', paths })}
                  onResetFilters={() => { setContestSearch(''); setJudge('all'); setContestsOnlySelected(false); }}
                />
              </ScrollArea>
            )}
          </Card>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>无效配置会在列表中内联说明原因，可直接跳转修复。</span>
          <Link to="/configs" className="inline-flex items-center gap-1 text-primary hover:underline"><Plus className="size-3.5" />管理配置库</Link>
        </div>
      </>}

      {composer.stage === 'matrix' && (
        <Card className="space-y-3 p-4 text-sm">
          <label className="flex items-center gap-3">执行后端
            <select aria-label="执行后端" className="rounded border bg-background p-2" value={backend} onChange={event => {
              setBackend(event.target.value);
              dispatch({ type: 'EXECUTION_CHANGED' });
            }}>
              <option value="docker">Docker · container_1to1</option>
              <option value="vm_1to1">VexelOS · vm_1to1</option>
              <option value="shared_vm_multi_domain">VexelOS · shared_vm_multi_domain</option>
            </select>
          </label>
          {backend !== 'docker' && <>
            <label className="block">VexelOS 配置（JSON，使用 managed 或 socket_path，后端与拓扑以上方选择为准）
              <textarea rows={10} className="mt-2 w-full rounded border bg-background p-2 font-mono text-xs"
                value={vmJson} onChange={event => {
                  setVmJson(event.target.value);
                  dispatch({ type: 'EXECUTION_CHANGED' });
                }} />
            </label>
            {!execution && <p role="alert" className="text-xs text-danger">请检查 JSON、SHA-256 摘要、版本、绝对路径与超时配置。</p>}
          </>}
        </Card>
      )}

      {composer.stage === 'matrix' && (
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="text-[11px] font-medium text-primary">执行矩阵</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold">{selectedAgents.size} 个 Agent × {selectedContests.size} 场 Contest</h2>
                {matrixRecalculating && (
                  <span
                    role="status"
                    data-testid="matrix-recalculating-pill"
                    className="inline-flex h-5 items-center gap-1.5 rounded-[2px] border border-border-subtle bg-surface-subtle px-2 text-[11px] text-muted-foreground"
                  >
                    <RefreshCw className="size-3 animate-spin" aria-hidden="true" />
                    <span>矩阵重算中…</span>
                  </span>
                )}
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">点按或按住拖动涂抹，点击行/列标题整批切换，支持方向键与空格导航。</p>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="全局重复次数" hint="Pass@k" className="w-40">
                <Select value={String(composer.repeats)} onValueChange={value => dispatch({ type: 'SET_REPEATS', repeats: Number(value) })}>
                  {[1, 2, 3, 5, 10].map(value => <SelectItem key={value} value={String(value)}>{value} 次</SelectItem>)}
                </Select>
              </Field>
              <SegmentedTabs
                id="batch-matrix-view"
                panelIdPrefix="batch-matrix-panel"
                size="sm"
                value={composer.view}
                onValueChange={view => dispatch({ type: 'SET_VIEW', view })}
                items={[
                  { value: 'matrix', label: '矩阵', icon: Grid3X3 },
                  { value: 'list', label: '任务列表', icon: List },
                ]}
              />
            </div>
          </div>

          {exceedsChunkedPlanLimit && (
            <div
              role="alert"
              data-testid="batch-cell-cap-warning"
              className="flex items-start gap-2.5 border-b border-warning/30 bg-warning/10 px-4 py-3 text-xs text-warning"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 leading-5">
                <span className="font-medium">
                  当前已选 {selectedCells.size.toLocaleString()} 个组合，超出单次分片计划 {MAX_CHUNKED_PLAN_CELLS.toLocaleString()} 格上限。
                </span>
                <span className="ml-1 text-foreground/80">
                  请先清空、改选未覆盖组合或减少 Agent / Contest 选择后再核对执行计划。
                </span>
              </div>
            </div>
          )}

          <AnimatedPanel panelKey={composer.view} role="tabpanel" id={`batch-matrix-panel-${composer.view}`} ariaLabelledBy={`batch-matrix-view-tab-${composer.view}`}>
            {!selectedCells.size && !hasCompatibleCells && !exceedsServerMatrixLimit && matrix.isLoading && selectedAgentEntries.length > 0 && selectedContestEntries.length > 0 ? (
              <div className="p-12 text-center text-xs text-muted-foreground">正在校验矩阵兼容性…</div>
            ) : composer.view === 'matrix' ? (
              <ExecutionMatrix
                agents={selectedAgentEntries}
                contests={selectedContestEntries}
                selectedCells={selectedCells}
                compatibility={compatibility}
                coverageCells={coverage.data?.cells}
                coverageStatus={coverageStatus}
                repeats={composer.repeats}
                isLoading={!exceedsServerMatrixLimit && matrix.isLoading && !matrix.data}
                isRecalculating={matrixRecalculating}
                onToggleCell={(agent, contest) => dispatch({ type: 'TOGGLE_CELL', agent, contest })}
                onSetCellValue={(agent, contest, selected) => dispatch({ type: 'SET_CELL_VALUE', agent, contest, selected })}
                onToggleRow={toggleRow}
                onToggleColumn={toggleColumn}
                onSelectAllCompatible={keys => dispatch({ type: 'SET_CELLS', keys })}
                onSelectUncovered={uncoveredKeys => dispatch({ type: 'SELECT_UNCOVERED', uncoveredKeys })}
                onInvertCompatible={keys => dispatch({ type: 'INVERT_COMPATIBLE', compatibleKeys: keys })}
                onClearAll={() => dispatch({ type: 'SET_CELLS', keys: [] })}
                onRemoveAgent={path => dispatch({ type: 'REMOVE_AGENT', path })}
                onRemoveContest={path => dispatch({ type: 'REMOVE_CONTEST', path })}
                toolbarActions={
                  <>
                    <MatrixAgentPicker
                      agents={agents}
                      selectedAgents={selectedAgents}
                      selectedContests={selectedContestEntries}
                      onToggle={path => dispatch({ type: 'TOGGLE_AGENT', path })}
                      onToggleGroup={paths => dispatch({ type: 'TOGGLE_AGENT_GROUP', paths })}
                    />
                    <MatrixContestPicker
                      contests={contests}
                      selectedContests={selectedContests}
                      selectedAgents={selectedAgentEntries}
                      onToggle={path => dispatch({ type: 'TOGGLE_CONTEST', path })}
                      onToggleGroup={paths => dispatch({ type: 'TOGGLE_CONTEST_GROUP', paths })}
                    />
                  </>
                }
              />
            ) : (
              <div>
                <div className="flex flex-wrap items-center gap-1.5 border-b bg-muted/20 px-4 py-2">
                  <MatrixAgentPicker
                    agents={agents}
                    selectedAgents={selectedAgents}
                    selectedContests={selectedContestEntries}
                    onToggle={path => dispatch({ type: 'TOGGLE_AGENT', path })}
                    onToggleGroup={paths => dispatch({ type: 'TOGGLE_AGENT_GROUP', paths })}
                  />
                  <MatrixContestPicker
                    contests={contests}
                    selectedContests={selectedContests}
                    selectedAgents={selectedAgentEntries}
                    onToggle={path => dispatch({ type: 'TOGGLE_CONTEST', path })}
                    onToggleGroup={paths => dispatch({ type: 'TOGGLE_CONTEST_GROUP', paths })}
                  />
                </div>
                {composer.selectedCells.length === 0 ? (
                  <div className="p-12 text-center text-xs text-muted-foreground">尚未选择任何任务组合，可切回矩阵视图勾选。</div>
                ) : (
                  <VirtualList
                    items={composer.selectedCells}
                    estimateSize={60}
                    maxHeight={480}
                    threshold={60}
                    getKey={key => key}
                    listClassName="divide-y"
                    itemLabel="个组合"
                    renderItem={(key, index) => {
                      const [agentPath, contestPath] = parseCell(key);
                      const agent = agentByPath.get(agentPath);
                      const contest = contestByPath.get(contestPath);
                      return (
                        <div className="flex items-center gap-3 px-4 py-3">
                          <span className="w-7 font-mono text-[10px] text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm">{agent?.name ?? agent?.id ?? agentPath} <span className="mx-1 text-muted-foreground">×</span> {contest?.title ?? contestPath}</div>
                            <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                              {agent?.model} · {agent?.harness} · {judgeKindLabels[contest?.judge_kind ?? ''] ?? contest?.judge_kind} · v{contest?.data_version}
                            </div>
                          </div>
                          <Button variant="ghost" size="icon" aria-label={`移除 ${agent?.id} × ${contest?.title}`} onClick={() => dispatch({ type: 'TOGGLE_CELL', agent: agentPath, contest: contestPath })}><X className="size-4" /></Button>
                        </div>
                      );
                    }}
                  />
                )}
              </div>
            )}
          </AnimatedPanel>
          {matrix.isError && <p className="border-t p-4 text-xs text-danger">{(matrix.error as Error).message}</p>}
        </Card>
      )}

      {composer.stage === 'review' && !composer.plan && (
        <Card className="p-8">
          <div className="flex items-center justify-center gap-2.5 text-xs text-muted-foreground">
            <RefreshCw className={cn('size-4 text-primary', preview.isPending && 'animate-spin')} />
            <span>{preview.isPending ? '正在按分片策略重新生成执行计划…' : '等待生成执行计划'}</span>
            {!preview.isPending && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => preview.mutate({ gen: composer.selectionGen, chunkSize: composer.chunkSize })}
              >
                重新生成
              </Button>
            )}
          </div>
        </Card>
      )}

      {composer.stage === 'review' && composer.plan && <>
        <Card className="overflow-hidden">
          <div className="border-b px-5 py-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-primary">修订已锁定</span>
              {isChunkedPlan && (
                <Badge className="border-border-subtle bg-surface-subtle font-mono text-[10px] tabular-nums text-foreground">
                  自动分片 · {planChunkCount} 批
                </Badge>
              )}
            </div>
            <h2 className="mt-0.5 text-sm font-semibold">
              执行计划 · {planTotalJobs} 个任务{isChunkedPlan ? `（${planChunkCount} 个分片批次）` : ''}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {composer.concurrency > 1 ? `${composer.concurrency} 路受控并行` : '串行执行'} · 理论最长队列时间约 {(estimatedMs / composer.concurrency / 3_600_000).toFixed(1)} 小时
            </p>
            <div className="mt-4 flex flex-wrap items-end gap-3 border-t pt-4">
              <Field label="执行并发" hint="1–8" className="w-40">
                <Select value={String(composer.concurrency)} onValueChange={value => dispatch({ type: 'SET_CONCURRENCY', concurrency: Number(value) })}>
                  {[1, 2, 4, 8].map(value => <SelectItem key={value} value={String(value)}>{value === 1 ? '1 · 串行' : `${value} 路并行`}</SelectItem>)}
                </Select>
              </Field>
              <Field label="单批分片上限" hint="按格拆分" className="w-44">
                <Select
                  value={composer.chunkSize === null ? 'auto' : String(composer.chunkSize)}
                  onValueChange={value => {
                    const nextSize = value === 'auto' ? null : Number(value);
                    dispatch({ type: 'SET_CHUNK_SIZE', chunkSize: nextSize });
                  }}
                >
                  <SelectItem value="auto">自动（≤1000 格）</SelectItem>
                  <SelectItem value="50">50 格 / 分片</SelectItem>
                  <SelectItem value="100">100 格 / 分片</SelectItem>
                  <SelectItem value="250">250 格 / 分片</SelectItem>
                  <SelectItem value="500">500 格 / 分片</SelectItem>
                </Select>
              </Field>
              <div className="pb-2 text-[11px] leading-5 text-muted-foreground">同一 OJ 账号仍互斥；超出分片上限时将按序自动切分批次。</div>
              <Button type="button" variant="secondary" size="sm" loading={preflightCheck.isPending} onClick={() => preflightCheck.mutate(composer.selectionGen)}>
                <ShieldCheck className="size-3.5" />{composer.preflight ? '重新运行 Preflight' : '运行 Preflight'}
              </Button>
            </div>
          </div>

          {isChunkedPlan && composer.plan.chunks && composer.plan.chunks.length > 1 && (
            <div
              data-testid="chunked-plan-summary"
              className="border-b border-border-subtle bg-surface-subtle/75 px-5 py-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold text-foreground">
                    将自动拆分为 {planChunkCount} 个分片批次依次执行
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                    共 {composer.plan.total_cells ?? selectedCells.size} 格 · {planTotalJobs} 个任务
                    {composer.plan.chunk_group_id ? ` · 分片组 ${composer.plan.chunk_group_id}` : ''}
                  </div>
                </div>
                <span className="font-mono text-[10px] text-muted-foreground">同格重复组保持在同一分片内</span>
              </div>
              <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {composer.plan.chunks.map(chunk => (
                  <div
                    key={chunk.chunk_index}
                    data-testid={`plan-chunk-item-${chunk.chunk_index}`}
                    className="flex items-center justify-between rounded-[2px] border border-border-subtle bg-surface px-3 py-2 text-xs"
                  >
                    <span className="font-mono font-medium tabular-nums text-foreground">
                      分片 {chunk.chunk_index}/{chunk.chunk_total}
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {chunk.cell_count} 格 · {chunk.job_count} 任务
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {isChunkedPlan && (
            <div className="border-b border-border-subtle bg-surface-subtle/40 px-5 py-2 font-mono text-[11px] tabular-nums text-muted-foreground">
              以下预览分片 1/{planChunkCount} 的 {composer.plan.jobs.length} 个任务（完整批次共 {planTotalJobs} 个任务）
            </div>
          )}

          <div className="bg-surface">
            <div className="hidden grid-cols-[64px_minmax(180px,1.2fr)_minmax(180px,1.1fr)_160px] gap-4 border-b border-border-subtle bg-muted/45 px-5 py-2.5 text-xs font-medium text-muted-foreground sm:grid">
              <span>序号</span>
              <span>Agent / 稳定修订</span>
              <span>Contest</span>
              <span className="text-right">协议 / 版本</span>
            </div>
            <VirtualList
              items={composer.plan.jobs}
              estimateSize={68}
              maxHeight={420}
              threshold={60}
              getKey={(job, index) => `${job.agent_revision}-${job.contest_id}-${index}`}
              listClassName="divide-y divide-border-subtle"
              itemLabel="个任务"
              renderItem={(job, index) => {
                const contestTitle = job.contest_title?.trim() || job.contest_id;
                const showId = Boolean(job.contest_title?.trim() && job.contest_title.trim() !== job.contest_id);
                return (
                  <div className="grid gap-2 px-5 py-3.5 text-sm sm:grid-cols-[64px_minmax(180px,1.2fr)_minmax(180px,1.1fr)_160px] sm:items-center sm:gap-4">
                    <div className="font-mono text-xs text-primary">{String(index + 1).padStart(2, '0')}</div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-medium">{job.agent_name ?? job.agent_id}</span>
                        {job.speed_tier && job.speed_tier !== 'standard' && <Badge className="px-1.5 py-0.5 text-[9px]">{job.speed_tier}</Badge>}
                        {job.repeat_total && job.repeat_total > 1 && <Badge className="px-1.5 py-0.5 text-[9px]">{job.repeat_index}/{job.repeat_total}</Badge>}
                      </div>
                      <details className="mt-1 text-xs text-muted-foreground">
                        <summary className="cursor-pointer">锁定环境 · {job.execution?.backend ?? 'docker'} · {job.execution?.backend === 'vexelos-vm' ? job.execution.topology : 'container_1to1'}</summary>
                        <pre className="whitespace-pre-wrap break-all">{JSON.stringify({
                          ...job.execution,
                          image_or_rootfs_sha: job.image,
                          protocol_fingerprint: job.protocol_sha256,
                          abi_profile: job.execution?.backend === 'vexelos-vm' ? '启动时确认' : 'linux-x86_64-oci-v1',
                        }, null, 2)}</pre>
                      </details>
                      <div className="mt-1 font-mono text-[10px] text-muted-foreground">rev {job.agent_revision.slice(0, 12)}</div>
                    </div>
                    <div className="min-w-0">
                      <div className="truncate">{contestTitle}</div>
                      {showId && <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">{job.contest_id}</div>}
                    </div>
                    <div className="sm:text-right">
                      <div className="flex items-center gap-1.5 sm:justify-end">
                        {job.protocol_preset && <Badge className="px-1.5 py-0.5 text-[9px]">{job.protocol_preset}</Badge>}
                        <span className="font-mono text-xs text-muted-foreground">v{job.data_version}</span>
                      </div>
                      {job.protocol_sha256 && <div className="mt-1 font-mono text-[10px] text-muted-foreground">proto {job.protocol_sha256.slice(0, 10)}</div>}
                    </div>
                  </div>
                );
              }}
            />
          </div>
        </Card>

        {preflightCheck.isPending && !composer.preflight && (
          <Card className="mt-4 p-4">
            <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
              <RefreshCw className="size-3.5 animate-spin text-primary" />
              <span>正在自动执行环境预检（Agents / Contests / 容器镜像）…</span>
            </div>
          </Card>
        )}

        {composer.preflight && (
          <Card className="mt-4 overflow-hidden">
            <div className="flex items-center gap-3 border-b px-5 py-3.5">
              {composer.preflight.ok ? <ShieldCheck className="size-4 text-primary" /> : <AlertTriangle className="size-4 text-warning" />}
              <div>
                <h2 className="text-sm font-semibold">{composer.preflight.ok ? 'Preflight 全部通过' : 'Preflight 发现需要处理的问题'}</h2>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {composer.preflight.agents.length} Agents · {composer.preflight.contests.length} Contests · {composer.preflight.images.length} 容器镜像
                </p>
              </div>
            </div>

            <div className="divide-y">
              {composer.preflight.agents.length > 0 && (
                <div className="p-4 sm:px-5">
                  <div className="mb-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Agents</div>
                  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                    {composer.preflight.agents.map(item => {
                      const ok = item.ok && item.credential_ok;
                      return (
                        <div key={`agent-${item.path}`} className="rounded-[2px] border bg-background/50 p-3">
                          <div className="flex items-center gap-2">
                            <span className={ok ? 'size-1.5 rounded-full bg-primary' : 'size-1.5 rounded-full bg-warning'} />
                            <span className="truncate text-xs font-medium" title={item.id ?? item.path}>{item.id ?? item.path}</span>
                          </div>
                          <div className="mt-1 text-[10px] text-muted-foreground">
                            {item.harness ? `${item.harness} · ` : ''}{item.credential_ok ? '凭据就绪' : '凭据不可用'}
                          </div>
                          {item.issues.length > 0 && (
                            <ul className="mt-2 space-y-1 text-[10px] leading-4 text-warning">
                              {item.issues.map(issue => <li key={issue}>{formatCatalogIssue(issue)}</li>)}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {composer.preflight.contests.length > 0 && (
                <div className="p-4 sm:px-5">
                  <div className="mb-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Contests</div>
                  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                    {composer.preflight.contests.map(item => {
                      const isLocal = item.judge_kind === 'local';
                      const ok = item.ok && item.oj_ready;
                      const detail = isLocal
                        ? (ok ? '本地答案就绪' : '本地答案未就绪')
                        : `${judgeKindLabels[item.judge_kind ?? ''] ?? item.judge_kind ?? '远端 OJ'} · ${item.oj_ready ? 'OJ 就绪' : 'OJ 未就绪'}`;
                      const issues = [...new Set([...item.issues, ...(item.pdf?.issues ?? [])])];
                      return (
                        <div key={`contest-${item.path}`} className="rounded-[2px] border bg-background/50 p-3">
                          <div className="flex items-center gap-2">
                            <span className={ok ? 'size-1.5 rounded-full bg-primary' : 'size-1.5 rounded-full bg-warning'} />
                            <span className="truncate text-xs font-medium" title={item.id ?? item.path}>{item.id ?? item.path}</span>
                          </div>
                          <div className="mt-1 text-[10px] text-muted-foreground">{detail}</div>
                          {issues.length > 0 && (
                            <ul className="mt-2 space-y-1 text-[10px] leading-4 text-warning">
                              {issues.map(issue => <li key={issue}>{formatCatalogIssue(issue)}</li>)}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {composer.preflight.images.length > 0 && (
                <div className="p-4 sm:px-5">
                  <div className="mb-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground">容器镜像</div>
                  <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
                    {composer.preflight.images.map(item => (
                      <div key={`image-${item.image}`} className="rounded-[2px] border bg-background/50 p-3">
                        <div className="flex items-center gap-2">
                          <span className={item.ok ? 'size-1.5 rounded-full bg-primary' : 'size-1.5 rounded-full bg-warning'} />
                          <span className="truncate font-mono text-xs font-medium" title={item.image}>{item.image}</span>
                        </div>
                        <div className="mt-1 text-[10px] text-muted-foreground">{item.harness} · {item.ok ? '镜像就绪' : '镜像不可用'}</div>
                        {item.error && <p className="mt-2 text-[10px] leading-4 text-warning">{item.error}</p>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {composer.preflight.compatibility.some(item => !item.compatible) && (
                <div className="p-4 sm:px-5">
                  <div className="mb-2.5 font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-warning">不兼容组合</div>
                  <div className="space-y-2">
                    {composer.preflight.compatibility.filter(item => !item.compatible).map(item => (
                      <div key={`cell-${item.agent}-${item.contest}`} className="rounded-[2px] border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning">
                        <span className="font-mono">{item.agent} × {item.contest}</span>
                        {item.reason ? ` — ${item.reason}` : ''}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </Card>
        )}
      </>}
    </AnimatedPanel>

    <div className="sticky bottom-0 z-20 -mx-1 mt-6 bg-background/95 px-1 pb-2 pt-3 backdrop-blur-[2px]">
      <Card className="border-t-2 border-t-primary p-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-5 text-xs">
            <div>
              <div className="text-[11px] text-muted-foreground">{composer.stage === 'catalog' ? '已选配置' : composer.stage === 'matrix' ? '已选组合' : '准备启动'}</div>
              <div className="mt-1 flex items-center gap-2 font-medium">
                <span className={cn(composer.stage === 'matrix' && matrixRecalculating && 'opacity-55')}>
                  {composer.stage === 'catalog'
                    ? `${selectedAgents.size} Agents · ${selectedContests.size} Contests`
                    : composer.repeats > 1
                      ? `${selectedCells.size} Cells · ${totalJobs} 个任务`
                      : `${selectedCells.size} 个任务`}
                </span>
                {composer.stage === 'matrix' && matrixRecalculating && (
                  <span className="text-[11px] font-normal text-muted-foreground">重算中…</span>
                )}
              </div>
            </div>
            {composer.stage === 'review' && (
              <span className="text-muted-foreground">
                {composer.concurrency > 1 ? `${composer.concurrency} 路并行` : '串行队列'}
                {isChunkedPlan ? ` · ${planChunkCount} 个分片` : ''}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {composer.stage !== 'catalog' && <Button variant="ghost" onClick={() => dispatch({ type: 'SET_STAGE', stage: composer.stage === 'review' ? 'matrix' : 'catalog' })}><ArrowLeft className="size-4" />{composer.stage === 'review' ? '返回矩阵' : '修改配置'}</Button>}
            {composer.stage === 'catalog' && <Button disabled={!selectedAgents.size || !selectedContests.size} onClick={() => dispatch({ type: 'SET_STAGE', stage: 'matrix' })}>调整矩阵<ArrowRight className="size-4" /></Button>}
            {composer.stage === 'matrix' && <Button disabled={!ready || !execution} loading={preview.isPending} onClick={goReview}>核对执行计划<ArrowRight className="size-4" /></Button>}
            {composer.stage === 'review' && (
              <Button disabled={!planValid || batches.data?.busy} loading={start.isPending} onClick={() => start.mutate()}>
                {isChunkedPlan ? `确认并启动 ${planChunkCount} 个分片批次` : '确认并启动批次'}
                <ArrowRight className="size-4" />
              </Button>
            )}
          </div>
        </div>
      </Card>
      {composer.stage === 'catalog' && exceedsChunkedPlanLimit && (
        <p data-testid="batch-cell-cap-notice" className="mt-2 text-right text-[11px] text-warning">
          当前组合数（{selectedCells.size.toLocaleString()} 格）超出单次分片计划 {MAX_CHUNKED_PLAN_CELLS.toLocaleString()} 格上限；进入矩阵后可按未覆盖或筛选缩减至上限以内。
        </p>
      )}
      {batches.data?.busy && <p className="mt-2 text-right text-[11px] text-warning">已有批次正在执行，请等待完成。</p>}
    </div>
  </div>;
}
