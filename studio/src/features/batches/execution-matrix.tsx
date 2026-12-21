import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Ban, Check, Info, Plus, X } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import type { CatalogAgent, CatalogContest, CoverageCell } from '@studio-api';
import { cn, formatCatalogIssue, formatNumber, judgeKindLabels } from '@/lib/utils';
import { cellKey } from '@/state/batch-composer.machine';
import { Badge } from '@/components/ui/badge';

export interface MatrixCellCompatibility {
  agent: string;
  contest: string;
  compatible: boolean;
  reason?: string;
}

export interface CellCoverageSummary {
  completedCount: number;
  voidCount: number;
  solvedCount?: number;
  totalProblems?: number;
  rawScore?: number;
  rawMaxScore?: number;
  bestScore?: number;
  maxScore?: number;
}

export interface ExecutionMatrixProps {
  agents: CatalogAgent[];
  contests: CatalogContest[];
  selectedCells: Set<string>;
  compatibility: Map<string, MatrixCellCompatibility>;
  coverageCells?: CoverageCell[];
  coverageStatus: 'loading' | 'ready' | 'error';
  repeats: number;
  isLoading: boolean;
  isRecalculating?: boolean;
  onToggleCell: (agentPath: string, contestPath: string) => void;
  onSetCellValue: (agentPath: string, contestPath: string, selected: boolean) => void;
  onToggleRow: (agentPath: string) => void;
  onToggleColumn: (contestPath: string) => void;
  onSelectAllCompatible: (compatibleKeys: string[]) => void;
  onSelectUncovered: (uncoveredKeys: string[]) => void;
  onInvertCompatible: (compatibleKeys: string[]) => void;
  onClearAll: () => void;
  onRemoveAgent?: (agentPath: string) => void;
  onRemoveContest?: (contestPath: string) => void;
  toolbarActions?: ReactNode;
}

export function formatContestDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = totalMinutes / 60;
  if (Number.isInteger(hours)) return `${hours}h`;
  return `${Number(hours.toFixed(1))}h`;
}

export function formatHoursSummary(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0h';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  const hours = ms / 3_600_000;
  return `${Number(hours.toFixed(1))}h`;
}

export const MATRIX_WINDOW_CELL_THRESHOLD = 500;
export const MATRIX_WINDOW_COL_THRESHOLD = 40;
export const MATRIX_COL_PAGE_SIZE = 24;
export const MATRIX_ROW_PAGE_SIZE = 25;

export function localizeCompatibilityReason(reason?: string): string {
  if (!reason) return '当前 Agent 与 Contest 不兼容';
  const stripped = reason.replace(/^Incompatible cell [^:]+:\s*/i, '').trim();
  if (/built-in Responses supports PDF and local answers only/i.test(stripped)) {
    return 'builtin-responses 仅支持本地答案（local）赛题，不支持远端 OJ 提交';
  }
  return formatCatalogIssue(stripped);
}

export function indexCoverageCells(
  coverageCells: readonly CoverageCell[] | undefined,
): Map<string, CoverageCell[]> {
  const index = new Map<string, CoverageCell[]>();
  if (!coverageCells?.length) return index;
  for (const cell of coverageCells) {
    const key = `${cell.agent_id}\0${cell.contest_id}\0${cell.data_version}`;
    const bucket = index.get(key);
    if (bucket) bucket.push(cell);
    else index.set(key, [cell]);
  }
  return index;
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

export function summarizeCellCoverage(
  agent: CatalogAgent,
  contest: CatalogContest,
  coverageCells: readonly CoverageCell[] | undefined,
): CellCoverageSummary {
  if (!coverageCells?.length) {
    return { completedCount: 0, voidCount: 0 };
  }
  let completedCount = 0;
  let voidCount = 0;
  let bestCell: CoverageCell | undefined;

  for (const cell of coverageCells) {
    if (cell.agent_id !== agent.id) continue;
    if (cell.contest_id !== contest.id) continue;
    if (cell.data_version !== contest.data_version) continue;
    if (contest.protocol_preset && cell.protocol_preset && cell.protocol_preset !== contest.protocol_preset) continue;
    if (!agentMatchesCoverageCell(agent, cell)) continue;
    if (contest.contest_revision && cell.contest_revision && cell.contest_revision !== contest.contest_revision) continue;

    completedCount += cell.completed_count;
    voidCount += cell.void_count;

    if (cell.completed_count > 0) {
      if (!bestCell) {
        bestCell = cell;
      } else {
        const candPrimary = cell.solved_count ?? cell.mode_primary ?? cell.best_score ?? -1;
        const bestPrimary = bestCell.solved_count ?? bestCell.mode_primary ?? bestCell.best_score ?? -1;
        const candRaw = cell.raw_score ?? cell.best_score ?? -1;
        const bestRaw = bestCell.raw_score ?? bestCell.best_score ?? -1;
        if (candPrimary > bestPrimary || (candPrimary === bestPrimary && candRaw > bestRaw)) {
          bestCell = cell;
        }
      }
    }
  }

  return {
    completedCount,
    voidCount,
    solvedCount: bestCell?.solved_count,
    totalProblems: bestCell?.total_problems,
    rawScore: bestCell?.raw_score,
    rawMaxScore: bestCell?.raw_max_score,
    bestScore: bestCell?.best_score,
    maxScore: bestCell?.max_score,
  };
}

export function formatCoverageBest(summary: CellCoverageSummary): string {
  if (summary.solvedCount !== undefined && summary.totalProblems !== undefined && summary.totalProblems > 0) {
    return `历史最佳 ${summary.solvedCount}/${summary.totalProblems} 题`;
  }
  const score = summary.rawScore ?? summary.bestScore;
  const maxScore = summary.rawMaxScore ?? summary.maxScore;
  if (score !== undefined && maxScore !== undefined && maxScore > 0) {
    return `历史最佳 ${formatNumber(score)}/${formatNumber(maxScore)} 分`;
  }
  return `已完赛 ${summary.completedCount} 次`;
}

export function ExecutionMatrix({
  agents,
  contests,
  selectedCells,
  compatibility,
  coverageCells,
  coverageStatus,
  repeats,
  isLoading,
  isRecalculating = false,
  onToggleCell,
  onSetCellValue,
  onToggleRow,
  onToggleColumn,
  onSelectAllCompatible,
  onSelectUncovered,
  onInvertCompatible,
  onClearAll,
  onRemoveAgent,
  onRemoveContest,
  toolbarActions,
}: ExecutionMatrixProps) {
  const reducedMotion = useReducedMotion();
  const [hoveredCoord, setHoveredCoord] = useState<{ row: number; col: number } | null>(null);
  const [focusedCoord, setFocusedCoord] = useState<{ row: number; col: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [colPage, setColPage] = useState(0);
  const [rowPage, setRowPage] = useState(0);

  const dragModeRef = useRef<'select' | 'deselect' | null>(null);
  const suppressClickKeyRef = useRef<string | null>(null);
  const suppressTimerRef = useRef<number | null>(null);
  const cellButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  const activeCoord = hoveredCoord ?? focusedCoord;

  const endDrag = useCallback(() => {
    if (dragModeRef.current === null) return;
    dragModeRef.current = null;
    setIsDragging(false);
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickKeyRef.current = null;
      suppressTimerRef.current = null;
    }, 0);
  }, []);

  useEffect(() => {
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('blur', endDrag);
    return () => {
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      window.removeEventListener('blur', endDrag);
      if (suppressTimerRef.current !== null) {
        window.clearTimeout(suppressTimerRef.current);
      }
    };
  }, [endDrag]);

  const indexedCoverage = useMemo(() => indexCoverageCells(coverageCells), [coverageCells]);

  const coverageMap = useMemo(() => {
    const map = new Map<string, CellCoverageSummary>();
    for (const agent of agents) {
      for (const contest of contests) {
        const bucket = indexedCoverage.get(`${agent.id}\0${contest.id}\0${contest.data_version}`);
        map.set(cellKey(agent.path, contest.path), summarizeCellCoverage(agent, contest, bucket));
      }
    }
    return map;
  }, [agents, contests, indexedCoverage]);

  const compatibleKeys = useMemo(() => {
    const keys: string[] = [];
    for (const agent of agents) {
      for (const contest of contests) {
        const key = cellKey(agent.path, contest.path);
        if (compatibility.get(key)?.compatible) {
          keys.push(key);
        }
      }
    }
    return keys;
  }, [agents, contests, compatibility]);

  const incompatibleReasons = useMemo(() => {
    const reasons = new Set<string>();
    let count = 0;
    for (const agent of agents) {
      for (const contest of contests) {
        const state = compatibility.get(cellKey(agent.path, contest.path));
        if (state && !state.compatible) {
          count += 1;
          reasons.add(localizeCompatibilityReason(state.reason));
        }
      }
    }
    return { count, reasons: [...reasons] };
  }, [agents, contests, compatibility]);

  const uncoveredCompatibleKeys = useMemo(
    () => compatibleKeys.filter(key => (coverageMap.get(key)?.completedCount ?? 0) === 0),
    [compatibleKeys, coverageMap],
  );

  const selectedCompatibleCount = useMemo(
    () => compatibleKeys.filter(key => selectedCells.has(key)).length,
    [compatibleKeys, selectedCells],
  );

  const allCompatibleSelected = compatibleKeys.length > 0 && selectedCompatibleCount === compatibleKeys.length;

  const totalEstimatedMs = useMemo(() => {
    let total = 0;
    for (const agent of agents) {
      for (const contest of contests) {
        if (selectedCells.has(cellKey(agent.path, contest.path))) {
          total += contest.time_limit_ms;
        }
      }
    }
    return total * repeats;
  }, [agents, contests, selectedCells, repeats]);

  const shouldWindow =
    agents.length * contests.length > MATRIX_WINDOW_CELL_THRESHOLD ||
    contests.length > MATRIX_WINDOW_COL_THRESHOLD;
  const isColPaged = shouldWindow && contests.length > MATRIX_COL_PAGE_SIZE;
  const isRowPaged = shouldWindow && agents.length > MATRIX_ROW_PAGE_SIZE;
  const totalColPages = isColPaged ? Math.max(1, Math.ceil(contests.length / MATRIX_COL_PAGE_SIZE)) : 1;
  const totalRowPages = isRowPaged ? Math.max(1, Math.ceil(agents.length / MATRIX_ROW_PAGE_SIZE)) : 1;
  const activeColPage = isColPaged ? Math.min(colPage, totalColPages - 1) : 0;
  const activeRowPage = isRowPaged ? Math.min(rowPage, totalRowPages - 1) : 0;
  const colStart = activeColPage * MATRIX_COL_PAGE_SIZE;
  const rowStart = activeRowPage * MATRIX_ROW_PAGE_SIZE;
  const visibleContests = useMemo(
    () => (isColPaged ? contests.slice(colStart, colStart + MATRIX_COL_PAGE_SIZE) : contests),
    [isColPaged, contests, colStart],
  );
  const visibleAgents = useMemo(
    () => (isRowPaged ? agents.slice(rowStart, rowStart + MATRIX_ROW_PAGE_SIZE) : agents),
    [isRowPaged, agents, rowStart],
  );

  // Precompute per-row and per-column compatible/selected stats once instead of rescanning on pointer hover.
  const axisStats = useMemo(() => {
    const colStats = new Map<string, { compat: number; selected: number }>();
    const rowStats = new Map<string, { compat: number; selected: number; estimatedMs: number }>();
    for (const contest of contests) colStats.set(contest.path, { compat: 0, selected: 0 });
    for (const agent of agents) {
      let compat = 0;
      let selected = 0;
      let estimatedMs = 0;
      for (const contest of contests) {
        const key = cellKey(agent.path, contest.path);
        const isCompat = Boolean(compatibility.get(key)?.compatible);
        const isSel = selectedCells.has(key);
        if (isCompat) {
          compat++;
          const col = colStats.get(contest.path)!;
          col.compat++;
          if (isSel) {
            selected++;
            col.selected++;
          }
        }
        if (isSel) estimatedMs += contest.time_limit_ms;
      }
      rowStats.set(agent.path, { compat, selected, estimatedMs: estimatedMs * repeats });
    }
    return { colStats, rowStats };
  }, [agents, contests, compatibility, selectedCells, repeats]);

  const totalJobs = selectedCells.size * repeats;
  const overallRatio = compatibleKeys.length > 0 ? Math.round((selectedCompatibleCount / compatibleKeys.length) * 100) : 0;
  // Bounded equal-width columns: prevents oversized stretched slabs on 2–4 contests while fitting 4 contests cleanly at 1100px and scrolling smoothly on 5+
  const tableMaxWidthPx = 256 + visibleContests.length * 180;
  const tableMinWidthPx = 212 + visibleContests.length * 146;

  const focusCell = useCallback((row: number, col: number) => {
    const minRow = rowStart;
    const maxRow = rowStart + visibleAgents.length - 1;
    const minCol = colStart;
    const maxCol = colStart + visibleContests.length - 1;
    const clampedRow = Math.max(minRow, Math.min(maxRow, row));
    const clampedCol = Math.max(minCol, Math.min(maxCol, col));
    const el = cellButtonRefs.current.get(`${clampedRow}:${clampedCol}`);
    if (el) {
      el.focus();
      setFocusedCoord({ row: clampedRow, col: clampedCol });
    }
  }, [rowStart, colStart, visibleAgents.length, visibleContests.length]);

  const handleCellKeyDown = (event: KeyboardEvent<HTMLButtonElement>, row: number, col: number) => {
    switch (event.key) {
      case 'ArrowUp':
        event.preventDefault();
        focusCell(row - 1, col);
        break;
      case 'ArrowDown':
        event.preventDefault();
        focusCell(row + 1, col);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        focusCell(row, col - 1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        focusCell(row, col + 1);
        break;
      case 'Home':
        event.preventDefault();
        focusCell(row, colStart);
        break;
      case 'End':
        event.preventDefault();
        focusCell(row, colStart + visibleContests.length - 1);
        break;
      default:
        break;
    }
  };

  const handleCellPointerDown = (
    event: PointerEvent<HTMLButtonElement>,
    agentPath: string,
    contestPath: string,
    row: number,
    col: number,
    isSelected: boolean,
    disabled: boolean,
  ) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    const key = cellKey(agentPath, contestPath);
    const nextMode: 'select' | 'deselect' = isSelected ? 'deselect' : 'select';
    dragModeRef.current = nextMode;
    suppressClickKeyRef.current = key;
    setIsDragging(true);
    setHoveredCoord({ row, col });
    onSetCellValue(agentPath, contestPath, nextMode === 'select');
  };

  const handleCellPointerEnter = (
    agentPath: string,
    contestPath: string,
    row: number,
    col: number,
    disabled: boolean,
  ) => {
    setHoveredCoord({ row, col });
    if (!disabled && dragModeRef.current !== null) {
      onSetCellValue(agentPath, contestPath, dragModeRef.current === 'select');
    }
  };

  const handleCellClick = (
    agentPath: string,
    contestPath: string,
    disabled: boolean,
  ) => {
    const key = cellKey(agentPath, contestPath);
    if (suppressClickKeyRef.current === key) {
      suppressClickKeyRef.current = null;
      return;
    }
    if (disabled) return;
    onToggleCell(agentPath, contestPath);
  };

  // Active inspection readout
  const activeAgent = activeCoord ? agents[activeCoord.row] : undefined;
  const activeContest = activeCoord ? contests[activeCoord.col] : undefined;
  const activeKey = activeAgent && activeContest ? cellKey(activeAgent.path, activeContest.path) : undefined;
  const activeCompat = activeKey ? compatibility.get(activeKey) : undefined;
  const activeCoverage = activeKey ? coverageMap.get(activeKey) : undefined;
  const activeSelected = activeKey ? selectedCells.has(activeKey) : false;
  const activeIncompatible = activeCompat?.compatible === false;

  const busy = isLoading || isRecalculating;
  const coverageReady = coverageStatus === 'ready';
  const uncoveredDisabled = !coverageReady || busy || compatibleKeys.length === 0 || uncoveredCompatibleKeys.length === 0;

  return (
    <div className="flex flex-col">
      {/* Quick-Select Presets Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b bg-muted/20 px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="矩阵快捷选择">
          <button
            type="button"
            disabled={busy || compatibleKeys.length === 0 || allCompatibleSelected}
            onClick={() => onSelectAllCompatible(compatibleKeys)}
            className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
          >
            全选兼容
          </button>
          <button
            type="button"
            disabled={uncoveredDisabled}
            title={
              coverageStatus === 'error'
                ? '覆盖率暂不可用'
                : coverageStatus === 'loading'
                  ? '正在读取历史覆盖率…'
                  : uncoveredCompatibleKeys.length === 0
                    ? '当前所有兼容组合均已有完赛记录'
                    : '仅勾选尚无有效完赛记录的兼容组合'
            }
            onClick={() => onSelectUncovered(uncoveredCompatibleKeys)}
            className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>仅选未跑</span>
            {coverageReady && (
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">({uncoveredCompatibleKeys.length})</span>
            )}
          </button>
          <button
            type="button"
            disabled={busy || compatibleKeys.length === 0}
            onClick={() => onInvertCompatible(compatibleKeys)}
            className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
          >
            反选
          </button>
          <button
            type="button"
            disabled={busy || selectedCells.size === 0}
            onClick={onClearAll}
            className="inline-flex h-7 items-center gap-1.5 rounded-[2px] border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
          >
            清空
          </button>
          {toolbarActions && (
            <>
              <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
              {toolbarActions}
            </>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-3 text-[11px]">
          {incompatibleReasons.count > 0 && (
            <div
              className="flex min-w-0 items-center gap-1.5 text-warning"
              title={incompatibleReasons.reasons.join('；')}
            >
              <Info className="size-3.5 shrink-0" />
              <span className="truncate">
                {incompatibleReasons.reasons.length === 1
                  ? incompatibleReasons.reasons[0]
                  : `${incompatibleReasons.count} 项组合不兼容，悬停或聚焦格子查看原因`}
              </span>
            </div>
          )}
          {coverageStatus === 'error' && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">覆盖率暂不可用</span>
          )}
        </div>
      </div>

      {/* Compact windowing controls — shown only for large matrices */}
      {(isColPaged || isRowPaged) && agents.length > 0 && contests.length > 0 && (
        <div
          data-matrix-pagination="true"
          className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2 font-mono text-[11px] text-muted-foreground"
        >
          <span>
            大矩阵窗口视图（共 {formatNumber(agents.length)} × {formatNumber(contests.length)} = {formatNumber(agents.length * contests.length)} 格）
          </span>
          <div className="flex flex-wrap items-center gap-3">
            {isRowPaged && (
              <div className="flex items-center gap-1.5">
                <span>
                  Agent 行 {rowStart + 1}–{Math.min(rowStart + MATRIX_ROW_PAGE_SIZE, agents.length)} / {agents.length}
                </span>
                <button
                  type="button"
                  disabled={activeRowPage <= 0}
                  onClick={() => setRowPage(Math.max(0, activeRowPage - 1))}
                  className="inline-flex h-6 items-center rounded-[2px] border border-border bg-card px-2 text-[11px] text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  上页行
                </button>
                <button
                  type="button"
                  disabled={activeRowPage >= totalRowPages - 1}
                  onClick={() => setRowPage(Math.min(totalRowPages - 1, activeRowPage + 1))}
                  className="inline-flex h-6 items-center rounded-[2px] border border-border bg-card px-2 text-[11px] text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  下页行
                </button>
              </div>
            )}
            {isColPaged && (
              <div className="flex items-center gap-1.5">
                <span>
                  Contest 列 {colStart + 1}–{Math.min(colStart + MATRIX_COL_PAGE_SIZE, contests.length)} / {contests.length}
                </span>
                <button
                  type="button"
                  disabled={activeColPage <= 0}
                  onClick={() => setColPage(Math.max(0, activeColPage - 1))}
                  className="inline-flex h-6 items-center rounded-[2px] border border-border bg-card px-2 text-[11px] text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  上页列
                </button>
                <button
                  type="button"
                  disabled={activeColPage >= totalColPages - 1}
                  onClick={() => setColPage(Math.min(totalColPages - 1, activeColPage + 1))}
                  className="inline-flex h-6 items-center rounded-[2px] border border-border bg-card px-2 text-[11px] text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-45"
                >
                  下页列
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Patchbay Grid */}
      {agents.length === 0 || contests.length === 0 ? (
        <div className="px-6 py-12 text-center text-xs text-muted-foreground">
          {agents.length === 0 && contests.length === 0
            ? '当前矩阵尚未包含 Agent 与 Contest，可使用上方「+ 调整 Agent」和「+ 调整 Contest」直接添加。'
            : agents.length === 0
              ? '当前矩阵缺少 Agent，可使用上方「+ 调整 Agent」原地补回。'
              : '当前矩阵缺少 Contest，可使用上方「+ 调整 Contest」原地补回。'}
        </div>
      ) : (
      <div
        className={cn(
          'scrollbar-thin relative max-h-[540px] overflow-auto bg-background/35',
          isDragging && 'select-none cursor-crosshair',
        )}
        onPointerLeave={() => setHoveredCoord(null)}
      >
        <table
          role="grid"
          aria-label="批次执行矩阵"
          className="table-fixed border-collapse bg-card text-left"
          style={{ width: `min(100%, ${tableMaxWidthPx}px)`, minWidth: `${tableMinWidthPx}px` }}
        >
          <colgroup>
            <col className="w-[212px] xl:w-[256px]" />
            {visibleContests.map(contest => (
              <col key={contest.path} />
            ))}
          </colgroup>
          <thead>
            <tr>
              {/* Top-left corner instrument tally */}
              <th
                scope="col"
                className="sticky left-0 top-0 z-30 border-b border-r border-border bg-card px-3.5 py-2.5 align-bottom shadow-[1px_0_0_0_var(--border)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">矩阵覆盖</span>
                  {repeats > 1 && (
                    <span className="rounded-[2px] border border-border/80 bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-foreground">
                      ×{repeats}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex items-baseline justify-between gap-2">
                  {isRecalculating ? (
                    <span className="font-mono text-xs font-medium text-muted-foreground">
                      兼容性重算中…
                    </span>
                  ) : (
                    <>
                      <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                        已选 {selectedCompatibleCount} / {compatibleKeys.length} 兼容
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                        {overallRatio}%
                      </span>
                    </>
                  )}
                </div>
                <div className="mt-1.5 h-[2px] w-full overflow-hidden bg-border/65">
                  <div
                    className={cn('h-full bg-primary/70', !reducedMotion && 'transition-[width] duration-200 ease-out')}
                    style={{ width: `${overallRatio}%` }}
                  />
                </div>
              </th>

              {/* Contest Column Headers */}
              {visibleContests.map((contest, localColIndex) => {
                const colIndex = colStart + localColIndex;
                const colStat = axisStats.colStats.get(contest.path) ?? { compat: 0, selected: 0 };
                const colCompatCount = colStat.compat;
                const colSelected = colStat.selected;
                const colRatio = colCompatCount > 0 ? Math.round((colSelected / colCompatCount) * 100) : 0;
                const isActiveCol = activeCoord?.col === colIndex;
                const durationLabel = formatContestDuration(contest.time_limit_ms);

                return (
                  <th
                    key={contest.path}
                    scope="col"
                    data-col-header={colIndex}
                    data-crosshair={isActiveCol ? 'true' : undefined}
                    className={cn(
                      'group/col-header sticky top-0 z-20 border-b border-r border-border/75 bg-card p-0 align-top',
                      !reducedMotion && 'transition-colors duration-150',
                      isActiveCol && 'bg-primary/[0.04] dark:bg-white/[0.045]',
                    )}
                  >
                    <button
                      type="button"
                      disabled={isLoading || colCompatCount === 0}
                      onClick={() => onToggleColumn(contest.path)}
                      onPointerEnter={() => setHoveredCoord(prev => (prev ? { ...prev, col: colIndex } : null))}
                      title={`切换整列：${contest.title}（已选 ${colSelected}/${colCompatCount}）`}
                      className="relative flex h-full w-full flex-col justify-between gap-1.5 px-2.5 py-2.5 text-left transition-colors hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-60 xl:px-3"
                    >
                      {isActiveCol && (
                        <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-primary/80" />
                      )}
                      <div className="min-w-0">
                        <span className="block truncate text-xs font-medium text-foreground" title={contest.title}>
                          {contest.title}
                        </span>
                        <div className="mt-1 flex items-center gap-1.5">
                          <Badge className="px-1.5 py-0 text-[9.5px] leading-4">
                            {judgeKindLabels[contest.judge_kind] ?? contest.judge_kind}
                          </Badge>
                          <span className="whitespace-nowrap font-mono text-[10px] font-normal tabular-nums text-muted-foreground">
                            {durationLabel} · v{contest.data_version}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 pt-0.5">
                        <div className="h-[2px] flex-1 overflow-hidden bg-border/65">
                          <div
                            className={cn('h-full bg-primary/70', !reducedMotion && 'transition-[width] duration-200 ease-out')}
                            style={{ width: `${colRatio}%` }}
                          />
                        </div>
                        <span
                          className={cn(
                            'shrink-0 font-mono text-[10px] tabular-nums',
                            colSelected > 0 ? 'font-medium text-foreground' : 'text-muted-foreground',
                          )}
                        >
                          {colSelected}/{colCompatCount}
                        </span>
                      </div>
                    </button>
                    {onRemoveContest && (
                      <button
                        type="button"
                        aria-label={`移除 Contest ${contest.title}`}
                        title={`从矩阵移除列：${contest.title}`}
                        onClick={event => {
                          event.stopPropagation();
                          onRemoveContest(contest.path);
                        }}
                        className="absolute right-1.5 top-1.5 z-10 inline-flex size-5 items-center justify-center rounded-[2px] border border-border/80 bg-card/95 text-muted-foreground opacity-0 transition-[opacity,background-color,color,border-color] duration-150 hover:border-danger/50 hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary group-hover/col-header:opacity-100 group-focus-within/col-header:opacity-100"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {visibleAgents.map((agent, localRowIndex) => {
              const rowIndex = rowStart + localRowIndex;
              const rowStat = axisStats.rowStats.get(agent.path) ?? { compat: 0, selected: 0, estimatedMs: 0 };
              const rowCompatCount = rowStat.compat;
              const rowSelected = rowStat.selected;
              const rowRatio = rowCompatCount > 0 ? Math.round((rowSelected / rowCompatCount) * 100) : 0;
              const rowEstimatedMs = rowStat.estimatedMs;
              const isActiveRow = activeCoord?.row === rowIndex;
              const agentDisplay = agent.name?.trim() || agent.id;
              const agentMeta = [
                agent.model,
                agent.harness,
                agent.reasoning_effort,
                agent.speed_tier && agent.speed_tier !== 'standard' ? agent.speed_tier : undefined,
              ]
                .filter(Boolean)
                .join(' · ');

              return (
                <tr key={agent.path}>
                  {/* Agent Row Header */}
                  <th
                    scope="row"
                    data-row-header={rowIndex}
                    data-crosshair={isActiveRow ? 'true' : undefined}
                    className={cn(
                      'group/row-header sticky left-0 z-20 border-b border-r border-border bg-card p-0 align-middle shadow-[1px_0_0_0_var(--border)]',
                      !reducedMotion && 'transition-colors duration-150',
                      isActiveRow && 'bg-primary/[0.04] dark:bg-white/[0.045]',
                    )}
                  >
                    <button
                      type="button"
                      disabled={isLoading || rowCompatCount === 0}
                      onClick={() => onToggleRow(agent.path)}
                      title={`切换整行：${agentDisplay}（已选 ${rowSelected}/${rowCompatCount}）`}
                      className="relative flex w-full flex-col gap-1 px-3.5 py-2 text-left transition-colors hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {isActiveRow && (
                        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-[2px] bg-primary/80" />
                      )}
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground" title={agentDisplay}>
                          {agentDisplay}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                          <span className={cn(rowSelected > 0 && 'font-medium text-foreground')}>
                            {rowSelected}/{rowCompatCount}
                          </span>
                          {rowEstimatedMs > 0 && ` · ${formatHoursSummary(rowEstimatedMs)}`}
                        </span>
                      </div>
                      <span className="block truncate font-mono text-[10px] font-normal text-muted-foreground" title={agentMeta}>
                        {agentMeta}
                      </span>
                      <div className="mt-0.5 h-[2px] w-full overflow-hidden bg-border/60">
                        <div
                          className={cn('h-full bg-primary/70', !reducedMotion && 'transition-[width] duration-200 ease-out')}
                          style={{ width: `${rowRatio}%` }}
                        />
                      </div>
                    </button>
                    {onRemoveAgent && (
                      <button
                        type="button"
                        aria-label={`移除 Agent ${agentDisplay}`}
                        title={`从矩阵移除行：${agentDisplay}`}
                        onClick={event => {
                          event.stopPropagation();
                          onRemoveAgent(agent.path);
                        }}
                        className="absolute right-1.5 top-1.5 z-10 inline-flex size-5 items-center justify-center rounded-[2px] border border-border/80 bg-card/95 text-muted-foreground opacity-0 transition-[opacity,background-color,color,border-color] duration-150 hover:border-danger/50 hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary group-hover/row-header:opacity-100 group-focus-within/row-header:opacity-100"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </th>

                  {/* Patchbay Tiles */}
                  {visibleContests.map((contest, localColIndex) => {
                    const colIndex = colStart + localColIndex;
                    const key = cellKey(agent.path, contest.path);
                    const state = compatibility.get(key);
                    const selected = selectedCells.has(key);
                    const incompatible = state?.compatible === false;
                    const disabled = isLoading || incompatible;
                    const coverage = coverageMap.get(key);
                    const hasCompleted = (coverage?.completedCount ?? 0) > 0;
                    const durationLabel = formatContestDuration(contest.time_limit_ms);
                    const isCrosshairRow = activeCoord?.row === rowIndex;
                    const isCrosshairCol = activeCoord?.col === colIndex;
                    const isIntersection = isCrosshairRow && isCrosshairCol;
                    const localizedReason = incompatible ? localizeCompatibilityReason(state?.reason) : undefined;

                    const cellTitle = incompatible
                      ? `不兼容：${localizedReason}`
                      : selected
                        ? hasCompleted
                          ? `已选（重跑 · ${formatCoverageBest(coverage!)}），点击或拖动取消`
                          : '已选，点击或拖动取消'
                        : hasCompleted
                          ? `未选（${formatCoverageBest(coverage!)}），点击或拖动勾选`
                          : '未选，点击或拖动勾选';

                    return (
                      <td
                        key={contest.path}
                        data-crosshair-rail={isCrosshairRow || isCrosshairCol ? 'true' : undefined}
                        className={cn(
                          'border-b border-r border-border/65 p-1.5 align-middle',
                          !reducedMotion && 'transition-colors duration-150',
                          (isCrosshairRow || isCrosshairCol) && !isIntersection && 'bg-primary/[0.03] dark:bg-white/[0.035]',
                          isIntersection && 'bg-primary/[0.055] dark:bg-white/[0.06]',
                        )}
                      >
                        <button
                          ref={el => {
                            const refKey = `${rowIndex}:${colIndex}`;
                            if (el) cellButtonRefs.current.set(refKey, el);
                            else cellButtonRefs.current.delete(refKey);
                          }}
                          type="button"
                          data-row={rowIndex}
                          data-col={colIndex}
                          data-state={incompatible ? 'incompatible' : selected ? 'selected' : 'unselected'}
                          data-covered={hasCompleted ? 'true' : 'false'}
                          aria-label={`${agent.id} × ${contest.title}`}
                          aria-pressed={incompatible ? undefined : selected}
                          aria-disabled={disabled ? 'true' : undefined}
                          title={cellTitle}
                          onPointerDown={event => handleCellPointerDown(event, agent.path, contest.path, rowIndex, colIndex, selected, disabled)}
                          onPointerEnter={() => handleCellPointerEnter(agent.path, contest.path, rowIndex, colIndex, disabled)}
                          onClick={() => handleCellClick(agent.path, contest.path, disabled)}
                          onFocus={() => setFocusedCoord({ row: rowIndex, col: colIndex })}
                          onBlur={() => setFocusedCoord(prev => (prev?.row === rowIndex && prev?.col === colIndex ? null : prev))}
                          onKeyDown={event => handleCellKeyDown(event, rowIndex, colIndex)}
                          className={cn(
                            'group/tile relative flex h-9 w-full items-center gap-1.5 rounded-[3px] px-2 text-left outline-none',
                            'focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 focus-visible:ring-offset-card',
                            !reducedMotion && 'transition-[transform,background-color,border-color,color,box-shadow] duration-150 ease-out',
                            !disabled && !reducedMotion && 'active:scale-[0.97]',
                            incompatible
                              ? 'matrix-hatch cursor-not-allowed border-0 text-muted-foreground/50'
                              : selected
                                ? cn(
                                    'border border-primary/55 bg-primary/[0.065] text-foreground shadow-[inset_0_0_0_0.5px_color-mix(in_srgb,var(--primary)_24%,transparent)]',
                                    'dark:border-white/30 dark:bg-white/[0.08] dark:shadow-none',
                                    isIntersection && 'border-primary/85 dark:border-white/55',
                                  )
                                : cn(
                                    'border border-dashed border-border/75 bg-transparent text-muted-foreground/70 hover:border-solid hover:border-foreground/30 hover:bg-muted/45 hover:text-foreground',
                                    isIntersection && 'border-solid border-foreground/40 bg-muted/40 text-foreground',
                                  ),
                          )}
                        >
                          {incompatible ? (
                            <>
                              <Ban className="size-3 shrink-0 opacity-40" aria-hidden="true" />
                              <span className="font-mono text-[10px] leading-none opacity-55">不兼容</span>
                            </>
                          ) : (
                            <>
                              {selected ? (
                                <span
                                  aria-hidden="true"
                                  className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[2px] bg-primary text-primary-foreground"
                                >
                                  <Check className="size-3" strokeWidth={2.75} />
                                </span>
                              ) : (
                                <span
                                  aria-hidden="true"
                                  className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[2px] text-muted-foreground/45 transition-colors group-hover/tile:text-foreground/75"
                                >
                                  <Plus className="size-3" />
                                </span>
                              )}

                              <span
                                className={cn(
                                  'font-mono text-[11px] leading-none tabular-nums',
                                  selected ? 'font-medium text-foreground/85' : 'text-muted-foreground/70 group-hover/tile:text-foreground/85',
                                )}
                              >
                                {durationLabel}
                              </span>

                              <div className="ml-auto flex shrink-0 items-center gap-1">
                                {hasCompleted && (
                                  <span className="inline-flex items-center gap-1">
                                    <span
                                      aria-hidden="true"
                                      className="size-[6px] shrink-0 rounded-[1px] bg-warning"
                                    />
                                    <span
                                      className={cn(
                                        'font-mono text-[10px] leading-none whitespace-nowrap',
                                        selected ? 'text-foreground/70' : 'text-muted-foreground/75',
                                      )}
                                    >
                                      {selected ? '重跑' : '已跑'}
                                    </span>
                                  </span>
                                )}
                                {selected && repeats > 1 && (
                                  <span className="rounded-[2px] border border-primary/20 bg-primary/[0.08] px-1 py-0.5 font-mono text-[10px] leading-none font-medium tabular-nums text-foreground/85 dark:border-white/15 dark:bg-white/[0.09] dark:text-foreground/90">
                                    ×{repeats}
                                  </span>
                                )}
                              </div>
                            </>
                          )}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}

      {/* Live Inspection Strip */}
      <div
        data-testid="matrix-inspection-strip"
        aria-live="polite"
        className="flex min-h-[40px] flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-t bg-muted/20 px-4 py-2 text-xs"
      >
        {activeAgent && activeContest ? (
          <>
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{activeAgent.name?.trim() || activeAgent.id}</span>
              <span className="shrink-0 text-muted-foreground">×</span>
              <span className="truncate font-medium text-foreground">{activeContest.title}</span>
            </div>
            <div className="min-w-0 font-mono text-[11px] tabular-nums">
              {activeIncompatible ? (
                <span className="inline-flex items-center gap-1.5 font-sans text-warning">
                  <Info className="size-3.5 shrink-0" />
                  <span>不兼容 · {localizeCompatibilityReason(activeCompat?.reason)}</span>
                </span>
              ) : activeSelected ? (
                <span className="text-foreground">
                  已选 · {repeats}× · {formatContestDuration(activeContest.time_limit_ms)} ·{' '}
                  {activeCoverage && activeCoverage.completedCount > 0
                    ? `重跑（${formatCoverageBest(activeCoverage)}）`
                    : '历史未跑'}
                </span>
              ) : (
                <span className="text-muted-foreground">
                  未选 · 点击或拖动勾选 ·{' '}
                  {activeCoverage && activeCoverage.completedCount > 0
                    ? `已有历史成绩（${formatCoverageBest(activeCoverage)}）`
                    : '历史未跑'}
                </span>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-flex size-3.5 items-center justify-center rounded-[2px] border border-primary/55 bg-primary/[0.08] text-foreground dark:border-white/35 dark:bg-white/[0.09]">
                  <Check className="size-2.5" strokeWidth={2.75} />
                </span>
                已选组合
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-flex size-3.5 items-center justify-center rounded-[2px] border border-dashed border-border/80 bg-transparent text-muted-foreground/70">
                  <Plus className="size-2.5" />
                </span>
                可选空槽
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-flex size-3.5 items-center justify-center rounded-[2px] border border-border/75 bg-card">
                  <span className="size-[6px] rounded-[1px] bg-warning" />
                </span>
                已有历史成绩
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="matrix-hatch inline-flex size-3.5 rounded-[2px] border border-border/50" />
                不兼容
              </span>
            </div>
            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
              已选 {selectedCells.size} 组合
              {repeats > 1 ? ` · 共 ${totalJobs} 任务` : ''}
              {' · '}预计赛时约 {formatHoursSummary(totalEstimatedMs)}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
