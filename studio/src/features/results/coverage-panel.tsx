import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { ArrowRight, ArrowUpRight, Check, Grid3X3, Minus } from 'lucide-react';
import type { CatalogAgent, CatalogContest, CoverageCell } from '@studio-api';
import { studioApi } from '@/lib/api';
import { cn, formatNumber, judgeKindLabels, shortId } from '@/lib/utils';
import { createRerunHandoff, type BatchRerunPair } from '@/state/batch-composer.machine';
import { queryKeys } from '@/state/query-keys';
import { Card } from '@/components/ui/card';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/empty-state';

export type CoverageFilter = 'all' | 'uncovered' | 'void' | 'completed';

export interface CoverageRow {
  key: string;
  kind: 'tracked' | 'uncovered';
  agent_id: string;
  agent_name?: string;
  agent_revision?: string;
  agent_path?: string;
  agent_harness?: string;
  agent_model?: string;
  contest_id: string;
  contest_title?: string;
  contest_path?: string;
  data_version: number;
  protocol_preset?: string;
  judge_kind?: string;
  completed_count: number;
  void_count: number;
  latest_status?: CoverageCell['latest_status'];
  latest_run_id?: string;
  best_score?: number;
  max_score?: number;
  solved_count?: number;
  total_problems?: number;
  raw_score?: number;
  raw_max_score?: number;
  needsAttention: boolean;
  hasCompleted: boolean;
}

export const COVERAGE_PAGINATION_THRESHOLD = 200;
export const COVERAGE_PAGE_SIZE = 100;

export function isKnownIncompatible(agent: CatalogAgent, contest: CatalogContest): boolean {
  if (agent.harness !== 'builtin-responses') return false;
  return contest.judge_kind !== 'local' || (contest.attachment_count ?? 0) > 0;
}

function agentMatchesCoverageCell(agent: CatalogAgent, cell: CoverageCell): boolean {
  if (cell.profile_sha256 || cell.effective_sha256) {
    if (agent.profile_sha256 && cell.profile_sha256 && agent.profile_sha256 !== cell.profile_sha256) {
      return false;
    }
    if (agent.effective_sha256 && cell.effective_sha256 && agent.effective_sha256 !== cell.effective_sha256) {
      return false;
    }
    return true;
  }
  const expectedAgentRev = agent.effective_sha256 ?? agent.profile_sha256;
  if (expectedAgentRev && cell.agent_revision && cell.agent_revision !== expectedAgentRev) {
    return false;
  }
  return true;
}

function matchesCellRevisions(agent: CatalogAgent, contest: CatalogContest, cell: CoverageCell): boolean {
  if (!agentMatchesCoverageCell(agent, cell)) {
    return false;
  }
  if (contest.contest_revision && cell.contest_revision && cell.contest_revision !== contest.contest_revision) {
    return false;
  }
  return true;
}

function coverageTripletKey(agentId: string, contestId: string, dataVersion: number): string {
  return `${agentId}\0${contestId}\0${dataVersion}`;
}

function trackedRowKey(cell: CoverageCell): string {
  return `tracked:${cell.agent_id}:${cell.agent_revision}:${cell.profile_sha256 ?? ''}:${cell.effective_sha256 ?? ''}:${cell.contest_id}:${cell.data_version}:${cell.contest_revision ?? ''}:${cell.protocol_sha256 ?? ''}`;
}

export function buildCoverageRows(
  cells: readonly CoverageCell[],
  catalogAgents: readonly CatalogAgent[] | undefined,
  catalogContests: readonly CatalogContest[] | undefined,
): CoverageRow[] {
  const validAgents = (catalogAgents ?? []).filter(agent => agent.valid);
  const validContests = (catalogContests ?? []).filter(contest => contest.valid);

  // Pre-index catalog entries and coverage cells in O(|A| + |C| + |K|) so lookup per pair is O(1).
  const agentsById = new Map<string, CatalogAgent[]>();
  for (const agent of validAgents) {
    const list = agentsById.get(agent.id);
    if (list) list.push(agent);
    else agentsById.set(agent.id, [agent]);
  }
  const contestsById = new Map<string, CatalogContest[]>();
  for (const contest of validContests) {
    const list = contestsById.get(contest.id);
    if (list) list.push(contest);
    else contestsById.set(contest.id, [contest]);
  }
  const cellsByTriplet = new Map<string, CoverageCell[]>();
  for (const cell of cells) {
    const key = coverageTripletKey(cell.agent_id, cell.contest_id, cell.data_version);
    const list = cellsByTriplet.get(key);
    if (list) list.push(cell);
    else cellsByTriplet.set(key, [cell]);
  }

  const trackedRows: CoverageRow[] = cells.map(cell => {
    const agentCandidates = agentsById.get(cell.agent_id);
    const matchedAgent =
      agentCandidates?.find(agent => agentMatchesCoverageCell(agent, cell)) ?? agentCandidates?.[0];
    const contestCandidates = contestsById.get(cell.contest_id);
    const matchedContest =
      contestCandidates?.find(
        contest =>
          contest.data_version === cell.data_version &&
          (!contest.protocol_preset || !cell.protocol_preset || contest.protocol_preset === cell.protocol_preset) &&
          (!contest.contest_revision || !cell.contest_revision || contest.contest_revision === cell.contest_revision),
      ) ??
      contestCandidates?.find(
        contest =>
          contest.data_version === cell.data_version &&
          (!contest.protocol_preset || !cell.protocol_preset || contest.protocol_preset === cell.protocol_preset),
      ) ??
      contestCandidates?.[0];

    const needsAttention =
      cell.void_count > 0 ||
      cell.latest_status === 'void' ||
      cell.latest_status === 'interrupted' ||
      cell.completed_count === 0;

    return {
      key: trackedRowKey(cell),
      kind: 'tracked',
      agent_id: cell.agent_id,
      agent_name: cell.agent_name,
      agent_revision: cell.agent_revision,
      agent_path: matchedAgent?.path,
      agent_harness: matchedAgent?.harness,
      agent_model: matchedAgent?.model,
      contest_id: cell.contest_id,
      contest_title: cell.contest_title,
      contest_path: matchedContest?.path,
      data_version: cell.data_version,
      protocol_preset: cell.protocol_preset,
      judge_kind: matchedContest?.judge_kind,
      completed_count: cell.completed_count,
      void_count: cell.void_count,
      latest_status: cell.latest_status,
      latest_run_id: cell.latest_run_id,
      best_score: cell.best_score,
      max_score: cell.max_score,
      solved_count: cell.solved_count,
      total_problems: cell.total_problems,
      raw_score: cell.raw_score,
      raw_max_score: cell.raw_max_score,
      needsAttention,
      hasCompleted: cell.completed_count > 0,
    };
  });

  const uncoveredRows: CoverageRow[] = [];
  if (validAgents.length > 0 && validContests.length > 0) {
    for (const agent of validAgents) {
      for (const contest of validContests) {
        if (isKnownIncompatible(agent, contest)) continue;
        const bucket = cellsByTriplet.get(coverageTripletKey(agent.id, contest.id, contest.data_version));
        const hasAnyRun = Boolean(
          bucket?.some(
            cell =>
              (!contest.protocol_preset || !cell.protocol_preset || cell.protocol_preset === contest.protocol_preset) &&
              matchesCellRevisions(agent, contest, cell),
          ),
        );
        if (hasAnyRun) continue;

        uncoveredRows.push({
          key: `uncovered:${agent.path}::${contest.path}`,
          kind: 'uncovered',
          agent_id: agent.id,
          agent_name: agent.name,
          agent_path: agent.path,
          agent_harness: agent.harness,
          agent_model: agent.model,
          contest_id: contest.id,
          contest_title: contest.title,
          contest_path: contest.path,
          data_version: contest.data_version,
          protocol_preset: contest.protocol_preset,
          judge_kind: contest.judge_kind,
          completed_count: 0,
          void_count: 0,
          needsAttention: false,
          hasCompleted: false,
        });
      }
    }
  }

  const priority = (row: CoverageRow) => {
    if (row.kind === 'tracked' && row.needsAttention) return 0;
    if (row.kind === 'uncovered') return 1;
    return 2;
  };

  return [...trackedRows, ...uncoveredRows].sort((a, b) => {
    const pDiff = priority(a) - priority(b);
    if (pDiff !== 0) return pDiff;
    const agentDiff = a.agent_id.localeCompare(b.agent_id);
    if (agentDiff !== 0) return agentDiff;
    const contestDiff = a.contest_id.localeCompare(b.contest_id);
    if (contestDiff !== 0) return contestDiff;
    return a.data_version - b.data_version;
  });
}

function CheckBoxIcon({ state }: { state: 'checked' | 'indeterminate' | 'unchecked' }) {
  return (
    <span
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[2px] border transition-colors duration-150',
        state !== 'unchecked'
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-muted-foreground/40 bg-card text-transparent hover:border-primary/70',
      )}
    >
      {state === 'checked' && <Check className="size-3" strokeWidth={2.75} />}
      {state === 'indeterminate' && <Minus className="size-3" strokeWidth={2.75} />}
    </span>
  );
}

export function CoveragePanel() {
  const navigate = useNavigate();
  const [filter, setFilter] = useState<CoverageFilter>('all');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [page, setPage] = useState(0);

  const query = useQuery({ queryKey: queryKeys.coverage, queryFn: studioApi.coverage, refetchInterval: 5_000 });
  const agentsQuery = useQuery({ queryKey: queryKeys.catalogAgents, queryFn: studioApi.catalogAgents });
  const contestsQuery = useQuery({ queryKey: queryKeys.catalogContests, queryFn: studioApi.catalogContests });

  const cells = query.data?.cells ?? [];
  const catalogReady = agentsQuery.isSuccess && contestsQuery.isSuccess;

  const allRows = useMemo(
    () => buildCoverageRows(cells, agentsQuery.data?.agents, contestsQuery.data?.contests),
    [cells, agentsQuery.data?.agents, contestsQuery.data?.contests],
  );

  const trackedCount = cells.length;
  const completedCount = useMemo(() => cells.filter(cell => cell.completed_count > 0).length, [cells]);
  const attentionCount = useMemo(
    () => allRows.filter(row => row.kind === 'tracked' && row.needsAttention).length,
    [allRows],
  );
  const uncoveredCount = useMemo(() => allRows.filter(row => row.kind === 'uncovered').length, [allRows]);

  const actionableRows = useMemo(
    () => allRows.filter(row => row.kind === 'uncovered' || row.needsAttention),
    [allRows],
  );

  const visibleRows = useMemo(() => {
    switch (filter) {
      case 'uncovered':
        return allRows.filter(row => row.kind === 'uncovered');
      case 'void':
        return allRows.filter(row => row.kind === 'tracked' && row.needsAttention);
      case 'completed':
        return allRows.filter(row => row.kind === 'tracked' && row.hasCompleted);
      default:
        return allRows;
    }
  }, [allRows, filter]);

  const activeSelectedRows = useMemo(
    () => allRows.filter(row => selectedKeys.has(row.key)),
    [allRows, selectedKeys],
  );
  const selectedCount = activeSelectedRows.length;

  const visibleSelectedCount = useMemo(
    () => visibleRows.filter(row => selectedKeys.has(row.key)).length,
    [visibleRows, selectedKeys],
  );
  const isPaginated = visibleRows.length > COVERAGE_PAGINATION_THRESHOLD;
  const totalPages = isPaginated ? Math.max(1, Math.ceil(visibleRows.length / COVERAGE_PAGE_SIZE)) : 1;
  const currentPage = isPaginated ? Math.min(page, totalPages - 1) : 0;
  const pageStart = currentPage * COVERAGE_PAGE_SIZE;
  const renderedRows = useMemo(
    () => (isPaginated ? visibleRows.slice(pageStart, pageStart + COVERAGE_PAGE_SIZE) : visibleRows),
    [isPaginated, visibleRows, pageStart],
  );
  const headerCheckState: 'checked' | 'indeterminate' | 'unchecked' =
    visibleRows.length > 0 && visibleSelectedCount === visibleRows.length
      ? 'checked'
      : visibleSelectedCount > 0
        ? 'indeterminate'
        : 'unchecked';

  const toggleRow = (key: string) => {
    setSelectedKeys(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllVisible = () => {
    if (visibleRows.length === 0) return;
    setSelectedKeys(previous => {
      const next = new Set(previous);
      const allVisibleChecked = visibleRows.every(row => next.has(row.key));
      for (const row of visibleRows) {
        if (allVisibleChecked) next.delete(row.key);
        else next.add(row.key);
      }
      return next;
    });
  };

  const selectActionable = () => {
    setSelectedKeys(new Set(actionableRows.map(row => row.key)));
  };

  const clearSelection = () => {
    setSelectedKeys(new Set());
  };

  const handleRerunSelected = () => {
    if (activeSelectedRows.length === 0) return;
    const pairs: BatchRerunPair[] = activeSelectedRows.map(row => ({
      agent_id: row.agent_id,
      contest_id: row.contest_id,
      ...(row.agent_path ? { agent_path: row.agent_path } : {}),
      ...(row.contest_path ? { contest_path: row.contest_path } : {}),
      data_version: row.data_version,
      ...(row.protocol_preset ? { protocol_preset: row.protocol_preset } : {}),
    }));
    const token = createRerunHandoff(pairs);
    void navigate({ to: '/batches/new', hash: `rerun=${token}` } as never);
  };

  if (query.isLoading) return <div className="skeleton h-96 border bg-card" />;
  if (query.isError) {
    return (
      <Card>
        <EmptyState
          icon={Grid3X3}
          title="无法读取覆盖率"
          description={(query.error as Error).message}
          action={<Button variant="secondary" onClick={() => void query.refetch()}>重试</Button>}
        />
      </Card>
    );
  }

  const filterItems: Array<{ value: CoverageFilter; label: string; count: number }> = [
    { value: 'all', label: '全部', count: allRows.length },
    { value: 'uncovered', label: '未跑缺口', count: uncoveredCount },
    { value: 'void', label: '含作废', count: attentionCount },
    { value: 'completed', label: '已完赛', count: completedCount },
  ];

  return (
    <div className="space-y-5">
      <Card className="grid grid-cols-2 sm:grid-cols-4">
        <div className="p-4">
          <div className="text-xs font-medium text-muted-foreground">已追踪组合</div>
          <div className="mt-2 font-mono text-2xl tabular-nums">{trackedCount}</div>
        </div>
        <div className="border-l p-4">
          <div className="text-xs font-medium text-muted-foreground">已完赛组合</div>
          <div className="mt-2 font-mono text-2xl tabular-nums">{completedCount}</div>
        </div>
        <div className="border-t p-4 sm:border-l sm:border-t-0">
          <div className="text-xs font-medium text-muted-foreground">含作废 / 未完成</div>
          <div className={cn('mt-2 font-mono text-2xl tabular-nums', attentionCount > 0 && 'text-danger')}>
            {attentionCount}
          </div>
        </div>
        <div className="border-l border-t p-4 sm:border-t-0">
          <div className="text-xs font-medium text-muted-foreground">未跑缺口</div>
          <div className="mt-2 font-mono text-2xl tabular-nums">
            {catalogReady ? uncoveredCount : '—'}
          </div>
        </div>
      </Card>

      {allRows.length === 0 ? (
        <Card>
          <EmptyState
            icon={Grid3X3}
            title="还没有执行记录"
            description="配置好 Agent 与 Contest 或启动批次后，这里会按 Agent Revision × Contest 数据版本汇总未跑缺口、有效完赛与作废记录。"
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-sm font-semibold">执行覆盖档案</h2>
              <p className="mt-1 text-[11px] text-muted-foreground">
                按 Agent 稳定修订、Contest 数据版本与协议隔离统计；勾选缺口或作废项即可一键带入补跑。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
              {selectedCount > 1000 && (
                <Badge className="border-border-subtle bg-surface-subtle font-mono text-[10px] tabular-nums text-muted-foreground">
                  将自动拆分为 {Math.ceil(selectedCount / 1000)} 个分片
                </Badge>
              )}
              <Button
                type="button"
                size="sm"
                disabled={selectedCount === 0}
                onClick={handleRerunSelected}
                className="shrink-0"
              >
                <span>带入新建批次补跑</span>
                <span className="font-mono text-[11px] tabular-nums">({selectedCount})</span>
                <ArrowRight className="size-3.5" />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5 border-b bg-muted/20 px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="覆盖率状态筛选">
              {filterItems.map(item => {
                const active = filter === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(item.value)}
                    className={cn(
                      'inline-flex h-7 items-center gap-1.5 rounded-[2px] border px-2.5 text-xs font-medium transition-colors duration-150',
                      active
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground',
                    )}
                  >
                    <span>{item.label}</span>
                    <span
                      className={cn(
                        'font-mono text-[10px] tabular-nums',
                        active ? 'text-primary-foreground/80' : 'text-muted-foreground',
                      )}
                    >
                      {item.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={actionableRows.length === 0}
                onClick={selectActionable}
                className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:border-foreground/30 hover:bg-muted active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>全选作废/未完成</span>
                {actionableRows.length > 0 && (
                  <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                    ({actionableRows.length})
                  </span>
                )}
              </button>
              <button
                type="button"
                disabled={selectedCount === 0}
                onClick={clearSelection}
                className="inline-flex h-7 items-center rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:border-foreground/30 hover:bg-muted hover:text-foreground active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45"
              >
                清空选择
              </button>
            </div>
          </div>

          {visibleRows.length === 0 ? (
            <div className="px-4 py-12 text-center text-xs text-muted-foreground">
              当前筛选条件下没有覆盖率条目。
            </div>
          ) : (
            <div className="scrollbar-thin overflow-x-auto">
              <table className="w-full min-w-[780px] text-left text-xs">
                <thead className="bg-muted/40 text-xs font-medium text-muted-foreground">
                  <tr>
                    <th className="w-11 px-3 py-2.5">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={
                          headerCheckState === 'indeterminate'
                            ? 'mixed'
                            : headerCheckState === 'checked'
                        }
                        aria-label="全选当前列表"
                        onClick={toggleAllVisible}
                        className="inline-flex size-8 items-center justify-center rounded-[2px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <CheckBoxIcon state={headerCheckState} />
                      </button>
                    </th>
                    <th className="py-3 pr-3">Agent / 修订</th>
                    <th className="py-3 pr-3">Contest / 协议</th>
                    <th className="whitespace-nowrap py-3 pr-3">有效完赛</th>
                    <th className="whitespace-nowrap py-3 pr-3">作废</th>
                    <th className="whitespace-nowrap py-3 pr-3">最佳成绩</th>
                    <th className="whitespace-nowrap py-3 pr-3">状态</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">运行</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {renderedRows.map(row => {
                    const agentDisplay = row.agent_name?.trim() || row.agent_id;
                    const contestDisplay = row.contest_title?.trim() || row.contest_id;
                    const isSelected = selectedKeys.has(row.key);
                    const hasUnified = row.solved_count !== undefined && row.total_problems !== undefined;
                    const rawScore = row.raw_score ?? row.best_score;
                    const rawMaxScore = row.raw_max_score ?? row.max_score;

                    return (
                      <tr
                        key={row.key}
                        data-selected={isSelected ? 'true' : undefined}
                        data-coverage-kind={row.kind}
                        onClick={event => {
                          if ((event.target as HTMLElement).closest('a, button')) return;
                          toggleRow(row.key);
                        }}
                        className={cn(
                          'cursor-pointer transition-colors duration-150 hover:bg-muted/35',
                          isSelected && 'bg-primary/[0.045] dark:bg-white/[0.045]',
                        )}
                      >
                        <td className={cn('relative w-11 px-3 py-3', isSelected && 'before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary')}>
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={isSelected}
                            aria-label={`选择补跑 ${agentDisplay} × ${contestDisplay}`}
                            onClick={() => toggleRow(row.key)}
                            className="inline-flex size-8 items-center justify-center rounded-[2px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          >
                            <CheckBoxIcon state={isSelected ? 'checked' : 'unchecked'} />
                          </button>
                        </td>
                        <td className="py-3.5 pr-3">
                          <div className="font-medium text-foreground">{agentDisplay}</div>
                          <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                            {row.kind === 'tracked' && row.agent_revision
                              ? `${row.agent_id} · rev ${shortId(row.agent_revision)}`
                              : `${row.agent_id}${row.agent_model ? ` · ${row.agent_model}` : ''}`}
                          </div>
                        </td>
                        <td className="py-3.5 pr-3">
                          <div className="font-medium text-foreground">{contestDisplay}</div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                            <span>{row.contest_id} · v{row.data_version}</span>
                            {row.protocol_preset && <Badge className="px-1.5 py-0 text-[9px]">{row.protocol_preset}</Badge>}
                            {row.kind === 'uncovered' && row.judge_kind && (
                              <Badge className="px-1.5 py-0 text-[9px]">
                                {judgeKindLabels[row.judge_kind] ?? row.judge_kind}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="font-mono tabular-nums">{row.completed_count}</td>
                        <td className={cn('font-mono tabular-nums', row.void_count > 0 && 'font-medium text-danger')}>
                          {row.void_count}
                        </td>
                        <td className="whitespace-nowrap py-3.5 pr-3">
                          {row.kind === 'uncovered' ? (
                            <span className="font-mono text-muted-foreground">—</span>
                          ) : hasUnified ? (
                            <div>
                              <div className="font-mono font-medium tabular-nums">
                                {row.solved_count} / {row.total_problems} 题
                              </div>
                              {rawScore !== undefined && rawMaxScore !== undefined && rawMaxScore > 0 && (
                                <div className="mt-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                                  {formatNumber(rawScore)} / {formatNumber(rawMaxScore)} 分
                                </div>
                              )}
                            </div>
                          ) : row.best_score !== undefined ? (
                            <span className="font-mono tabular-nums">
                              {formatNumber(row.best_score)} / {formatNumber(row.max_score ?? 0)}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          {row.kind === 'tracked' && row.latest_status ? (
                            <StatusBadge status={row.latest_status} />
                          ) : (
                            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-[2px] border border-dashed border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-muted-foreground">
                              <span aria-hidden="true" className="size-1.5 border border-current" />
                              未跑缺口
                            </span>
                          )}
                        </td>
                        <td className="px-4 text-right">
                          {row.latest_run_id ? (
                            <Button variant="ghost" size="icon" asChild aria-label={`查看 ${row.agent_id} 最近运行`}>
                              <Link to="/runs/$runId" params={{ runId: row.latest_run_id }}>
                                <ArrowUpRight className="size-4" />
                              </Link>
                            </Button>
                          ) : (
                            <span className="font-mono text-muted-foreground">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {isPaginated && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/20 px-4 py-2.5 font-mono text-xs text-muted-foreground">
              <span>
                显示第 {formatNumber(pageStart + 1)}–{formatNumber(Math.min(pageStart + COVERAGE_PAGE_SIZE, visibleRows.length))} / 共 {formatNumber(visibleRows.length)} 条
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={currentPage <= 0}
                  onClick={() => setPage(Math.max(0, currentPage - 1))}
                  className="inline-flex h-7 items-center rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  上一页
                </button>
                <span className="px-2 tabular-nums">
                  {currentPage + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={currentPage >= totalPages - 1}
                  onClick={() => setPage(Math.min(totalPages - 1, currentPage + 1))}
                  className="inline-flex h-7 items-center rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  下一页
                </button>
              </div>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
