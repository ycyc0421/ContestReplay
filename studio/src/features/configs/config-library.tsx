import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileCheck2,
  FileCode2,
  FolderX,
  Layers,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { toast } from 'sonner';
import type { AgentVariantsResponse, CatalogAgent, CatalogContest } from '@studio-api';
import { studioApi } from '@/lib/api';
import { cn, formatCatalogIssue, judgeKindLabels } from '@/lib/utils';
import { invalidateConfigGraph, queryKeys } from '@/state/query-keys';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input, Field } from '@/components/ui/fields';
import { ConfirmDialog, Dialog, DialogContent, DialogHeader, Note } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Tooltip } from '@/components/ui/tooltip';
import { EmptyState } from '@/components/empty-state';
import { AnimatedPanel, PANEL_TRANSITION } from '@/design-system/motion';
import { SegmentedTabs } from '@/design-system/segmented-tabs';
import { DEFAULT_VIRTUAL_THRESHOLD, VirtualList } from '@/design-system/virtual-list';
import {
  CANONICAL_SCORING_MODES,
  CANONICAL_SPEED_TIERS,
  collectContestPlatforms,
  filterCatalogAgents,
  filterCatalogContests,
  formatPlatformLabel,
  formatScoringMode,
  groupAgentsByModelFamily,
  groupContestsByPlatform,
  isAgentAttention,
  isAgentReady,
  shouldDefaultGrouped,
  type AgentReadinessFilter,
  type AgentSpeedFilter,
  type CatalogViewMode,
  type ContestReadinessFilter,
  type ContestScoringFilter,
} from './catalog-grouping';
import { OrphanMaterialsDialog } from './orphan-materials-dialog';

interface ConfigLibraryProps {
  activeTab: 'agents' | 'contests';
  onTabChange: (tab: 'agents' | 'contests') => void;
  search: string;
  onSearchChange: (value: string) => void;
  viewMode?: CatalogViewMode;
  onViewModeChange?: (mode: CatalogViewMode) => void;
  agentSpeedFilter?: AgentSpeedFilter;
  onAgentSpeedFilterChange?: (value: AgentSpeedFilter) => void;
  agentHarnessFilter?: string;
  onAgentHarnessFilterChange?: (value: string) => void;
  agentStatusFilter?: AgentReadinessFilter;
  onAgentStatusFilterChange?: (value: AgentReadinessFilter) => void;
  contestPlatformFilter?: string;
  onContestPlatformFilterChange?: (value: string) => void;
  contestScoringFilter?: ContestScoringFilter;
  onContestScoringFilterChange?: (value: ContestScoringFilter) => void;
  contestStatusFilter?: ContestReadinessFilter;
  onContestStatusFilterChange?: (value: ContestReadinessFilter) => void;
  onResetAgentFilters?: () => void;
  onResetContestFilters?: () => void;
  loadingPath?: string;
  onEditAgent: (path: string) => void;
  onMigratePreviewAgent?: (path: string) => void;
  onEditContest: (path: string) => void;
  onDeletedAgent?: (path: string) => void;
  onDeletedContest?: (path: string) => void;
  onCreateAgent?: () => void;
  onCreateContest?: () => void;
}

function FilterChip({
  label,
  active,
  count,
  onClick,
  ariaLabel,
  mono,
}: {
  label: string;
  active: boolean;
  count?: number;
  onClick: () => void;
  ariaLabel?: string;
  mono?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-[2px] border px-2.5 text-xs transition-colors duration-150 active:scale-[0.98]',
        mono && 'font-mono text-[11px]',
        active
          ? 'border-primary bg-primary font-medium text-primary-foreground'
          : 'border-border-subtle bg-surface-subtle/65 text-muted-foreground hover:border-border hover:text-foreground',
      )}
    >
      <span>{label}</span>
      {count !== undefined && (
        <span className={cn('font-mono text-[10px] tabular-nums', active ? 'opacity-80' : 'opacity-65')}>
          {count}
        </span>
      )}
    </button>
  );
}

function ViewModeToggle({
  value,
  onChange,
}: {
  value: CatalogViewMode;
  onChange: (next: CatalogViewMode) => void;
}) {
  return (
    <div
      role="group"
      aria-label="视图模式"
      className="inline-flex h-9 shrink-0 items-center rounded-[3px] border border-border bg-muted/65 p-0.5"
    >
      <button
        type="button"
        aria-pressed={value === 'grouped'}
        onClick={() => onChange('grouped')}
        className={cn(
          'inline-flex h-full items-center gap-1.5 rounded-[2px] px-2.5 text-xs font-medium transition-colors duration-150',
          value === 'grouped'
            ? 'border border-border/80 bg-surface text-foreground shadow-xs'
            : 'border border-transparent text-muted-foreground hover:text-foreground',
        )}
      >
        <Layers className="size-3.5" />
        <span>分组</span>
      </button>
      <button
        type="button"
        aria-pressed={value === 'flat'}
        onClick={() => onChange('flat')}
        className={cn(
          'inline-flex h-full items-center gap-1.5 rounded-[2px] px-2.5 text-xs font-medium transition-colors duration-150',
          value === 'flat'
            ? 'border border-border/80 bg-surface text-foreground shadow-xs'
            : 'border border-transparent text-muted-foreground hover:text-foreground',
        )}
      >
        <List className="size-3.5" />
        <span>平铺</span>
      </button>
    </div>
  );
}

function CloneAgentDialog({ agent, onClose }: { agent: CatalogAgent; onClose: () => void }) {
  const [id, setId] = useState(`${agent.id}-copy`);
  const [name, setName] = useState(agent.name ? `${agent.name} / Copy` : '');
  const client = useQueryClient();
  const clone = useMutation({
    mutationFn: () => studioApi.cloneAgent({
      source_path: agent.path,
      id: id.trim(),
      ...(name.trim() ? { name: name.trim() } : {}),
    }),
    onSuccess: async result => {
      await invalidateConfigGraph(client);
      toast.success('Agent 配置已克隆', { description: result.path });
      onClose();
    },
    onError: (error: Error) => toast.error('克隆失败', { description: error.message }),
  });
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader
          title={`克隆 ${agent.name ?? agent.id}`}
          description="复制为一份独立 Agent 配置；原配置与历史记录不受影响。"
        />
        <form className="space-y-5" onSubmit={event => { event.preventDefault(); clone.mutate(); }}>
          <Field label="新 Agent ID"><Input className="font-mono text-xs" value={id} onChange={event => setId(event.target.value)} /></Field>
          <Field label="展示名称" hint="可选"><Input value={name} onChange={event => setName(event.target.value)} /></Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" loading={clone.isPending} disabled={!id.trim()}><Copy className="size-4" />确认克隆</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const effortOptions = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const speedOptions = ['standard', 'fast', 'ultrafast'];
function toggleValue(values: string[], value: string) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}
function Choice({ label, checked, disabled, onToggle }: { label: string; checked: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={checked
        ? 'rounded-[2px] border border-primary bg-primary px-3 py-2 font-mono text-xs text-primary-foreground transition-colors disabled:opacity-50'
        : 'rounded-[2px] border bg-card px-3 py-2 font-mono text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50'}
    >
      {label}
    </button>
  );
}

type VariantSelection = { efforts: string[]; speeds: string[] };
function VariantDialog({ agent, existingPaths, onClose }: { agent: CatalogAgent; existingPaths: Set<string>; onClose: () => void }) {
  const item = useQuery({ queryKey: queryKeys.agentItem(agent.path), queryFn: () => studioApi.agentItem(agent.path) });
  const supportsEffort = agent.harness === 'codex';
  const [efforts, setEfforts] = useState(supportsEffort ? ['high'] : ['default']);
  const [speeds, setSpeeds] = useState(supportsEffort ? ['standard'] : ['fast']);
  const [previewState, setPreviewState] = useState<{ selectionKey: string; selection: VariantSelection; response: AgentVariantsResponse }>();
  const client = useQueryClient();
  const selectionKey = JSON.stringify({ efforts, speeds });
  const latestSelectionKey = useRef(selectionKey);
  latestSelectionKey.current = selectionKey;
  const rawDocument = item.data?.document && typeof item.data.document === 'object' && !Array.isArray(item.data.document)
    ? item.data.document as Record<string, unknown>
    : undefined;
  const isLegacy = Boolean(rawDocument && rawDocument.kind !== 'contestreplay.dev/agent');
  const generate = useMutation({
    mutationFn: (vars: { dryRun: boolean; selection: VariantSelection; selectionKey: string }) => {
      if (!rawDocument) return Promise.reject(new Error('Agent 文档尚未就绪'));
      return studioApi.agentVariants({
        base_document: rawDocument,
        reasoning_efforts: vars.selection.efforts,
        speed_tiers: vars.selection.speeds,
        dry_run: vars.dryRun,
      });
    },
    onSuccess: async (result, vars) => {
      if (vars.dryRun) {
        if (latestSelectionKey.current === vars.selectionKey) {
          setPreviewState({ selectionKey: vars.selectionKey, selection: vars.selection, response: result });
        }
        return;
      }
      await invalidateConfigGraph(client);
      toast.success(`已创建 ${result.variants.length} 个 Agent 变体`);
      onClose();
    },
    onError: (error: Error) => toast.error('变体生成失败', { description: error.message }),
  });
  const plannedIds = efforts.flatMap(effort => speeds.map(speed => {
    const slugParts = [agent.id];
    if (effort !== 'default') slugParts.push(effort);
    if (speed !== 'standard' || speeds.length > 1) slugParts.push(speed);
    return slugParts.join('-');
  }));
  const collidingIds = [...new Set(plannedIds.filter(id => id === agent.id || existingPaths.has(`agents/${id}.toml`)))];
  const hasCollision = collidingIds.length > 0;
  const count = efforts.length * speeds.length;
  const availableEfforts = supportsEffort ? effortOptions : ['default'];
  const matchingPreview = previewState?.selectionKey === selectionKey ? previewState : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        <DialogHeader
          title={`派生变体矩阵 · ${agent.name ?? agent.id}`}
          description="按推理强度 × 速度档位批量生成多份独立配置。先预览校验全部变体，确认后一次性创建。"
        />
        {item.isLoading ? <div className="skeleton h-48 border" />
          : isLegacy ? <Note>此配置使用旧版环境变量格式，无法直接派生变体矩阵。请先基于 Provider 新建配置。</Note>
          : <div className="space-y-5">
              <div>
                <div className="mb-2 text-xs font-medium">推理强度</div>
                <div className="flex flex-wrap gap-2">
                  {availableEfforts.map(value => (
                    <Choice
                      key={value}
                      label={`effort ${value}`}
                      checked={efforts.includes(value)}
                      disabled={generate.isPending}
                      onToggle={() => { setEfforts(current => toggleValue(current, value)); setPreviewState(undefined); }}
                    />
                  ))}
                </div>
              </div>
              <div>
                <div className="mb-2 text-xs font-medium">速度档位</div>
                <div className="flex flex-wrap gap-2">
                  {speedOptions.map(value => (
                    <Choice
                      key={value}
                      label={`speed ${value}`}
                      checked={speeds.includes(value)}
                      disabled={generate.isPending}
                      onToggle={() => { setSpeeds(current => toggleValue(current, value)); setPreviewState(undefined); }}
                    />
                  ))}
                </div>
              </div>
              {matchingPreview && (
                <div className="scrollbar-thin max-h-64 overflow-auto rounded-[3px] border">
                  <div className="border-b bg-muted/40 px-3 py-2 text-[11px] font-medium text-muted-foreground">
                    {matchingPreview.response.dry_run ? '预演校验结果' : '已创建变体'}
                  </div>
                  {matchingPreview.response.variants.map(variant => (
                    <div key={variant.id} className="flex items-center gap-3 border-b px-3 py-2 last:border-b-0">
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium">{variant.id}</div>
                        <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                          {variant.revision?.slice(0, 12) ?? variant.digests.effective_sha256.slice(0, 12)}
                        </div>
                      </div>
                      {variant.warnings.length > 0 && <Badge>{variant.warnings.length} 条提示</Badge>}
                    </div>
                  ))}
                </div>
              )}
              {hasCollision && (
                <p className="border-l-2 border-warning pl-3 text-xs text-warning">
                  输出 ID 与源配置或已有文件冲突（{collidingIds.join('、')}）。请调整组合后再预览。
                </p>
              )}
              <div className="flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
                <span className="text-xs text-muted-foreground">{efforts.length} 强度 × {speeds.length} 档位 = 共 {count} 个变体</span>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    disabled={!item.data || count === 0 || hasCollision || generate.isPending}
                    loading={generate.isPending && generate.variables?.dryRun === true}
                    onClick={() => generate.mutate({ dryRun: true, selection: { efforts: [...efforts], speeds: [...speeds] }, selectionKey })}
                  >
                    Dry-run 预览
                  </Button>
                  <Button
                    disabled={!matchingPreview?.response.dry_run || hasCollision || generate.isPending}
                    loading={generate.isPending && generate.variables?.dryRun === false}
                    onClick={() => {
                      if (!matchingPreview) return;
                      generate.mutate({ dryRun: false, selection: matchingPreview.selection, selectionKey: matchingPreview.selectionKey });
                    }}
                  >
                    <Sparkles className="size-4" />创建 {matchingPreview?.response.variants.length ?? count} 个变体
                  </Button>
                </div>
              </div>
            </div>}
      </DialogContent>
    </Dialog>
  );
}

function AgentMoreMenu({
  agent,
  onMigratePreview,
  onVariants,
  onClone,
  onDelete,
}: {
  agent: CatalogAgent;
  onMigratePreview?: () => void;
  onVariants: () => void;
  onClone: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isLegacyEnv = agent.provider_mode === 'legacy_env';
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`更多操作 ${agent.id}`}>
          <MoreHorizontal className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-1.5">
        {isLegacyEnv && onMigratePreview && (
          <button
            type="button"
            onClick={() => { setOpen(false); onMigratePreview(); }}
            className="flex w-full items-start gap-2.5 rounded-[2px] px-2.5 py-2 text-left transition-colors hover:bg-muted"
          >
            <FileCode2 className="mt-0.5 size-3.5 shrink-0 text-primary" />
            <span className="min-w-0">
              <span className="block text-xs font-medium text-foreground">迁移预览</span>
              <span className="mt-0.5 block text-[11px] text-muted-foreground">只读预览新版 v1 清单并新建草稿</span>
            </span>
          </button>
        )}
        <button
          type="button"
          disabled={!agent.valid}
          onClick={() => { setOpen(false); onVariants(); }}
          className="flex w-full items-start gap-2.5 rounded-[2px] px-2.5 py-2 text-left transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Sparkles className="mt-0.5 size-3.5 shrink-0 text-primary" />
          <span className="min-w-0">
            <span className="block text-xs font-medium text-foreground">派生变体矩阵</span>
            <span className="mt-0.5 block text-[11px] text-muted-foreground">按推理强度 × 速度批量生成</span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => { setOpen(false); onClone(); }}
          className="flex w-full items-start gap-2.5 rounded-[2px] px-2.5 py-2 text-left transition-colors hover:bg-muted"
        >
          <Copy className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0">
            <span className="block text-xs font-medium text-foreground">克隆为独立配置</span>
            <span className="mt-0.5 block text-[11px] text-muted-foreground">复制当前参数并指定新 ID</span>
          </span>
        </button>
        <Separator className="my-1" />
        <button
          type="button"
          onClick={() => { setOpen(false); onDelete(); }}
          className="flex w-full items-center gap-2.5 rounded-[2px] px-2.5 py-2 text-left text-xs font-medium text-danger transition-colors hover:bg-red-500/10"
        >
          <Trash2 className="size-3.5 shrink-0" />
          <span>删除配置</span>
        </button>
      </PopoverContent>
    </Popover>
  );
}

export function ConfigLibrary({
  activeTab,
  onTabChange,
  search,
  onSearchChange,
  viewMode,
  onViewModeChange,
  agentSpeedFilter,
  onAgentSpeedFilterChange,
  agentHarnessFilter,
  onAgentHarnessFilterChange,
  agentStatusFilter,
  onAgentStatusFilterChange,
  contestPlatformFilter,
  onContestPlatformFilterChange,
  contestScoringFilter,
  onContestScoringFilterChange,
  contestStatusFilter,
  onContestStatusFilterChange,
  onResetAgentFilters,
  onResetContestFilters,
  loadingPath,
  onEditAgent,
  onMigratePreviewAgent,
  onEditContest,
  onDeletedAgent,
  onDeletedContest,
  onCreateAgent,
  onCreateContest,
}: ConfigLibraryProps) {
  const reducedMotion = useReducedMotion();
  const [cloning, setCloning] = useState<CatalogAgent>();
  const [variants, setVariants] = useState<CatalogAgent>();
  const [deleting, setDeleting] = useState<{ kind: 'agent' | 'contest'; path: string; label: string }>();
  const [orphanDialogOpen, setOrphanDialogOpen] = useState(false);

  const [localViewMode, setLocalViewMode] = useState<CatalogViewMode | undefined>(undefined);
  const [localAgentSpeed, setLocalAgentSpeed] = useState<AgentSpeedFilter>('all');
  const [localAgentHarness, setLocalAgentHarness] = useState<string>('all');
  const [localAgentStatus, setLocalAgentStatus] = useState<AgentReadinessFilter>('all');
  const [localContestPlatform, setLocalContestPlatform] = useState<string>('all');
  const [localContestScoring, setLocalContestScoring] = useState<ContestScoringFilter>('all');
  const [localContestStatus, setLocalContestStatus] = useState<ContestReadinessFilter>('all');
  const [collapsedAgentGroups, setCollapsedAgentGroups] = useState<Set<string>>(() => new Set());
  const [collapsedContestGroups, setCollapsedContestGroups] = useState<Set<string>>(() => new Set());

  const navigate = useNavigate();
  const client = useQueryClient();
  const agents = useQuery({ queryKey: queryKeys.catalogAgents, queryFn: studioApi.catalogAgents, refetchOnMount: 'always' });
  const contests = useQuery({ queryKey: queryKeys.catalogContests, queryFn: studioApi.catalogContests, refetchOnMount: 'always' });
  const remove = useMutation({
    mutationFn: (target: NonNullable<typeof deleting>) =>
      target.kind === 'agent' ? studioApi.deleteAgent(target.path) : studioApi.deleteContest(target.path),
    onSuccess: async (_, target) => {
      await invalidateConfigGraph(client);
      if (target.kind === 'agent') onDeletedAgent?.(target.path);
      else onDeletedContest?.(target.path);
      toast.success('配置已删除');
      setDeleting(undefined);
    },
    onError: (error: Error) => {
      toast.error('无法删除配置', { description: error.message });
      setDeleting(undefined);
    },
  });

  const addToBatch = (kind: 'agent' | 'contest', path: string) => {
    void navigate({
      to: '/batches/new',
      search: kind === 'agent' ? { addAgent: path } : { addContest: path },
    });
  };

  const allAgents = agents.data?.agents ?? [];
  const allContests = contests.data?.contests ?? [];

  const activeAgentSpeed = agentSpeedFilter ?? localAgentSpeed;
  const activeAgentHarness = agentHarnessFilter ?? localAgentHarness;
  const activeAgentStatus = agentStatusFilter ?? localAgentStatus;
  const activeContestPlatform = contestPlatformFilter ?? localContestPlatform;
  const activeContestScoring = contestScoringFilter ?? localContestScoring;
  const activeContestStatus = contestStatusFilter ?? localContestStatus;

  const setAgentSpeed = (next: AgentSpeedFilter) => {
    if (onAgentSpeedFilterChange) onAgentSpeedFilterChange(next);
    else setLocalAgentSpeed(next);
  };
  const setAgentHarness = (next: string) => {
    if (onAgentHarnessFilterChange) onAgentHarnessFilterChange(next);
    else setLocalAgentHarness(next);
  };
  const setAgentStatus = (next: AgentReadinessFilter) => {
    if (onAgentStatusFilterChange) onAgentStatusFilterChange(next);
    else setLocalAgentStatus(next);
  };
  const setContestPlatform = (next: string) => {
    if (onContestPlatformFilterChange) onContestPlatformFilterChange(next);
    else setLocalContestPlatform(next);
  };
  const setContestScoring = (next: ContestScoringFilter) => {
    if (onContestScoringFilterChange) onContestScoringFilterChange(next);
    else setLocalContestScoring(next);
  };
  const setContestStatus = (next: ContestReadinessFilter) => {
    if (onContestStatusFilterChange) onContestStatusFilterChange(next);
    else setLocalContestStatus(next);
  };

  const resetAgentFilters = () => {
    if (onResetAgentFilters) {
      onResetAgentFilters();
    } else {
      onSearchChange('');
      setLocalAgentSpeed('all');
      setLocalAgentHarness('all');
      setLocalAgentStatus('all');
    }
  };
  const resetContestFilters = () => {
    if (onResetContestFilters) {
      onResetContestFilters();
    } else {
      onSearchChange('');
      setLocalContestPlatform('all');
      setLocalContestScoring('all');
      setLocalContestStatus('all');
    }
  };

  const allAgentGroups = useMemo(() => groupAgentsByModelFamily(allAgents), [allAgents]);
  const allContestGroups = useMemo(() => groupContestsByPlatform(allContests), [allContests]);

  const defaultViewMode: CatalogViewMode = activeTab === 'agents'
    ? (shouldDefaultGrouped(allAgentGroups) ? 'grouped' : 'flat')
    : (shouldDefaultGrouped(allContestGroups) ? 'grouped' : 'flat');

  const resolvedViewMode: CatalogViewMode = viewMode ?? localViewMode ?? defaultViewMode;
  const handleViewModeChange = (next: CatalogViewMode) => {
    if (onViewModeChange) onViewModeChange(next);
    else setLocalViewMode(next);
  };

  const normalizedQuery = search.trim();
  const filteredAgents = useMemo(
    () =>
      filterCatalogAgents(allAgents, {
        query: normalizedQuery,
        speedTier: activeAgentSpeed,
        harness: activeAgentHarness,
        status: activeAgentStatus,
      }),
    [allAgents, normalizedQuery, activeAgentSpeed, activeAgentHarness, activeAgentStatus],
  );
  const filteredContests = useMemo(
    () =>
      filterCatalogContests(allContests, {
        query: normalizedQuery,
        platform: activeContestPlatform,
        scoringMode: activeContestScoring,
        status: activeContestStatus,
      }),
    [allContests, normalizedQuery, activeContestPlatform, activeContestScoring, activeContestStatus],
  );

  const agentGroups = useMemo(() => groupAgentsByModelFamily(filteredAgents), [filteredAgents]);
  const contestGroups = useMemo(() => groupContestsByPlatform(filteredContests), [filteredContests]);

  const agentHarnesses = useMemo(
    () => [...new Set(allAgents.map(a => a.harness))].sort((a, b) => a.localeCompare(b, 'en')),
    [allAgents],
  );
  const agentReadyCount = useMemo(() => allAgents.filter(isAgentReady).length, [allAgents]);
  const agentAttentionCount = useMemo(() => allAgents.filter(isAgentAttention).length, [allAgents]);

  const contestPlatforms = useMemo(() => collectContestPlatforms(allContests), [allContests]);
  const contestPlatformCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const contest of allContests) {
      counts.set(contest.judge_kind, (counts.get(contest.judge_kind) ?? 0) + 1);
    }
    return counts;
  }, [allContests]);
  const contestScoringOptions = useMemo(() => {
    const modes: Array<'icpc' | 'ioi' | 'cf' | 'last_ac'> = [...CANONICAL_SCORING_MODES];
    if (allContests.some(c => c.scoring_mode === 'last_ac')) modes.push('last_ac');
    return modes;
  }, [allContests]);
  const contestReadyCount = useMemo(() => allContests.filter(c => c.valid).length, [allContests]);
  const contestInvalidCount = useMemo(() => allContests.filter(c => !c.valid).length, [allContests]);

  const hasActiveAgentFilters =
    Boolean(normalizedQuery) ||
    activeAgentSpeed !== 'all' ||
    activeAgentHarness !== 'all' ||
    activeAgentStatus !== 'all';
  const hasActiveContestFilters =
    Boolean(normalizedQuery) ||
    activeContestPlatform !== 'all' ||
    activeContestScoring !== 'all' ||
    activeContestStatus !== 'all';

  const visibleGroupKeys = activeTab === 'agents' ? agentGroups.map(g => g.key) : contestGroups.map(g => g.key);
  const currentCollapsed = activeTab === 'agents' ? collapsedAgentGroups : collapsedContestGroups;
  const allVisibleCollapsed = visibleGroupKeys.length > 0 && visibleGroupKeys.every(key => currentCollapsed.has(key));

  const toggleAllGroups = () => {
    if (activeTab === 'agents') {
      setCollapsedAgentGroups(allVisibleCollapsed ? new Set() : new Set(visibleGroupKeys));
    } else {
      setCollapsedContestGroups(allVisibleCollapsed ? new Set() : new Set(visibleGroupKeys));
    }
  };

  const toggleAgentGroup = (key: string) => {
    setCollapsedAgentGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleContestGroup = (key: string) => {
    setCollapsedContestGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderAgentRow = (agent: CatalogAgent, grouped: boolean) => {
    const hasDistinctName = Boolean(agent.name && agent.name.trim() && agent.name.trim() !== agent.id);
    const isLegacyEnv = agent.provider_mode === 'legacy_env';
    const formattedIssues = agent.issues.map(formatCatalogIssue);
    return (
      <div
        key={agent.path}
        className={cn(
          'grid gap-3 py-3.5 transition-colors hover:bg-surface-subtle/60 lg:grid-cols-[minmax(200px,1.2fr)_minmax(180px,1fr)_136px_228px] lg:items-center',
          grouped ? 'px-5 lg:pl-11' : 'px-5',
        )}
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onEditAgent(agent.path)}
              className="truncate text-left text-sm font-semibold hover:text-primary hover:underline"
            >
              {hasDistinctName ? agent.name : agent.id}
            </button>
            {!agent.valid && <Badge className="border-danger/30 bg-danger/10 text-danger">配置无效</Badge>}
          </div>
          <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
            {hasDistinctName ? `${agent.id} · ${agent.model}` : agent.model}
          </div>
        </div>
        <div className="min-w-0">
          <div className="truncate text-xs text-foreground">
            {agent.harness}{agent.reasoning_effort ? ` · ${agent.reasoning_effort}` : ''} · {agent.speed_tier ?? 'standard'}
          </div>
          <div className="mt-1 truncate text-[11px] text-muted-foreground">
            {agent.vendor ?? '未标厂商'}{agent.provider ? ` · ${agent.provider}` : ''}
          </div>
        </div>
        <div className="flex flex-col items-start gap-1">
          {isLegacyEnv ? (
            <>
              <Badge>环境变量（旧版）</Badge>
              {agent.credential_ready === false && <span className="text-[11px] text-warning">环境变量未就绪</span>}
            </>
          ) : agent.provider_available ? (
            <Badge>Provider 就绪</Badge>
          ) : (
            <span className="text-xs text-warning">Provider 未就绪</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1 lg:justify-end">
          <Button
            variant="secondary"
            size="sm"
            aria-label={`将 ${agent.id} 加入批次`}
            disabled={!agent.valid}
            onClick={() => addToBatch('agent', agent.path)}
          >
            <Plus className="size-3.5" />加入批次
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-label={`编辑 ${agent.id}`}
            loading={loadingPath === agent.path}
            onClick={() => onEditAgent(agent.path)}
          >
            <Pencil className="size-3.5" />编辑
          </Button>
          <AgentMoreMenu
            agent={agent}
            onMigratePreview={onMigratePreviewAgent ? () => onMigratePreviewAgent(agent.path) : undefined}
            onVariants={() => setVariants(agent)}
            onClone={() => setCloning(agent)}
            onDelete={() => setDeleting({ kind: 'agent', path: agent.path, label: agent.name ?? agent.id })}
          />
        </div>
        {formattedIssues.length > 0 && <p className="text-xs text-warning lg:col-span-4">{formattedIssues.join('；')}</p>}
      </div>
    );
  };

  const renderContestRow = (contest: CatalogContest, grouped: boolean) => (
    <div
      key={contest.path}
      className={cn(
        'grid gap-3 py-3.5 transition-colors hover:bg-surface-subtle/60 lg:grid-cols-[minmax(220px,1.3fr)_minmax(180px,1fr)_100px_228px] lg:items-center',
        grouped ? 'px-5 lg:pl-11' : 'px-5',
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onEditContest(contest.path)}
            className="truncate text-left text-sm font-semibold hover:text-primary hover:underline"
          >
            {contest.title}
          </button>
          {!contest.valid && <Badge className="border-danger/30 bg-danger/10 text-danger">配置无效</Badge>}
        </div>
        <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
          {contest.id} · 数据 v{contest.data_version}{contest.protocol_preset ? ` · ${contest.protocol_preset}` : ''}
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        {judgeKindLabels[contest.judge_kind] ?? contest.judge_kind} · {contest.problem_count} 题 · {Math.round(contest.time_limit_ms / 60000)} 分钟
      </div>
      <div><Badge>{formatScoringMode(contest.scoring_mode)}</Badge></div>
      <div className="flex flex-wrap items-center gap-1 lg:justify-end">
        <Button
          variant="secondary"
          size="sm"
          aria-label={`将 ${contest.id} 加入批次`}
          disabled={!contest.valid}
          onClick={() => addToBatch('contest', contest.path)}
        >
          <Plus className="size-3.5" />加入批次
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`编辑 ${contest.id}`}
          loading={loadingPath === contest.path}
          onClick={() => onEditContest(contest.path)}
        >
          <Pencil className="size-3.5" />编辑
        </Button>
        <Tooltip content="删除">
          <Button variant="ghost" size="icon" aria-label={`删除 ${contest.id}`} onClick={() => setDeleting({ kind: 'contest', path: contest.path, label: contest.title })}>
            <Trash2 className="size-4" />
          </Button>
        </Tooltip>
      </div>
      {contest.issues.length > 0 && <p className="text-xs text-warning lg:col-span-4">{contest.issues.map(formatCatalogIssue).join('；')}</p>}
    </div>
  );

  return <>
    <Card className="overflow-hidden">
      <div className="flex flex-col gap-3 border-b bg-surface-subtle/60 px-4 py-3.5 lg:flex-row lg:items-center lg:justify-between">
        <SegmentedTabs
          id="config-library"
          panelIdPrefix="config-library-panel"
          ariaLabel="配置库分类"
          value={activeTab}
          onValueChange={onTabChange}
          items={[
            { value: 'agents', label: 'Agents', icon: Bot, count: agents.data?.agents.length ?? '—' },
            { value: 'contests', label: 'Contests', icon: FileCheck2, count: contests.data?.contests.length ?? '—' },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-[200px] flex-1 sm:w-72 sm:flex-none">
            <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label="搜索已有配置"
              className="h-9 pl-9 pr-8 text-xs"
              placeholder={activeTab === 'agents' ? '搜索名称、模型、厂商或档位' : '搜索赛事名称、ID 或判题平台'}
              value={search}
              onChange={event => onSearchChange(event.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => onSearchChange('')}
                className="absolute right-2 top-2 inline-flex size-5 items-center justify-center rounded-[2px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </label>
          <ViewModeToggle value={resolvedViewMode} onChange={handleViewModeChange} />
          {resolvedViewMode === 'grouped' && visibleGroupKeys.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 px-2.5 text-xs"
              onClick={toggleAllGroups}
            >
              {allVisibleCollapsed ? (
                <>
                  <ChevronsUpDown className="size-3.5" />
                  <span>全部展开</span>
                </>
              ) : (
                <>
                  <ChevronsDownUp className="size-3.5" />
                  <span>全部折叠</span>
                </>
              )}
            </Button>
          )}
          {activeTab === 'contests' && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              aria-label="孤儿材料检查"
              onClick={() => setOrphanDialogOpen(true)}
            >
              <FolderX className="size-3.5" />
              <span>材料清理</span>
            </Button>
          )}
        </div>
      </div>

      {/* Multi-dimensional filter chips bar */}
      {activeTab === 'agents' && allAgents.length > 0 && (
        <div
          data-testid="agent-filter-bar"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border-subtle bg-surface px-4 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">状态</span>
            <FilterChip label="全部" active={activeAgentStatus === 'all'} count={allAgents.length} onClick={() => setAgentStatus('all')} />
            <FilterChip label="可用" active={activeAgentStatus === 'ready'} count={agentReadyCount} onClick={() => setAgentStatus('ready')} />
            <FilterChip label="异常或旧版" active={activeAgentStatus === 'attention'} count={agentAttentionCount} onClick={() => setAgentStatus('attention')} />

            <span className="mx-1.5 hidden h-4 w-px bg-border-subtle sm:inline-block" aria-hidden="true" />
            <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">速度</span>
            {CANONICAL_SPEED_TIERS.map(tier => (
              <FilterChip
                key={tier}
                label={tier}
                mono
                active={activeAgentSpeed === tier}
                onClick={() => setAgentSpeed(activeAgentSpeed === tier ? 'all' : tier)}
              />
            ))}

            {agentHarnesses.length > 0 && (
              <>
                <span className="mx-1.5 hidden h-4 w-px bg-border-subtle sm:inline-block" aria-hidden="true" />
                <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Harness</span>
                {agentHarnesses.map(h => (
                  <FilterChip
                    key={h}
                    label={h}
                    mono
                    active={activeAgentHarness === h}
                    onClick={() => setAgentHarness(activeAgentHarness === h ? 'all' : h)}
                  />
                ))}
              </>
            )}
          </div>
          {hasActiveAgentFilters && (
            <div className="flex items-center gap-2.5 text-xs">
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {filteredAgents.length} / {allAgents.length}
              </span>
              <button type="button" onClick={resetAgentFilters} className="text-xs font-medium text-primary hover:underline">
                清空筛选
              </button>
            </div>
          )}
        </div>
      )}

      {activeTab === 'contests' && allContests.length > 0 && (
        <div
          data-testid="contest-filter-bar"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border-subtle bg-surface px-4 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">平台</span>
            <FilterChip label="全部" active={activeContestPlatform === 'all'} count={allContests.length} onClick={() => setContestPlatform('all')} />
            {contestPlatforms.map(platformKey => {
              const count = contestPlatformCounts.get(platformKey) ?? 0;
              return (
                <FilterChip
                  key={platformKey}
                  label={formatPlatformLabel(platformKey)}
                  active={activeContestPlatform === platformKey}
                  count={count > 0 ? count : undefined}
                  onClick={() => setContestPlatform(activeContestPlatform === platformKey ? 'all' : platformKey)}
                />
              );
            })}

            <span className="mx-1.5 hidden h-4 w-px bg-border-subtle sm:inline-block" aria-hidden="true" />
            <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">计分</span>
            {contestScoringOptions.map(mode => (
              <FilterChip
                key={mode}
                label={formatScoringMode(mode)}
                mono
                active={activeContestScoring === mode}
                onClick={() => setContestScoring(activeContestScoring === mode ? 'all' : mode)}
              />
            ))}

            <span className="mx-1.5 hidden h-4 w-px bg-border-subtle sm:inline-block" aria-hidden="true" />
            <span className="mr-0.5 font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">状态</span>
            <FilterChip label="全部" ariaLabel="状态全部" active={activeContestStatus === 'all'} onClick={() => setContestStatus('all')} />
            <FilterChip label="可用" active={activeContestStatus === 'ready'} count={contestReadyCount} onClick={() => setContestStatus('ready')} />
            <FilterChip label="异常" active={activeContestStatus === 'invalid'} count={contestInvalidCount} onClick={() => setContestStatus('invalid')} />
          </div>
          {hasActiveContestFilters && (
            <div className="flex items-center gap-2.5 text-xs">
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {filteredContests.length} / {allContests.length}
              </span>
              <button type="button" onClick={resetContestFilters} className="text-xs font-medium text-primary hover:underline">
                清空筛选
              </button>
            </div>
          )}
        </div>
      )}

      <AnimatedPanel panelKey={activeTab} role="tabpanel" id={`config-library-panel-${activeTab}`} ariaLabelledBy={`config-library-tab-${activeTab}`}>
        {activeTab === 'agents' ? (
          agents.isLoading ? (
            <div className="space-y-2 p-4">{[1, 2, 3].map(i => <div key={i} className="skeleton h-16 rounded-[3px] border bg-muted/30" />)}</div>
          ) : agents.isError ? (
            <EmptyState
              icon={AlertTriangle}
              title="无法读取 Agent 配置列表"
              description={(agents.error as Error)?.message ?? '目录请求失败'}
              action={<Button variant="secondary" onClick={() => void agents.refetch()}>重试</Button>}
            />
          ) : filteredAgents.length === 0 ? (
            <EmptyState
              icon={Bot}
              title={hasActiveAgentFilters ? '没有匹配的 Agent 配置' : '尚未创建 Agent 配置'}
              description={hasActiveAgentFilters ? '试试清空搜索词或调整速度、Harness 与状态筛选条件。' : '点击「新建 Agent」创建第一份评测配置。'}
              action={
                hasActiveAgentFilters ? (
                  <Button variant="secondary" onClick={resetAgentFilters}>清空筛选条件</Button>
                ) : onCreateAgent ? (
                  <Button variant="secondary" onClick={onCreateAgent}><Plus className="size-4" />新建 Agent</Button>
                ) : undefined
              }
            />
          ) : resolvedViewMode === 'flat' ? (
            <VirtualList
              items={filteredAgents}
              estimateSize={74}
              maxHeight={620}
              getKey={agent => agent.path}
              renderItem={agent => renderAgentRow(agent, false)}
              listClassName="divide-y divide-border-subtle"
              testId="agents-flat-list"
              ariaLabel="Agent 配置列表"
              itemLabel="个 Agent"
            />
          ) : (
            <div className="divide-y divide-border" data-testid="agents-grouped-list">
              {agentGroups.map(group => {
                const collapsed = collapsedAgentGroups.has(group.key);
                const isLargeGroup = group.items.length > DEFAULT_VIRTUAL_THRESHOLD;
                return (
                  <section key={group.key} data-testid={`agent-group-${group.key}`}>
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      onClick={() => toggleAgentGroup(group.key)}
                      className="flex w-full flex-wrap items-center justify-between gap-2 bg-surface-subtle/85 px-5 py-2.5 text-left transition-colors hover:bg-surface-selected/55"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <ChevronDown
                          className={cn(
                            'size-4 shrink-0 text-muted-foreground transition-transform duration-150',
                            collapsed && '-rotate-90',
                          )}
                        />
                        <span className="truncate font-mono text-xs font-semibold tracking-[-0.01em] text-foreground">
                          {group.label}
                        </span>
                        {group.vendors.length === 1 && (
                          <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted-foreground">
                            {group.vendors[0]}
                          </span>
                        )}
                        <Badge className="bg-surface px-1.5 py-0.5 text-[10px] tabular-nums">
                          {group.items.length} 个变体
                        </Badge>
                        {group.invalidCount > 0 && (
                          <Badge className="border-danger/30 bg-danger/10 px-1.5 py-0.5 text-[10px] text-danger tabular-nums">
                            {group.invalidCount} 无效
                          </Badge>
                        )}
                        {group.unreadyCount > 0 && (
                          <Badge className="border-warning/35 bg-warning/10 px-1.5 py-0.5 text-[10px] text-warning tabular-nums">
                            {group.unreadyCount} 未就绪
                          </Badge>
                        )}
                        {group.legacyCount > 0 && (
                          <Badge className="bg-surface px-1.5 py-0.5 text-[10px] tabular-nums">
                            {group.legacyCount} 旧版
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {group.efforts.length > 0 && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {group.efforts.join(' · ')}
                          </span>
                        )}
                        {group.speedTiers.map(tier => (
                          <Badge key={tier} className="bg-surface px-1.5 py-0.5 text-[10px]">
                            {tier}
                          </Badge>
                        ))}
                      </div>
                    </button>

                    {reducedMotion || isLargeGroup ? (
                      !collapsed && (
                        <div className="border-t border-border-subtle bg-surface">
                          <VirtualList
                            items={group.items}
                            estimateSize={74}
                            maxHeight={480}
                            getKey={agent => agent.path}
                            renderItem={agent => renderAgentRow(agent, true)}
                            listClassName="divide-y divide-border-subtle"
                            testId={`agent-group-list-${group.key}`}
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
                              {group.items.map(agent => renderAgentRow(agent, true))}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    )}
                  </section>
                );
              })}
            </div>
          )
        ) : (
          contests.isLoading ? (
            <div className="space-y-2 p-4">{[1, 2, 3].map(i => <div key={i} className="skeleton h-16 rounded-[3px] border bg-muted/30" />)}</div>
          ) : contests.isError ? (
            <EmptyState
              icon={AlertTriangle}
              title="无法读取 Contest 配置列表"
              description={(contests.error as Error)?.message ?? '目录请求失败'}
              action={<Button variant="secondary" onClick={() => void contests.refetch()}>重试</Button>}
            />
          ) : filteredContests.length === 0 ? (
            <EmptyState
              icon={FileCheck2}
              title={hasActiveContestFilters ? '没有匹配的 Contest 配置' : '尚未创建 Contest 配置'}
              description={hasActiveContestFilters ? '试试清空搜索词或切换判题平台、计分与状态筛选。' : '点击「新建 Contest」录入题面与判题方式。'}
              action={
                hasActiveContestFilters ? (
                  <Button variant="secondary" onClick={resetContestFilters}>清空筛选条件</Button>
                ) : onCreateContest ? (
                  <Button variant="secondary" onClick={onCreateContest}><Plus className="size-4" />新建 Contest</Button>
                ) : undefined
              }
            />
          ) : resolvedViewMode === 'flat' ? (
            <VirtualList
              items={filteredContests}
              estimateSize={74}
              maxHeight={620}
              getKey={contest => contest.path}
              renderItem={contest => renderContestRow(contest, false)}
              listClassName="divide-y divide-border-subtle"
              testId="contests-flat-list"
              ariaLabel="Contest 配置列表"
              itemLabel="场赛事"
            />
          ) : (
            <div className="divide-y divide-border" data-testid="contests-grouped-list">
              {contestGroups.map(group => {
                const collapsed = collapsedContestGroups.has(group.key);
                const isLargeGroup = group.items.length > DEFAULT_VIRTUAL_THRESHOLD;
                return (
                  <section key={group.key} data-testid={`contest-group-${group.key}`}>
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      onClick={() => toggleContestGroup(group.key)}
                      className="flex w-full flex-wrap items-center justify-between gap-2 bg-surface-subtle/85 px-5 py-2.5 text-left transition-colors hover:bg-surface-selected/55"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <ChevronDown
                          className={cn(
                            'size-4 shrink-0 text-muted-foreground transition-transform duration-150',
                            collapsed && '-rotate-90',
                          )}
                        />
                        <span className="truncate text-xs font-semibold tracking-[-0.01em] text-foreground">
                          {group.label}
                        </span>
                        <Badge className="bg-surface px-1.5 py-0.5 text-[10px] tabular-nums">
                          {group.items.length} 场赛事
                        </Badge>
                        {group.invalidCount > 0 && (
                          <Badge className="border-danger/30 bg-danger/10 px-1.5 py-0.5 text-[10px] text-danger tabular-nums">
                            {group.invalidCount} 无效
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {group.scoringBreakdown.map(item => (
                          <Badge key={item.mode} className="bg-surface px-1.5 py-0.5 text-[10px] tabular-nums">
                            {item.count} {item.label}
                          </Badge>
                        ))}
                        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                          共 {group.totalProblems} 题
                        </span>
                      </div>
                    </button>

                    {reducedMotion || isLargeGroup ? (
                      !collapsed && (
                        <div className="border-t border-border-subtle bg-surface">
                          <VirtualList
                            items={group.items}
                            estimateSize={74}
                            maxHeight={480}
                            getKey={contest => contest.path}
                            renderItem={contest => renderContestRow(contest, true)}
                            listClassName="divide-y divide-border-subtle"
                            testId={`contest-group-list-${group.key}`}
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
                              {group.items.map(contest => renderContestRow(contest, true))}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    )}
                  </section>
                );
              })}
            </div>
          )
        )}
      </AnimatedPanel>
    </Card>

    <OrphanMaterialsDialog open={orphanDialogOpen} onOpenChange={setOrphanDialogOpen} />
    {cloning && <CloneAgentDialog key={cloning.path} agent={cloning} onClose={() => setCloning(undefined)} />}
    {variants && <VariantDialog key={variants.path} agent={variants} existingPaths={new Set((agents.data?.agents ?? []).map(item => item.path))} onClose={() => setVariants(undefined)} />}
    {deleting && (
      <ConfirmDialog
        open
        onOpenChange={open => { if (!open) setDeleting(undefined); }}
        title={`删除 ${deleting.label}？`}
        description="只会删除这份配置清单，不会改写历史运行、锁定计划或结果。Contest 的私有答案与题面材料不会被删除。"
        confirmLabel="删除配置"
        loading={remove.isPending}
        onConfirm={() => remove.mutate(deleting)}
      />
    )}
  </>;
}
