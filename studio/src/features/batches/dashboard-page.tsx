import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Activity, AlertTriangle, ArrowUpRight, Check, CheckCircle2, FolderCog, Layers3, Link2, Plus, RotateCw } from 'lucide-react';
import { motion } from 'motion/react';
import { studioApi } from '@/lib/api';
import { cn } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import { Card, PageHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/empty-state';
import { BatchCard } from './batch-card';

function EmptyWorkspaceGuide() {
  const providersQuery = useQuery({ queryKey: queryKeys.providers, queryFn: studioApi.providers, retry: false });
  const ojQuery = useQuery({ queryKey: queryKeys.ojAccounts, queryFn: studioApi.ojAccounts, retry: false });
  const agentsQuery = useQuery({ queryKey: queryKeys.catalogAgents, queryFn: studioApi.catalogAgents, retry: false });
  const contestsQuery = useQuery({ queryKey: queryKeys.catalogContests, queryFn: studioApi.catalogContests, retry: false });

  const providerCount = providersQuery.data?.providers.length ?? 0;
  const ojCount = ojQuery.data?.accounts.length ?? 0;
  const validAgents = (agentsQuery.data?.agents ?? []).filter(a => a.valid).length;
  const validContests = (contestsQuery.data?.contests ?? []).filter(c => c.valid).length;
  const loading = providersQuery.isLoading || ojQuery.isLoading || agentsQuery.isLoading || contestsQuery.isLoading;

  const hasConnections = providerCount > 0 || ojCount > 0;
  const hasConfigs = validAgents > 0 && validContests > 0;
  const nextStep = hasConfigs ? 3 : hasConnections || validAgents > 0 || validContests > 0 ? 2 : 1;

  const steps = [
    {
      num: '01',
      title: '连接模型或 OJ',
      icon: Link2,
      done: hasConnections,
      active: nextStep === 1,
      status: loading
        ? '正在检查工作区连接…'
        : hasConnections
          ? `已登记 ${providerCount} 个模型 API · ${ojCount} 个 OJ 账号`
          : '先添加模型 API Provider 或 OJ 评测账号',
      cta: hasConnections ? '管理连接' : '前往配置连接',
      to: '/connections' as const,
    },
    {
      num: '02',
      title: '创建 Agent 与 Contest',
      icon: FolderCog,
      done: hasConfigs,
      active: nextStep === 2,
      status: loading
        ? '正在扫描本地配置…'
        : validAgents > 0 || validContests > 0
          ? `${validAgents} 个可用 Agent · ${validContests} 场可用 Contest`
          : '准备至少 1 个 Agent 与 1 场 Contest',
      cta: hasConfigs ? '管理配置库' : '前往配置库',
      to: '/configs' as const,
    },
    {
      num: '03',
      title: '发起首批评测',
      icon: Layers3,
      done: false,
      active: nextStep === 3,
      status: hasConfigs
        ? '配置已就绪，选择组合并核对计划后即可启动'
        : '完成前两步后，编排评测矩阵并锁定修订启动',
      cta: '发起首批评测',
      to: '/batches/new' as const,
    },
  ];

  return (
    <Card className="overflow-hidden bg-surface">
      <div className="border-b border-border-subtle bg-surface-subtle/70 px-5 py-5 sm:px-6">
        <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.14em] text-primary">
          <span>Workspace Readiness</span>
        </div>
        <h3 className="mt-1.5 text-base font-semibold tracking-tight">赛道待命</h3>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {hasConfigs
            ? '工作区配置已就绪，选择 Agent 与 Contest 组合即可发起第一批评测。'
            : '当前工作区尚无批次记录。按以下 3 步完成环境与配置准备，即可启动首批评测。'}
        </p>
      </div>
      <div className="grid divide-y divide-border-subtle md:grid-cols-3 md:divide-x md:divide-y-0">
        {steps.map(step => {
          const Icon = step.icon;
          return (
            <div
              key={step.num}
              className={cn(
                'flex flex-col justify-between gap-4 p-5 sm:p-6 transition-colors',
                step.active && 'bg-surface-selected/45',
              )}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 font-mono text-xs font-semibold text-primary">
                    <span>{step.num}</span>
                    {step.done && (
                      <span className="inline-flex items-center gap-1 rounded-[2px] bg-surface-selected px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        <Check className="size-3" strokeWidth={2.5} />已就绪
                      </span>
                    )}
                  </span>
                  <Icon className="size-4 text-muted-foreground/60" />
                </div>
                <div className="mt-3 text-sm font-semibold">{step.title}</div>
                <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{step.status}</p>
              </div>
              <div>
                <Button
                  asChild
                  variant={step.active ? 'primary' : 'secondary'}
                  size="sm"
                >
                  <Link to={step.to}>
                    {step.cta}
                    <ArrowUpRight className="size-3.5" />
                  </Link>
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

export function DashboardPage() {
  const query = useQuery({ queryKey: queryKeys.batches, queryFn: studioApi.batches, refetchInterval: 1200 });
  const batches = query.data?.batches ?? [];
  const jobs = batches.flatMap(b => b.jobs);
  const stats = [
    { label: '全部批次', value: batches.length, icon: Layers3, detail: '当前工作区' },
    { label: '正在运行', value: jobs.filter(j => j.status === 'running').length, icon: Activity, detail: query.data?.busy ? '队列执行中' : '队列空闲' },
    { label: '有效完赛', value: jobs.filter(j => j.status === 'completed').length, icon: CheckCircle2, detail: `共 ${jobs.length} 个任务` },
    { label: '需要关注', value: jobs.filter(j => ['void', 'interrupted'].includes(j.status)).length, icon: AlertTriangle, detail: '作废或中断' },
  ];
  return <>
    <PageHeader eyebrow="01 · 运行总览" title="运行总览" description="每一场比赛都有清晰的进度、修订与运行记录。" actions={<Button asChild><Link to="/batches/new"><Plus className="size-4" />新建批次</Link></Button>} />
    <Card className="mb-8 overflow-hidden bg-surface"><div className="grid grid-cols-2 xl:grid-cols-4">{stats.map(({ label, value, icon: Icon, detail }, index) => <div key={label} className={cn('relative p-4 sm:p-5 border-border-subtle xl:not-last:border-r max-xl:nth-[1]:border-b max-xl:nth-[2]:border-b max-xl:odd:border-r', index === 1 && value > 0 && 'bg-surface-subtle/75')}>
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground">{label}</span><Icon className={cn('size-3.5 text-muted-foreground/55', index === 1 && value > 0 && 'text-live')} /></div>
      <div className="mt-3.5 flex items-end gap-2"><span className="font-mono text-[28px] font-semibold leading-none tabular-nums tracking-[-0.04em]">{query.isLoading ? '—' : String(value).padStart(2, '0')}</span></div>
      <div className="mt-2 text-[11px] text-muted-foreground">{detail}</div>{index === 1 && value > 0 && <motion.span layoutId="active-metric" className="absolute inset-x-5 bottom-0 h-0.5 bg-live" />}
    </div>)}</div></Card>
    {query.data?.error && <div className="mb-5 flex gap-3 rounded-[3px] border border-red-500/20 bg-red-500/5 p-4 text-sm text-danger"><AlertTriangle className="mt-0.5 size-4 shrink-0" /><div><strong className="font-medium">执行器报告了错误</strong><p className="mt-1 text-xs leading-5">{query.data.error}</p></div></div>}
    <div className="mb-4 flex items-end justify-between"><div><div className="mb-1 text-[11px] font-medium text-primary">执行队列</div><h2 className="text-base font-semibold tracking-tight">批次队列</h2><p className="mt-1 text-xs text-muted-foreground">串行或受控并行执行，任务状态与最近提交实时汇总</p></div>
      <Button variant="ghost" size="sm" onClick={() => void query.refetch()}><RotateCw className="size-3.5" />刷新</Button></div>
    {query.isError ? <Card><EmptyState icon={AlertTriangle} title="暂时无法读取批次" description={(query.error as Error).message} action={<Button variant="secondary" onClick={() => void query.refetch()}>重新连接</Button>} /></Card>
      : query.isLoading ? <div className="space-y-3">{[1, 2, 3].map(i => <div key={i} className="skeleton h-[98px] rounded-card border bg-card" />)}</div>
      : batches.length === 0 ? <EmptyWorkspaceGuide />
      : <div className="space-y-3">{batches.map(batch => <BatchCard key={batch.id} batch={batch} busy={query.data?.busy ?? false} defaultOpen={batch === batches[0]} />)}</div>}
  </>;
}
