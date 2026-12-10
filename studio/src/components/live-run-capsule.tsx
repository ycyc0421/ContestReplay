import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, ArrowRight, ArrowUpRight, Check, ChevronDown, Clock, RefreshCw } from 'lucide-react';
import type { BatchesResponse, StudioJob } from '@studio-api';
import { studioApi } from '@/lib/api';
import { cn, formatDuration, formatNumber } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export const LIVE_POLL_INTERVAL_MS = 5_000;
export const IDLE_POLL_INTERVAL_MS = 30_000;
export const RECENT_COMPLETION_WINDOW_MS = 30 * 60_000;
export const RECENT_EXPIRY_TICK_MS = 30_000;

export interface CapsuleRunItem {
  batchId: string;
  batchCreatedAt: string;
  finishedAtMs: number;
  job: StudioJob;
}

export interface CapsuleSummary {
  mode: 'running' | 'queued' | 'recent_completed' | 'idle';
  activeRuns: CapsuleRunItem[];
  queuedRuns: CapsuleRunItem[];
  recentCompleted: CapsuleRunItem[];
  primaryCue: string;
}

export function formatLiveRunCue(job: StudioJob): string {
  const agent = job.agent_name?.trim() || job.agent_id;
  if (job.live_summary) {
    const ls = job.live_summary;
    const progress = `${ls.solved_count}/${ls.problem_count} AC`;
    if (ls.last_submission) {
      const sub = ls.last_submission;
      const time = formatDuration(sub.elapsed_ms, true);
      return `${agent} · ${progress} · ${sub.problem_id} ${sub.verdict} ${time}`;
    }
    return `${agent} · ${progress} · 剩 ${formatDuration(ls.remaining_ms, true)}`;
  }
  const contest = job.contest_title?.trim() || job.contest_id;
  return `${agent} · ${contest}`;
}

export function formatCompletedRunCue(job: StudioJob): string {
  const agent = job.agent_name?.trim() || job.agent_id;
  if (job.final_summary) {
    return `${job.final_summary.solved_count}/${job.final_summary.total_problems} AC · ${agent}`;
  }
  const contest = job.contest_title?.trim() || job.contest_id;
  return `${agent} · ${contest}`;
}

export function summarizeLiveRuns(data: BatchesResponse | undefined, now = Date.now()): CapsuleSummary {
  const activeRuns: CapsuleRunItem[] = [];
  const queuedRuns: CapsuleRunItem[] = [];
  const recentCompleted: CapsuleRunItem[] = [];

  for (const batch of data?.batches ?? []) {
    const batchStartMs = Date.parse(batch.created_at);
    const concurrency = Math.max(1, batch.concurrency ?? 1);
    const batchDurationSum = batch.jobs.reduce(
      (sum, item) => sum + (item.final_summary?.duration_ms ?? item.final_summary?.elapsed_ms ?? 0),
      0,
    );
    const avgWallMs = Math.round(batchDurationSum / concurrency);

    for (const job of batch.jobs) {
      if (job.status === 'running') {
        activeRuns.push({
          batchId: batch.id,
          batchCreatedAt: batch.created_at,
          finishedAtMs: Number.isFinite(batchStartMs) ? batchStartMs : now,
          job,
        });
      } else if (job.status === 'queued') {
        queuedRuns.push({
          batchId: batch.id,
          batchCreatedAt: batch.created_at,
          finishedAtMs: Number.isFinite(batchStartMs) ? batchStartMs : now,
          job,
        });
      } else if (job.status === 'completed') {
        const explicitFinishedMs = job.finished_at ? Date.parse(job.finished_at) : NaN;
        let finishedMs: number;
        if (Number.isFinite(explicitFinishedMs)) {
          finishedMs = explicitFinishedMs <= now + 5 * 60_000 ? explicitFinishedMs : NaN;
        } else {
          const jobDuration = job.final_summary?.duration_ms ?? job.final_summary?.elapsed_ms ?? 0;
          const rawFinishedMs = Number.isFinite(batchStartMs)
            ? batchStartMs + Math.max(jobDuration, avgWallMs)
            : NaN;
          finishedMs =
            Number.isFinite(batchStartMs) &&
            batchStartMs <= now + 5 * 60_000 &&
            Number.isFinite(rawFinishedMs)
              ? Math.min(now, rawFinishedMs)
              : NaN;
        }
        if (Number.isFinite(finishedMs) && now - finishedMs <= RECENT_COMPLETION_WINDOW_MS) {
          recentCompleted.push({
            batchId: batch.id,
            batchCreatedAt: batch.created_at,
            finishedAtMs: finishedMs,
            job,
          });
        }
      }
    }
  }

  activeRuns.sort((a, b) => {
    const aSub = a.job.live_summary?.last_submission?.elapsed_ms ?? -1;
    const bSub = b.job.live_summary?.last_submission?.elapsed_ms ?? -1;
    if (aSub !== bSub) return bSub - aSub;
    const aLive = a.job.live_summary ? 1 : 0;
    const bLive = b.job.live_summary ? 1 : 0;
    return bLive - aLive;
  });

  recentCompleted.sort((a, b) => b.finishedAtMs - a.finishedAtMs);

  if (activeRuns.length > 0) {
    return {
      mode: 'running',
      activeRuns,
      queuedRuns,
      recentCompleted,
      primaryCue: formatLiveRunCue(activeRuns[0]!.job),
    };
  }
  if (queuedRuns.length > 0) {
    const first = queuedRuns[0]!.job;
    return {
      mode: 'queued',
      activeRuns,
      queuedRuns,
      recentCompleted,
      primaryCue: `${first.agent_name?.trim() || first.agent_id} · ${first.contest_title?.trim() || first.contest_id}`,
    };
  }
  if (recentCompleted.length > 0) {
    return {
      mode: 'recent_completed',
      activeRuns,
      queuedRuns,
      recentCompleted,
      primaryCue: formatCompletedRunCue(recentCompleted[0]!.job),
    };
  }
  return {
    mode: 'idle',
    activeRuns,
    queuedRuns,
    recentCompleted,
    primaryCue: '',
  };
}

export function getBatchesPollInterval(
  data: BatchesResponse | undefined,
  status?: 'pending' | 'error' | 'success',
): number {
  if (status === 'error') return IDLE_POLL_INTERVAL_MS;
  const hasActive = Boolean(
    data?.busy ||
    data?.batches.some(batch => batch.jobs.some(job => job.status === 'running' || job.status === 'queued')),
  );
  return hasActive ? LIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;
}

function RunRow({
  item,
  kind,
  onSelect,
}: {
  item: CapsuleRunItem;
  kind: 'running' | 'queued' | 'completed';
  onSelect: () => void;
}) {
  const { job } = item;
  const agent = job.agent_name?.trim() || job.agent_id;
  const contest = job.contest_title?.trim() || job.contest_id;

  const content = (
    <>
      <span className="mt-1.5 shrink-0">
        {kind === 'running' ? (
          <span className="relative flex size-2">
            <span className="absolute inset-0 rounded-full bg-live animate-live-ring" />
            <span className="relative block size-2 rounded-full bg-live" />
          </span>
        ) : kind === 'completed' ? (
          <Check className="size-3.5 -mt-0.5 text-primary" strokeWidth={2.4} />
        ) : (
          <Clock className="size-3.5 -mt-0.5 text-muted-foreground" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-foreground">{agent}</span>
          {kind === 'running' && job.live_summary && (
            <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-foreground">
              {job.live_summary.solved_count}/{job.live_summary.problem_count} AC
            </span>
          )}
          {kind === 'completed' && job.final_summary && (
            <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-foreground">
              {job.final_summary.solved_count}/{job.final_summary.total_problems} AC
            </span>
          )}
        </span>
        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{contest}</span>
        {kind === 'running' && job.live_summary && (
          <span className="mt-1 block truncate font-mono text-[10px] tabular-nums text-ink-secondary">
            {job.live_summary.last_submission
              ? `最近 ${job.live_summary.last_submission.problem_id} · ${job.live_summary.last_submission.verdict} (${formatDuration(job.live_summary.last_submission.elapsed_ms, true)}) · `
              : ''}
            {formatNumber(job.live_summary.score)}/{formatNumber(job.live_summary.max_score)} 分 · 剩 {formatDuration(job.live_summary.remaining_ms, true)}
          </span>
        )}
        {kind === 'completed' && job.final_summary && (
          <span className="mt-1 block truncate font-mono text-[10px] tabular-nums text-ink-secondary">
            用时 {formatDuration(job.final_summary.duration_ms || job.final_summary.elapsed_ms, true)} · {job.final_summary.scoring_mode.toUpperCase()}
            {job.final_summary.raw_max_score > 0
              ? ` · ${formatNumber(job.final_summary.raw_score)}/${formatNumber(job.final_summary.raw_max_score)} 分`
              : ''}
          </span>
        )}
        {kind === 'queued' && (
          <span className="mt-1 block font-mono text-[10px] text-muted-foreground">等待队列调度</span>
        )}
      </span>
      {job.run_id && (
        <ArrowUpRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:-translate-y-0.5 group-hover/row:text-foreground" />
      )}
    </>
  );

  if (job.run_id) {
    return (
      <Link
        to="/runs/$runId"
        params={{ runId: job.run_id }}
        onClick={onSelect}
        className="group/row flex items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-selected/65 focus-visible:bg-surface-selected/65"
      >
        {content}
      </Link>
    );
  }

  return (
    <div className="flex items-start gap-2.5 px-3.5 py-2.5 text-left">
      {content}
    </div>
  );
}

export function LiveRunCapsule({ now }: { now?: number }) {
  const [open, setOpen] = useState(false);
  const [wallNow, setWallNow] = useState(() => now ?? Date.now());

  const query = useQuery({
    queryKey: queryKeys.batches,
    queryFn: studioApi.batches,
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: q => getBatchesPollInterval(q.state.data, q.state.status),
  });

  useEffect(() => {
    if (now !== undefined || !query.dataUpdatedAt) return;
    setWallNow(Date.now());
  }, [now, query.dataUpdatedAt]);

  const effectiveNow = now ?? wallNow;

  const summary = useMemo(
    () => summarizeLiveRuns(query.data, effectiveNow),
    [query.data, effectiveNow],
  );

  // Lightweight wall-clock tick ONLY while a 30-min recent-finished window is active,
  // ensuring expiry even when TanStack Query structuralSharing keeps identical data references.
  const hasRecentWindow = now === undefined && summary.recentCompleted.length > 0;
  useEffect(() => {
    if (!hasRecentWindow) return;
    const timer = window.setInterval(() => {
      setWallNow(Date.now());
    }, RECENT_EXPIRY_TICK_MS);
    return () => window.clearInterval(timer);
  }, [hasRecentWindow]);

  const isDegraded = query.isError;
  const errorMessage = query.error instanceof Error ? query.error.message : '无法连接本地 Studio 服务';

  if (summary.mode === 'idle' && !isDegraded) {
    return (
      <span
        data-testid="live-run-capsule-idle"
        className="hidden items-center gap-1.5 px-2 py-1 text-[11px] text-muted-foreground/75 sm:inline-flex"
      >
        <span className="size-1.5 rounded-full bg-muted-foreground/40" aria-hidden="true" />
        <span>队列空闲</span>
      </span>
    );
  }

  const isRunning = summary.mode === 'running';
  const isQueued = summary.mode === 'queued';
  const isDegradedOnly = summary.mode === 'idle' && isDegraded;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="live-run-capsule-trigger"
          data-capsule-mode={isDegradedOnly ? 'degraded' : summary.mode}
          data-degraded={isDegraded ? 'true' : 'false'}
          aria-label={
            isDegradedOnly
              ? '实时状态同步异常，点击查看并重试'
              : isRunning
                ? `${summary.activeRuns.length} 场运行中，查看实时评测状态`
                : isQueued
                  ? `${summary.queuedRuns.length} 场排队中，查看队列状态`
                  : '最近有评测完赛，查看结果'
          }
          className={cn(
            'group inline-flex h-8 max-w-[calc(100vw-8rem)] items-center gap-2 rounded-[3px] border px-2.5 text-xs transition-colors',
            isDegradedOnly
              ? 'border-warning/40 bg-surface text-muted-foreground hover:bg-surface-subtle hover:text-foreground'
              : isRunning
                ? 'border-live/35 bg-surface text-foreground hover:bg-surface-subtle'
                : isQueued
                  ? 'border-border bg-surface text-foreground hover:bg-surface-subtle'
                  : 'border-primary/25 bg-surface text-foreground hover:bg-surface-subtle',
          )}
        >
          {isDegradedOnly ? (
            <>
              <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span className="shrink-0 font-medium text-foreground">状态同步中断</span>
            </>
          ) : isRunning ? (
            <>
              <span className="relative flex size-2 shrink-0" aria-hidden="true">
                <span className="absolute inset-0 rounded-full bg-live animate-live-ring" />
                <span className="relative block size-2 rounded-full bg-live" />
              </span>
              <span className="shrink-0 font-medium tabular-nums">
                {summary.activeRuns.length} 场运行中
              </span>
            </>
          ) : isQueued ? (
            <>
              <Clock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="shrink-0 font-medium tabular-nums">
                {summary.queuedRuns.length} 场排队中
              </span>
            </>
          ) : (
            <>
              <Check className="size-3.5 shrink-0 text-primary" strokeWidth={2.4} aria-hidden="true" />
              <span className="shrink-0 font-medium">刚完赛</span>
            </>
          )}

          {!isDegradedOnly && summary.primaryCue && (
            <>
              <span className="hidden text-border sm:inline" aria-hidden="true">·</span>
              <span className="hidden max-w-[220px] truncate font-mono text-[11px] tabular-nums text-ink-secondary sm:inline xl:max-w-[340px]">
                {summary.primaryCue}
              </span>
            </>
          )}

          {!isDegradedOnly && isDegraded && (
            <AlertTriangle className="size-3 shrink-0 text-warning" aria-label="同步中断" />
          )}

          {summary.mode === 'recent_completed' && !isDegraded && (
            <span className="hidden shrink-0 items-center gap-0.5 text-[11px] font-medium text-primary md:inline-flex">
              查看结果
              <ArrowRight className="size-3" aria-hidden="true" />
            </span>
          )}

          <ChevronDown
            className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-180"
            aria-hidden="true"
          />
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[380px] max-w-[calc(100vw-2rem)] overflow-hidden bg-surface p-0"
      >
        <div className="flex items-center justify-between border-b border-border-subtle bg-surface-subtle px-3.5 py-2.5">
          <span className="text-xs font-semibold text-foreground">
            {isDegradedOnly ? '实时状态暂不可用' : isRunning ? '实时评测动态' : isQueued ? '等待执行队列' : '近期完赛动态'}
          </span>
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {isDegradedOnly
              ? '已降频至 30s'
              : isRunning
                ? `${summary.activeRuns.length} 运行${summary.queuedRuns.length > 0 ? ` · ${summary.queuedRuns.length} 排队` : ''}`
                : isQueued
                  ? `${summary.queuedRuns.length} 排队`
                  : `${summary.recentCompleted.length} 场完赛`}
          </span>
        </div>

        {isDegraded && (
          <div
            data-testid="live-run-capsule-degraded"
            className="flex items-center justify-between gap-2.5 border-b border-border-subtle bg-warning/8 px-3.5 py-2 text-[11px]"
          >
            <div className="min-w-0">
              <div className="font-medium text-foreground">
                {isDegradedOnly ? '无法获取批次状态' : '实时状态同步中断（已降频至 30s）'}
              </div>
              <div className="mt-0.5 truncate text-[10px] text-muted-foreground" title={errorMessage}>
                {errorMessage}
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 shrink-0 px-2.5 text-[11px]"
              loading={query.isFetching}
              onClick={() => void query.refetch()}
            >
              <RefreshCw className="size-3" />重试
            </Button>
          </div>
        )}

        <div className="scrollbar-thin max-h-[380px] overflow-y-auto">
          {summary.activeRuns.length > 0 && (
            <div className="divide-y divide-border-subtle">
              {summary.activeRuns.map((item, idx) => (
                <RunRow
                  key={item.job.run_id ?? `${item.batchId}-run-${idx}`}
                  item={item}
                  kind="running"
                  onSelect={() => setOpen(false)}
                />
              ))}
            </div>
          )}

          {summary.queuedRuns.length > 0 && (
            <div className={cn(summary.activeRuns.length > 0 && 'border-t border-border-subtle')}>
              {summary.activeRuns.length > 0 && (
                <div className="bg-surface-subtle/60 px-3.5 py-1.5 text-[10px] font-medium text-muted-foreground">
                  排队中 ({summary.queuedRuns.length})
                </div>
              )}
              <div className="divide-y divide-border-subtle">
                {summary.queuedRuns.slice(0, 3).map((item, idx) => (
                  <RunRow
                    key={item.job.run_id ?? `${item.batchId}-queued-${idx}`}
                    item={item}
                    kind="queued"
                    onSelect={() => setOpen(false)}
                  />
                ))}
              </div>
              {summary.queuedRuns.length > 3 && (
                <div className="border-t border-border-subtle px-3.5 py-1.5 text-[10px] text-muted-foreground">
                  另有 {summary.queuedRuns.length - 3} 个任务排队中
                </div>
              )}
            </div>
          )}

          {summary.recentCompleted.length > 0 && (
            <div className={cn((summary.activeRuns.length > 0 || summary.queuedRuns.length > 0) && 'border-t border-border-subtle')}>
              {(summary.activeRuns.length > 0 || summary.queuedRuns.length > 0) && (
                <div className="bg-surface-subtle/60 px-3.5 py-1.5 text-[10px] font-medium text-muted-foreground">
                  最近完赛
                </div>
              )}
              <div className="divide-y divide-border-subtle">
                {summary.recentCompleted.slice(0, 4).map((item, idx) => (
                  <RunRow
                    key={item.job.run_id ?? `${item.batchId}-done-${idx}`}
                    item={item}
                    kind="completed"
                    onSelect={() => setOpen(false)}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border-subtle bg-surface-subtle/60 px-3.5 py-2 text-[11px]">
          <Link
            to="/"
            onClick={() => setOpen(false)}
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            运行总览
          </Link>
          <Link
            to="/results"
            onClick={() => setOpen(false)}
            className="inline-flex items-center gap-1 font-medium text-primary transition-colors hover:underline"
          >
            查看结果分析
            <ArrowRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
