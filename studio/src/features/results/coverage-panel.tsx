import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, Grid3X3 } from 'lucide-react';
import { studioApi } from '@/lib/api';
import { formatNumber, shortId } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import { Card } from '@/components/ui/card';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/empty-state';

export function CoveragePanel() {
  const query = useQuery({ queryKey: queryKeys.coverage, queryFn: studioApi.coverage, refetchInterval: 5_000 });
  const cells = query.data?.cells ?? [];
  const completed = cells.filter(cell => cell.completed_count > 0).length;
  const attention = cells.filter(cell => cell.void_count > 0 || cell.latest_status === 'interrupted').length;
  if (query.isLoading) return <div className="skeleton h-96 border bg-card" />;
  if (query.isError) return <Card><EmptyState icon={Grid3X3} title="无法读取覆盖率" description={(query.error as Error).message} action={<Button variant="secondary" onClick={() => void query.refetch()}>重试</Button>} /></Card>;
  return <div className="space-y-5">
    <Card className="grid grid-cols-3">
      <div className="p-4"><div className="text-xs font-medium text-muted-foreground">已追踪组合</div><div className="mt-2 font-mono text-2xl tabular-nums">{cells.length}</div></div>
      <div className="border-l p-4"><div className="text-xs font-medium text-muted-foreground">已完赛组合</div><div className="mt-2 font-mono text-2xl tabular-nums">{completed}</div></div>
      <div className="border-l p-4"><div className="text-xs font-medium text-muted-foreground">需要关注</div><div className="mt-2 font-mono text-2xl tabular-nums">{attention}</div></div>
    </Card>
    {cells.length === 0 ? (
      <Card><EmptyState icon={Grid3X3} title="还没有执行记录" description="启动批次后，这里会按 Agent Revision × Contest 数据版本汇总有效完赛、作废与最佳成绩。" /></Card>
    ) : (
      <Card className="overflow-hidden">
        <div className="border-b px-4 py-3">
          <h2 className="text-sm font-semibold">执行覆盖档案</h2>
          <p className="mt-1 text-[11px] text-muted-foreground">按 Agent 稳定修订、Contest 数据版本与协议隔离统计，不会静默混合。</p>
        </div>
        <div className="scrollbar-thin overflow-x-auto">
          <table className="w-full min-w-[740px] text-left text-xs">
            <thead className="bg-muted/40 text-xs font-medium text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Agent / 修订</th>
                <th>Contest / 协议</th>
                <th className="whitespace-nowrap">有效完赛</th>
                <th className="whitespace-nowrap">作废</th>
                <th className="whitespace-nowrap">最佳成绩</th>
                <th className="whitespace-nowrap">最近状态</th>
                <th className="px-4 text-right whitespace-nowrap">运行</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {cells.map(cell => {
                const agentDisplay = cell.agent_name?.trim() || cell.agent_id;
                const contestDisplay = cell.contest_title?.trim() || cell.contest_id;
                const hasUnified = cell.solved_count !== undefined && cell.total_problems !== undefined;
                const rawScore = cell.raw_score ?? cell.best_score;
                const rawMaxScore = cell.raw_max_score ?? cell.max_score;
                return (
                  <tr key={`${cell.agent_id}-${cell.agent_revision}-${cell.contest_id}-${cell.data_version}-${cell.contest_revision ?? ''}-${cell.protocol_sha256 ?? ''}`}>
                    <td className="px-4 py-3.5">
                      <div className="font-medium">{agentDisplay}</div>
                      <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                        {cell.agent_id} · rev {shortId(cell.agent_revision)}
                      </div>
                    </td>
                    <td className="py-3.5 pr-3">
                      <div className="font-medium">{contestDisplay}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                        <span>{cell.contest_id} · v{cell.data_version}</span>
                        {cell.protocol_preset && <Badge className="px-1.5 py-0 text-[9px]">{cell.protocol_preset}</Badge>}
                      </div>
                    </td>
                    <td className="font-mono tabular-nums">{cell.completed_count}</td>
                    <td className={cell.void_count ? 'font-mono tabular-nums text-danger' : 'font-mono tabular-nums'}>{cell.void_count}</td>
                    <td className="whitespace-nowrap py-3.5 pr-3">
                      {hasUnified ? (
                        <div>
                          <div className="font-mono font-medium tabular-nums">
                            {cell.solved_count} / {cell.total_problems} 题
                          </div>
                          {rawScore !== undefined && rawMaxScore !== undefined && rawMaxScore > 0 && (
                            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                              {formatNumber(rawScore)} / {formatNumber(rawMaxScore)} 分
                            </div>
                          )}
                        </div>
                      ) : cell.best_score !== undefined ? (
                        <span className="font-mono tabular-nums">{formatNumber(cell.best_score)} / {formatNumber(cell.max_score ?? 0)}</span>
                      ) : '—'}
                    </td>
                    <td><StatusBadge status={cell.latest_status} /></td>
                    <td className="px-4 text-right">
                      {cell.latest_run_id ? (
                        <Button variant="ghost" size="icon" asChild aria-label={`查看 ${cell.agent_id} 最近运行`}>
                          <Link to="/runs/$runId" params={{ runId: cell.latest_run_id }}><ArrowUpRight className="size-4" /></Link>
                        </Button>
                      ) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    )}
  </div>;
}
