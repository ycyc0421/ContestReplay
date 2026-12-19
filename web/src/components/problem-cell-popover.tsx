import * as PopoverPrimitive from '@radix-ui/react-popover';
import type { ScoringMode } from '@web/lib/results-schema';
import type { ProblemScoreBreakdown } from '@web/lib/scoring';
import { cn, formatNumber } from '@web/lib/utils';

function formatElapsedClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const hhmm = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return seconds > 0 ? `${hhmm}:${String(seconds).padStart(2, '0')}` : hhmm;
}

export interface ProblemCellPopoverProps {
  entrantLabel: string;
  agentId: string;
  problemId: string;
  mode: ScoringMode;
  breakdown?: ProblemScoreBreakdown;
  isFirstBlood: boolean;
}

export function ProblemCellPopover({
  entrantLabel,
  agentId,
  problemId,
  mode,
  breakdown,
  isFirstBlood,
}: ProblemCellPopoverProps) {
  if (!breakdown || breakdown.total_attempts === 0) {
    return (
      <div className="pbox pbox-empty text-[12px] select-none" aria-label={`题 ${problemId} 未尝试`}>
        ·
      </div>
    );
  }

  const isIoi = mode === 'ioi';
  const isCf = mode === 'cf';
  const isFullIoi =
    isIoi &&
    (breakdown.solved ||
      (breakdown.max_points !== undefined && breakdown.max_points > 0 && breakdown.points >= breakdown.max_points));
  const isPartialIoi = isIoi && !isFullIoi && breakdown.points > 0;
  const isSolvedVisual = isIoi ? isFullIoi : breakdown.solved;

  let boxClass = 'pbox-wa';
  if (isSolvedVisual) {
    boxClass = isFirstBlood ? 'pbox-fb' : 'pbox-ac';
  } else if (isPartialIoi) {
    boxClass = 'pbox-partial';
  }

  // Top & bottom compact cell lines
  let topText = '';
  let subText = '';
  if (isIoi) {
    topText = formatNumber(breakdown.points);
    if (isFullIoi) {
      const m = breakdown.first_ac_minute ?? (breakdown.best_score_ms !== undefined ? Math.floor(breakdown.best_score_ms / 60_000) : 0);
      subText = `${m}m`;
    } else if (isPartialIoi) {
      subText = `${breakdown.total_attempts}次`;
    } else {
      subText = breakdown.last_verdict ?? 'WA';
    }
  } else if (isCf) {
    if (breakdown.solved) {
      topText = formatNumber(breakdown.points);
      const tries = breakdown.attempts_before_ac > 0 ? `+${breakdown.attempts_before_ac}·` : '';
      subText = `${tries}${breakdown.first_ac_minute ?? 0}m`;
    } else {
      topText = `-${breakdown.attempts_before_ac || breakdown.total_attempts}`;
      subText = breakdown.last_verdict ?? 'WA';
    }
  } else {
    // ICPC & last_ac
    if (breakdown.solved) {
      topText = breakdown.attempts_before_ac > 0 ? `+${breakdown.attempts_before_ac}` : '+';
      subText = String(breakdown.first_ac_minute ?? 0);
    } else {
      topText = `-${breakdown.attempts_before_ac || breakdown.total_attempts}`;
      subText = breakdown.last_verdict ?? 'WA';
    }
  }

  // Popover status badge
  let badgeText = '';
  let badgeStyle = 'border-[var(--xcpc-wa-border)] bg-[var(--xcpc-wa-bg)] text-[var(--xcpc-wa-ink)]';
  if (isSolvedVisual) {
    badgeStyle = isFirstBlood
      ? 'border-[var(--xcpc-fb-border)] bg-[var(--xcpc-fb-bg)] text-[var(--xcpc-fb-ink)]'
      : 'border-[var(--xcpc-ac-border)] bg-[var(--xcpc-ac-bg)] text-[var(--xcpc-ac-ink)]';
    if (isIoi) {
      badgeText = isFirstBlood
        ? `一血 · ${formatNumber(breakdown.points)} 分`
        : `满分 · ${formatNumber(breakdown.points)} / ${formatNumber(breakdown.max_points ?? breakdown.points)}`;
    } else if (isCf) {
      badgeText = isFirstBlood
        ? `一血 · ${formatNumber(breakdown.points)} 分`
        : `AC · ${formatNumber(breakdown.points)} 分`;
    } else {
      badgeText = isFirstBlood
        ? `一血 · ${breakdown.penalty_minutes ?? breakdown.first_ac_minute ?? 0} min`
        : `AC · ${breakdown.penalty_minutes ?? breakdown.first_ac_minute ?? 0} min`;
    }
  } else if (isPartialIoi) {
    badgeStyle = 'border-[var(--xcpc-partial-border)] bg-[var(--xcpc-partial-bg)] text-[var(--xcpc-partial-ink)]';
    badgeText = `IOI · ${formatNumber(breakdown.points)} / ${formatNumber(breakdown.max_points ?? 100)}`;
  } else {
    badgeText = `未过 · ${breakdown.total_attempts} 次提交`;
  }

  // Explicit formula strip
  let formulaLeft = '';
  let formulaRight = '';
  if (mode === 'icpc') {
    if (breakdown.solved) {
      const m = breakdown.first_ac_minute ?? 0;
      const w = breakdown.attempts_before_ac;
      const total = breakdown.penalty_minutes ?? m + w * 20;
      formulaLeft = `${m} min + ${w} × 20 min`;
      formulaRight = `= ${total} min`;
    } else {
      formulaLeft = `未通过 · ${breakdown.attempts_before_ac} 次计罚错交`;
      formulaRight = '不计入总罚时';
    }
  } else if (mode === 'cf') {
    if (breakdown.solved && breakdown.cf_base_points !== undefined) {
      const m = breakdown.first_ac_minute ?? 0;
      const w = breakdown.attempts_before_ac;
      const ded = breakdown.cf_wrong_deduction ?? 50;
      formulaLeft = `${breakdown.cf_base_points} × (1 - ${m}/250)${w > 0 ? ` - ${w} × ${ded}` : ''}`;
      formulaRight = `= ${formatNumber(breakdown.points)} 分`;
    } else if (breakdown.solved) {
      formulaLeft = `首次 AC ${breakdown.first_ac_minute ?? 0} min`;
      formulaRight = '缺少题目满分权重';
    } else {
      formulaLeft = `未通过 · ${breakdown.total_attempts} 次尝试`;
      formulaRight = '0 分';
    }
  } else if (mode === 'ioi') {
    formulaLeft = breakdown.best_score_ms !== undefined
      ? `历史最高子任务分（${formatElapsedClock(breakdown.best_score_ms)} 达成）`
      : '各次提交最高子任务分';
    formulaRight = `${formatNumber(breakdown.points)} / ${formatNumber(breakdown.max_points ?? 100)}`;
  } else {
    formulaLeft = breakdown.solved ? `首次通过于 ${breakdown.first_ac_minute ?? 0} min` : '未通过';
    formulaRight = `${formatNumber(breakdown.points)} 分`;
  }

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          data-testid={`pcell-${agentId}-${problemId}`}
          data-cell-state={isFirstBlood && isSolvedVisual ? 'fb' : isSolvedVisual ? 'ac' : isPartialIoi ? 'partial' : 'wa'}
          aria-label={`${entrantLabel} 题 ${problemId}：${badgeText}`}
          className={cn('pbox', boxClass)}
        >
          <span className="text-[12px] font-bold leading-tight">{topText}</span>
          <span className="pbox-sub text-[10px] font-medium leading-tight">{subText}</span>
        </button>
      </PopoverPrimitive.Trigger>

      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="bottom"
          align="center"
          sideOffset={6}
          collisionPadding={12}
          data-testid="problem-breakdown-popover"
          className="z-50 w-[328px] max-w-[calc(100vw-24px)] rounded-[4px] border border-border bg-card p-3 text-card-foreground shadow-[0_14px_32px_rgba(20,21,23,0.18),0_2px_6px_rgba(20,21,23,0.08)] data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
            <div className="min-w-0 truncate text-[13px] font-bold text-foreground">
              {entrantLabel} · 题 {problemId}
            </div>
            <span className={cn('shrink-0 rounded-[2px] border px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums', badgeStyle)}>
              {badgeText}
            </span>
          </div>

          {/* Formula strip */}
          <div className="mt-2 flex items-center justify-between gap-2 rounded-[2px] border border-border-subtle bg-surface-subtle px-2.5 py-1.5 font-mono text-[11.5px] tabular-nums text-foreground">
            <span className="truncate">{formulaLeft}</span>
            <span className="shrink-0 font-semibold">{formulaRight}</span>
          </div>

          {breakdown.non_penalized_before_ac > 0 && (
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              注：含 {breakdown.non_penalized_before_ac} 次 CE / 无效提交，按赛规不计罚时。
            </p>
          )}

          {/* Chronological submission list */}
          <div className="mt-2.5 max-h-48 space-y-1.5 overflow-y-auto scrollbar-thin">
            {breakdown.submissions.map(item => (
              <div
                key={`${item.submission.id}-${item.index}`}
                className="grid grid-cols-[24px_54px_46px_52px_1fr] items-center gap-1.5 font-mono text-[11.5px] tabular-nums text-ink-secondary"
              >
                <span className="text-muted-foreground">#{item.index}</span>
                <span>{formatElapsedClock(item.submission.elapsed_ms)}</span>
                <span
                  className={cn(
                    'font-bold',
                    item.is_accepted
                      ? 'text-[var(--xcpc-ac-ink)]'
                      : item.is_non_penalized
                        ? 'text-muted-foreground'
                        : 'text-[var(--xcpc-wa-ink)]',
                  )}
                >
                  {item.short_verdict}
                </span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {item.submission.language ?? '—'}
                </span>
                <span className="text-right text-[11px] text-muted-foreground">{item.note}</span>
              </div>
            ))}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
