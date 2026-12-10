import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ChevronDown, CircleStop, Download, ExternalLink, Play } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { toast } from 'sonner';
import type { BatchSummary, StudioJob } from '@studio-api';
import { studioApi } from '@/lib/api';
import { cn, formatDate, formatDuration, formatNumber, reasonLabel, shortId, type DisplayStatus } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Tooltip } from '@/components/ui/tooltip';
import { VirtualList } from '@/design-system/virtual-list';

export function computeBatchOverallStatus(jobs: readonly StudioJob[]): DisplayStatus {
  const completed = jobs.filter(j => j.status === 'completed').length;
  const voidCount = jobs.filter(j => j.status === 'void').length;
  const active = jobs.some(j => j.status === 'running');
  const queued = jobs.some(j => j.status === 'queued');
  const interrupted = jobs.some(j => j.status === 'interrupted');

  if (active) return 'running';
  if (queued) return 'queued';
  if (interrupted) return 'interrupted';
  if (jobs.length > 0 && completed === jobs.length) return 'completed';
  if (completed > 0 && voidCount > 0) return 'partial_void';
  if (completed > 0) return 'partial_cancelled';
  if (voidCount > 0) return 'void';
  return 'cancelled';
}

function JobDetailCell({ job }: { job: StudioJob }) {
  if (job.live_summary) {
    return (
      <div className="space-y-1">
        <div className="text-foreground">
          {job.live_summary.solved_count}/{job.live_summary.problem_count} 题通过 · {formatNumber(job.live_summary.score)}/{formatNumber(job.live_summary.max_score)} 分
        </div>
        <div className="font-mono text-[10px]">
          {job.live_summary.last_submission ? `最近 ${job.live_summary.last_submission.problem_id} · ${job.live_summary.last_submission.verdict} · ` : ''}
          剩余 {formatDuration(job.live_summary.remaining_ms, true)}
        </div>
      </div>
    );
  }
  if (job.final_summary) {
    const fs = job.final_summary;
    const elapsed = fs.duration_ms || fs.elapsed_ms;
    return (
      <div className="space-y-1">
        <div className="text-foreground">
          {fs.solved_count}/{fs.total_problems} 题通过
          {fs.raw_max_score > 0 ? ` · ${formatNumber(fs.raw_score)}/${formatNumber(fs.raw_max_score)} 分` : ''}
        </div>
        <div className="font-mono text-[10px]">
          用时 {formatDuration(elapsed, true)} · {fs.scoring_mode.toUpperCase()}
        </div>
      </div>
    );
  }
  return <>{reasonLabel(job.reason) ?? '—'}</>;
}

export function BatchCard({ batch, busy, defaultOpen = false }: { batch: BatchSummary; busy: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [confirmStop, setConfirmStop] = useState(false);
  const reduced = useReducedMotion();
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.batches });
  const stop = useMutation({ mutationFn: () => studioApi.stopBatch(batch.id), onSuccess: () => { toast.success('已请求停止整个批次'); setConfirmStop(false); void refresh(); }, onError: (e: Error) => toast.error(e.message) });
  const resume = useMutation({ mutationFn: () => studioApi.resumeBatch(batch.id), onSuccess: () => { toast.success('批次已继续'); void refresh(); }, onError: (e: Error) => toast.error(e.message) });

  const completed = batch.jobs.filter(j => j.status === 'completed').length;
  const voidCount = batch.jobs.filter(j => j.status === 'void').length;
  const active = batch.jobs.some(j => j.status === 'running');
  const queued = batch.jobs.some(j => j.status === 'queued');
  const overall = computeBatchOverallStatus(batch.jobs);

  const hasChunkBadge = Boolean(batch.chunk_total && batch.chunk_total > 1 && batch.chunk_index);

  const renderJobRow = (job: StudioJob, index: number) => {
    const title = job.contest_title?.trim() || job.contest_id;
    const showContestIdSub = Boolean(job.contest_title?.trim() && job.contest_title.trim() !== job.contest_id);
    return (
      <div className="grid gap-3 px-4 py-4 transition-colors hover:bg-surface-subtle/60 sm:px-5 md:grid-cols-[minmax(180px,1.2fr)_minmax(170px,1.1fr)_110px_minmax(190px,1fr)_36px] md:items-center md:gap-4">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{job.agent_name ?? job.agent_id}</div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge className="border-transparent bg-surface-subtle">{job.agent_revision.slice(0, 8)}</Badge>
            {job.speed_tier && <Badge className="border-transparent bg-surface-subtle">{job.speed_tier}</Badge>}
            {job.repeat_total && job.repeat_total > 1 && <Badge className="border-transparent bg-surface-subtle">{job.repeat_index}/{job.repeat_total}</Badge>}
            <span className="truncate text-[11px] text-muted-foreground">{job.harness}</span>
          </div>
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm">{title}</div>
          <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
            {showContestIdSub ? `${job.contest_id} · ` : ''}数据 v{job.data_version}
            {job.protocol_preset ? ` · ${job.protocol_preset}` : ''}
          </div>
        </div>
        <div><StatusBadge status={job.status} /></div>
        <div className="text-xs text-muted-foreground" title={reasonLabel(job.reason)}>
          <JobDetailCell job={job} />
        </div>
        <div className="md:text-right">
          {job.run_id && (
            <Tooltip content="查看运行详情">
              <Button asChild variant="ghost" size="icon" aria-label={`查看 ${job.agent_id} 的运行日志`}>
                <Link to="/runs/$runId" params={{ runId: job.run_id }}><ExternalLink className="size-4" /></Link>
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
    );
  };

  const jobRows = (
    <div className="border-t border-border-subtle">
      <div className="hidden grid-cols-[minmax(180px,1.2fr)_minmax(170px,1.1fr)_110px_minmax(190px,1fr)_36px] gap-4 bg-surface-subtle px-5 py-2.5 text-xs font-medium text-muted-foreground md:grid">
        <span>Agent / 修订</span><span>Contest</span><span>状态</span><span>详情</span><span />
      </div>
      <div className="bg-surface">
        <VirtualList
          items={batch.jobs}
          estimateSize={78}
          maxHeight={480}
          threshold={60}
          getKey={(job, index) => job.run_id ?? `${job.agent_revision}-${job.contest_id}-${index}`}
          renderItem={renderJobRow}
          listClassName="divide-y divide-border-subtle"
          itemLabel="个任务"
        />
      </div>
    </div>
  );

  return <Card className={cn('overflow-hidden bg-surface transition-[border-color,box-shadow] hover:border-muted-foreground/30', active && 'border-l-2 border-l-live')}>
    <div className="flex items-stretch">
      <button className="flex min-w-0 flex-1 items-center gap-3 px-4 py-4 text-left transition-colors hover:bg-surface-subtle/50 sm:gap-5 sm:px-5" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        <ChevronDown className={cn('size-4 text-muted-foreground transition-transform duration-150', open && 'rotate-180')} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono text-sm font-semibold tracking-tight">{shortId(batch.id)}</span>
            <StatusBadge status={overall} />
            {hasChunkBadge && (
              <Tooltip content={batch.chunk_group_id ? `分片组 ${batch.chunk_group_id}` : '自动分片批次'}>
                <Badge
                  data-testid="batch-chunk-badge"
                  className="border-border-subtle bg-surface-subtle font-mono text-[10px] tabular-nums text-foreground"
                >
                  分片 {batch.chunk_index}/{batch.chunk_total}
                </Badge>
              </Tooltip>
            )}
            {batch.concurrency && batch.concurrency > 1 && <Badge className="border-transparent bg-surface-subtle">{batch.concurrency} 路并行</Badge>}
          </div>
          <div className="mt-2 flex items-center gap-3">
            <div className="hidden w-28 sm:block">
              <Progress value={batch.jobs.length ? completed / batch.jobs.length * 100 : 0} label={`${completed} / ${batch.jobs.length} 有效完赛`} />
            </div>
            <span className="text-[11px] text-muted-foreground">
              {formatDate(batch.created_at)} · {batch.jobs.length} 个任务{voidCount > 0 ? ` · ${voidCount} 作废` : ''}
            </span>
          </div>
        </div>
        <div className="hidden text-right sm:block">
          <div className="font-mono text-sm font-medium tabular-nums">{completed}<span className="text-muted-foreground"> / {batch.jobs.length}</span></div>
          <div className="mt-1 text-[10px] text-muted-foreground">已完赛</div>
        </div>
      </button>
      <div className="flex shrink-0 items-center gap-0.5 border-l border-border-subtle px-2 sm:px-3">
        {queued && !busy && <Tooltip content="继续未启动任务"><Button size="icon" variant="ghost" aria-label="继续未启动任务" loading={resume.isPending} onClick={() => resume.mutate()}><Play className="size-4" /></Button></Tooltip>}
        {(queued || active) && <Tooltip content="停止整个批次"><Button size="icon" variant="ghost" aria-label="停止整个批次" onClick={() => setConfirmStop(true)}><CircleStop className="size-4" /></Button></Tooltip>}
        {completed > 0 && <Tooltip content="导出已完赛结果"><a className="rounded-[2px] p-2.5 text-muted-foreground transition hover:bg-muted hover:text-primary" href={`/api/batches/${encodeURIComponent(batch.id)}/results`} download aria-label="导出已完赛结果"><Download className="size-4" /></a></Tooltip>}
      </div>
    </div>
    {reduced ? (
      open ? jobRows : null
    ) : (
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: .18, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            {jobRows}
          </motion.div>
        )}
      </AnimatePresence>
    )}
    <ConfirmDialog open={confirmStop} onOpenChange={setConfirmStop} title="停止整个批次？" description="当前任务会收到停止请求，未启动的任务将标记为已停止。已上传到在线判题的提交无法撤回。" confirmLabel="停止批次" loading={stop.isPending} onConfirm={() => stop.mutate()} />
  </Card>;
}
