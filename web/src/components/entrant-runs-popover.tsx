import { useState, type ReactNode } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { Check, Copy } from 'lucide-react';
import { resolveNormalizedEnvironment, type ScoringMode } from '@web/lib/results-schema';
import type { EntrantConfigEntry, ScoredRun } from '@web/lib/leaderboard';
import { cn, formatDuration, formatNumber, formatTokens, shortId } from '@web/lib/utils';
import { VendorIcon } from './vendor-icon';

function formatRunCompactScore(run: ScoredRun, mode: ScoringMode): string {
  if (run.scoring.scoring_unavailable) {
    return `原始 ${formatNumber(run.scoring.raw_score)}`;
  }
  if (mode === 'icpc') {
    return `${run.scoring.solved} 题 · ${run.scoring.penalty_minutes ?? run.scoring.secondary} min`;
  }
  if (mode === 'ioi') {
    return `${formatNumber(run.scoring.primary)} 分 · ${formatDuration(run.scoring.tie_break_ms, true)}`;
  }
  return `${formatNumber(run.scoring.primary)} 分 · ${run.scoring.solved} AC`;
}

export interface EntrantRunsPopoverProps {
  config: EntrantConfigEntry;
  activeRun: ScoredRun;
  activeRunIndex: number;
  mode: ScoringMode;
  onSelectRun: (runId: string) => void;
  trigger: ReactNode;
}

export function EntrantRunsPopover({
  config,
  activeRun,
  activeRunIndex,
  mode,
  onSelectRun,
  trigger,
}: EntrantRunsPopoverProps) {
  const [copied, setCopied] = useState(false);
  const res = activeRun.result;
  const environment = resolveNormalizedEnvironment(res);
  const t = res.telemetry;
  const totalTok = t ? (t.total_input_tokens ?? 0) + (t.total_output_tokens ?? 0) : 0;

  const copyRevision = async () => {
    try {
      await navigator.clipboard.writeText(res.agent_revision);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
  };

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          data-testid={`entrant-runs-popover-${res.agent_id}`}
          className="z-50 w-[356px] max-w-[calc(100vw-24px)] rounded-[4px] border border-border bg-card p-3 text-card-foreground shadow-[0_14px_32px_rgba(20,21,23,0.18),0_2px_6px_rgba(20,21,23,0.08)] data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out"
        >
          {/* Identity header */}
          <div className="flex items-start gap-2.5 border-b border-border-subtle pb-2.5">
            <VendorIcon
              vendor={res.model.vendor}
              requested={res.model.requested}
              familyKey={res.modelFamily.key}
              size="md"
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-bold text-foreground">{res.agent_name}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                <span>{res.model.requested}</span>
                <span>·</span>
                <span>{res.harness.kind} {res.harness.version}</span>
              </div>
            </div>
          </div>

          {/* Repeat runs selector (Layer 1 — Best Run default) */}
          {config.runs.length > 1 && (
            <div className="mt-2.5 border-b border-border-subtle pb-2.5">
              <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
                <span className="font-semibold text-foreground">
                  同配置重复运行（共 {config.runs.length} 局）
                </span>
                <span className="font-mono text-[10.5px] text-muted-foreground">默认展示最佳局</span>
              </div>
              <div className="space-y-1" role="radiogroup" aria-label="选择展示的重复运行">
                {config.runs.map((run, idx) => {
                  const selected = idx === activeRunIndex;
                  return (
                    <button
                      key={run.result.run_id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`select-repeat-run-${res.agent_id}-${idx + 1}`}
                      onClick={() => onSelectRun(run.result.run_id)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-[2px] border px-2 py-1.5 text-left font-mono text-[11px] tabular-nums transition-colors',
                        selected
                          ? 'border-primary bg-surface-selected font-semibold text-foreground'
                          : 'border-border-subtle bg-surface-subtle text-ink-secondary hover:border-border hover:text-foreground',
                      )}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className={cn(
                            'inline-flex size-3.5 items-center justify-center rounded-full border',
                            selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card',
                          )}
                        >
                          {selected && <Check className="size-2.5" strokeWidth={2.5} />}
                        </span>
                        <span>{idx === 0 ? 'Run #1 最佳' : `Run #${idx + 1}`}</span>
                      </span>
                      <span>{formatRunCompactScore(run, mode)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Telemetry grid for currently displayed run */}
          <div className="mt-2.5 space-y-2">
            <div className="text-[11.5px] font-semibold text-foreground">
              当前局遥测与配置修订
              {config.runs.length > 1 && (
                <span className="ml-1.5 font-mono text-[10.5px] font-normal text-muted-foreground">
                  (Run #{activeRunIndex + 1})
                </span>
              )}
            </div>

            {t ? (
              <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] tabular-nums">
                <div className="rounded-[2px] border border-border-subtle bg-surface-subtle px-2 py-1.5">
                  <div className="text-[10px] text-muted-foreground">总挂钟耗时</div>
                  <div className="mt-0.5 font-semibold text-foreground">
                    {t.wall_ms !== undefined ? formatDuration(t.wall_ms, true) : '—'}
                  </div>
                </div>
                <div className="rounded-[2px] border border-border-subtle bg-surface-subtle px-2 py-1.5">
                  <div className="text-[10px] text-muted-foreground">模型等待 / 轮次</div>
                  <div className="mt-0.5 font-semibold text-foreground">
                    {formatDuration(t.model_wait_ms, true)} · {t.model_turns} 轮
                  </div>
                </div>
                <div className="col-span-2 flex items-center justify-between rounded-[2px] border border-border-subtle bg-surface-subtle px-2 py-1.5">
                  <span className="text-[10px] text-muted-foreground">Token 消耗</span>
                  <span className="font-semibold text-foreground">
                    {totalTok > 0
                      ? `${formatTokens(totalTok)} (入 ${formatTokens(t.total_input_tokens ?? 0)} / 出 ${formatTokens(t.total_output_tokens ?? 0)})`
                      : '未记录'}
                  </span>
                </div>
              </div>
            ) : (
              <div className="rounded-[2px] border border-border-subtle bg-surface-subtle px-2.5 py-1.5 text-[11px] text-muted-foreground">
                该运行未记录遥测耗时。
              </div>
            )}

            {/* Config metadata & revision */}
            <dl className="space-y-1 pt-1 font-mono text-[10.5px] text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <dt>effort / speed</dt>
                <dd className="text-foreground">
                  {res.model.reasoning_effort ?? 'default'} · {res.model.speed_tier}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-2">
                <dt>执行环境</dt>
                <dd className="min-w-0 break-all text-right text-foreground">
                  {environment.backend} / {environment.abi_profile} / {environment.topology}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt>run_id</dt>
                <dd className="text-foreground">{shortId(res.run_id, 13)}…</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt>agent_revision</dt>
                <dd className="flex items-center gap-1.5 text-foreground">
                  <span>{shortId(res.agent_revision, 12)}…</span>
                  <button
                    type="button"
                    onClick={() => void copyRevision()}
                    aria-label="复制完整 agent_revision"
                    className="inline-flex items-center gap-0.5 rounded-[2px] border border-border px-1.5 py-0.5 text-[10px] text-ink-secondary hover:border-primary hover:text-foreground"
                  >
                    <Copy className="size-2.5" />
                    <span>{copied ? '已复制' : '复制'}</span>
                  </button>
                </dd>
              </div>
            </dl>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
