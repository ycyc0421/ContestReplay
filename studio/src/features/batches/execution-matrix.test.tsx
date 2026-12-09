import { useReducer } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CatalogAgent, CatalogContest, CoverageCell } from '@studio-api';
import {
  batchComposerReducer,
  cellKey,
  createInitialBatchComposerState,
} from '@/state/batch-composer.machine';
import {
  ExecutionMatrix,
  formatContestDuration,
  summarizeCellCoverage,
  type MatrixCellCompatibility,
} from './execution-matrix';

const agents: CatalogAgent[] = [
  {
    id: 'builtin-baseline',
    name: 'Builtin GPT-4.1 Baseline',
    path: 'agents/builtin-baseline.toml',
    model: 'gpt-4.1-2025-04-14',
    vendor: 'openai',
    harness: 'builtin-responses',
    speed_tier: 'standard',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'codex-high',
    name: 'GPT-5.3 Codex · High',
    path: 'agents/codex-high.toml',
    model: 'gpt-5.3-codex',
    vendor: 'openai',
    harness: 'codex',
    reasoning_effort: 'high',
    speed_tier: 'fast',
    provider_available: true,
    valid: true,
    issues: [],
  },
];

const contests: CatalogContest[] = [
  {
    id: 'spring-local',
    path: 'contests/spring-local.json',
    title: '2026 春季内部模拟赛',
    data_version: 1,
    judge_kind: 'local',
    problem_count: 3,
    time_limit_ms: 1_800_000, // 30m
    protocol_preset: 'short',
    valid: true,
    issues: [],
  },
  {
    id: 'cf-2050',
    path: 'contests/cf-2050.json',
    title: 'Codeforces Round 2050',
    data_version: 1,
    judge_kind: 'codeforces',
    problem_count: 6,
    time_limit_ms: 7_200_000, // 2h
    protocol_preset: 'cf-2h',
    valid: true,
    issues: [],
  },
  {
    id: 'icpc-ec-final',
    path: 'contests/icpc-ec-final.json',
    title: 'ICPC EC-Final 2024',
    data_version: 2,
    judge_kind: 'qoj',
    problem_count: 13,
    time_limit_ms: 18_000_000, // 5h
    protocol_preset: 'icpc-5h',
    valid: true,
    issues: [],
  },
];

const compatibilityEntries: MatrixCellCompatibility[] = [
  { agent: agents[0]!.path, contest: contests[0]!.path, compatible: true },
  {
    agent: agents[0]!.path,
    contest: contests[1]!.path,
    compatible: false,
    reason: 'Incompatible cell builtin-baseline × cf-2050: built-in Responses supports PDF and local answers only',
  },
  {
    agent: agents[0]!.path,
    contest: contests[2]!.path,
    compatible: false,
    reason: 'Incompatible cell builtin-baseline × icpc-ec-final: built-in Responses supports PDF and local answers only',
  },
  { agent: agents[1]!.path, contest: contests[0]!.path, compatible: true },
  { agent: agents[1]!.path, contest: contests[1]!.path, compatible: true },
  { agent: agents[1]!.path, contest: contests[2]!.path, compatible: true },
];

const compatibilityMap = new Map(compatibilityEntries.map(entry => [cellKey(entry.agent, entry.contest), entry]));

const sampleCoverage: CoverageCell[] = [
  {
    agent_id: 'codex-high',
    agent_name: 'GPT-5.3 Codex · High',
    agent_revision: 'a'.repeat(64),
    contest_id: 'spring-local',
    contest_title: '2026 春季内部模拟赛',
    data_version: 1,
    protocol_preset: 'short',
    completed_count: 2,
    void_count: 0,
    latest_status: 'completed',
    solved_count: 3,
    total_problems: 3,
    raw_score: 300,
    raw_max_score: 300,
  },
  {
    agent_id: 'codex-high',
    agent_name: 'GPT-5.3 Codex · High',
    agent_revision: 'a'.repeat(64),
    contest_id: 'icpc-ec-final',
    contest_title: 'ICPC EC-Final 2024',
    data_version: 1, // older data_version: must NOT match v2 contest
    protocol_preset: 'icpc-5h',
    completed_count: 1,
    void_count: 0,
    latest_status: 'completed',
    solved_count: 8,
    total_problems: 13,
  },
];

function MatrixHarness({
  initialCells = [
    cellKey(agents[0]!.path, contests[0]!.path),
    cellKey(agents[1]!.path, contests[0]!.path),
    cellKey(agents[1]!.path, contests[1]!.path),
  ],
  coverageCells = sampleCoverage,
  coverageStatus = 'ready',
  repeats = 1,
}: {
  initialCells?: string[];
  coverageCells?: CoverageCell[];
  coverageStatus?: 'loading' | 'ready' | 'error';
  repeats?: number;
}) {
  const [state, dispatch] = useReducer(batchComposerReducer, undefined, () =>
    createInitialBatchComposerState({
      agents: agents.map(a => a.path),
      contests: contests.map(c => c.path),
      cells: initialCells,
    }),
  );
  const selectedCells = new Set(state.selectedCells);

  return (
    <ExecutionMatrix
      agents={agents}
      contests={contests}
      selectedCells={selectedCells}
      compatibility={compatibilityMap}
      coverageCells={coverageCells}
      coverageStatus={coverageStatus}
      repeats={repeats}
      isLoading={false}
      onToggleCell={(agent, contest) => dispatch({ type: 'TOGGLE_CELL', agent, contest })}
      onSetCellValue={(agent, contest, selected) => dispatch({ type: 'SET_CELL_VALUE', agent, contest, selected })}
      onToggleRow={agentPath => {
        const keys = contests.map(c => cellKey(agentPath, c.path)).filter(k => compatibilityMap.get(k)?.compatible);
        dispatch({ type: 'TOGGLE_CELL_GROUP', keys });
      }}
      onToggleColumn={contestPath => {
        const keys = agents.map(a => cellKey(a.path, contestPath)).filter(k => compatibilityMap.get(k)?.compatible);
        dispatch({ type: 'TOGGLE_CELL_GROUP', keys });
      }}
      onSelectAllCompatible={keys => dispatch({ type: 'SET_CELLS', keys })}
      onSelectUncovered={uncoveredKeys => dispatch({ type: 'SELECT_UNCOVERED', uncoveredKeys })}
      onInvertCompatible={keys => dispatch({ type: 'INVERT_COMPATIBLE', compatibleKeys: keys })}
      onClearAll={() => dispatch({ type: 'SET_CELLS', keys: [] })}
    />
  );
}

describe('ExecutionMatrix', () => {
  it('formats durations and matches coverage by agent, contest, data_version and protocol_preset', () => {
    expect(formatContestDuration(1_800_000)).toBe('30m');
    expect(formatContestDuration(7_200_000)).toBe('2h');
    expect(formatContestDuration(5_400_000)).toBe('1.5h');

    const matched = summarizeCellCoverage(agents[1]!, contests[0]!, sampleCoverage);
    expect(matched.completedCount).toBe(2);
    expect(matched.solvedCount).toBe(3);

    // v1 coverage should NOT match v2 contest
    const versionMismatch = summarizeCellCoverage(agents[1]!, contests[2]!, sampleCoverage);
    expect(versionMismatch.completedCount).toBe(0);
  });

  it('toggles single cells, entire rows, and entire columns cleanly', async () => {
    const user = userEvent.setup();
    render(<MatrixHarness />);

    const cell = screen.getByRole('button', { name: 'codex-high × ICPC EC-Final 2024' });
    expect(cell).toHaveAttribute('aria-pressed', 'false');
    await user.click(cell);
    expect(cell).toHaveAttribute('aria-pressed', 'true');

    // Toggle row header for codex-high (all 3 compatible cells selected -> deselects all 3)
    const rowHeaderBtn = screen.getByRole('button', { name: /GPT-5\.3 Codex · High/ });
    await user.click(rowHeaderBtn);
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'codex-high × ICPC EC-Final 2024' })).toHaveAttribute('aria-pressed', 'false');

    // Toggle column header for 2026 春季内部模拟赛 (1/2 selected -> selects both)
    const colHeaderBtn = screen.getByRole('button', { name: /^2026 春季内部模拟赛/ });
    await user.click(colHeaderBtn);
    expect(screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('supports drag-to-paint select and deselect sweeps while skipping incompatible cells and resetting on pointerup', () => {
    render(<MatrixHarness initialCells={[]} />);

    const c00 = screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' });
    const c01Incompat = screen.getByRole('button', { name: 'builtin-baseline × Codeforces Round 2050' });
    const c10 = screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' });
    const c11 = screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' });
    const c12 = screen.getByRole('button', { name: 'codex-high × ICPC EC-Final 2024' });

    // Start select sweep on unselected c00, sweep over incompatible c01 and compatible c11, c10
    fireEvent.pointerDown(c00, { button: 0 });
    fireEvent.pointerEnter(c01Incompat);
    fireEvent.pointerEnter(c11);
    fireEvent.pointerEnter(c10);
    fireEvent.pointerUp(window);

    expect(c00).toHaveAttribute('aria-pressed', 'true');
    expect(c01Incompat).toHaveAttribute('aria-disabled', 'true');
    expect(c01Incompat).toHaveAttribute('data-state', 'incompatible');
    expect(c11).toHaveAttribute('aria-pressed', 'true');
    expect(c10).toHaveAttribute('aria-pressed', 'true');
    expect(c12).toHaveAttribute('aria-pressed', 'false');

    // Hovering after pointerup MUST NOT continue painting
    fireEvent.pointerEnter(c12);
    expect(c12).toHaveAttribute('aria-pressed', 'false');

    // Start deselect sweep on selected c10 -> sweep to c11
    fireEvent.pointerDown(c10, { button: 0 });
    fireEvent.pointerEnter(c11);
    fireEvent.pointerUp(window);

    expect(c10).toHaveAttribute('aria-pressed', 'false');
    expect(c11).toHaveAttribute('aria-pressed', 'false');
    expect(c00).toHaveAttribute('aria-pressed', 'true');
  });

  it('supports keyboard arrow navigation and Space/Enter toggling', async () => {
    const user = userEvent.setup();
    render(<MatrixHarness initialCells={[cellKey(agents[0]!.path, contests[0]!.path)]} />);

    const c00 = screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' });
    const c01 = screen.getByRole('button', { name: 'builtin-baseline × Codeforces Round 2050' });
    const c11 = screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' });
    const c12 = screen.getByRole('button', { name: 'codex-high × ICPC EC-Final 2024' });
    const c10 = screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' });

    act(() => {
      c00.focus();
    });
    expect(c00).toHaveFocus();

    // Navigate right onto incompatible cell (remains focusable for inspection)
    await user.keyboard('{ArrowRight}');
    expect(c01).toHaveFocus();
    expect(screen.getByTestId('matrix-inspection-strip')).toHaveTextContent('builtin-responses 仅支持本地答案（local）赛题');

    // Pressing Space on incompatible cell must be a no-op
    await user.keyboard(' ');
    expect(c01).toHaveAttribute('data-state', 'incompatible');

    // Navigate down to compatible unselected cell and toggle with Space, then Enter
    await user.keyboard('{ArrowDown}');
    expect(c11).toHaveFocus();
    expect(c11).toHaveAttribute('aria-pressed', 'false');
    await user.keyboard(' ');
    expect(c11).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Enter}');
    expect(c11).toHaveAttribute('aria-pressed', 'false');

    // End / Home jump across row
    await user.keyboard('{End}');
    expect(c12).toHaveFocus();
    await user.keyboard('{Home}');
    expect(c10).toHaveFocus();
  });

  it('supports quick-select presets including coverage-aware 仅选未跑, 反选, 全选兼容, 清空', async () => {
    const user = userEvent.setup();
    render(<MatrixHarness />);

    // 4 compatible cells total, 1 covered (codex-high × spring-local) -> 3 uncovered
    const uncoveredBtn = screen.getByRole('button', { name: /仅选未跑/ });
    expect(uncoveredBtn).toHaveTextContent('仅选未跑(3)');

    await user.click(uncoveredBtn);
    expect(screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × ICPC EC-Final 2024' })).toHaveAttribute('aria-pressed', 'true');

    // Invert: only codex-high × spring-local becomes selected
    await user.click(screen.getByRole('button', { name: '反选' }));
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'false');

    // Select all compatible
    await user.click(screen.getByRole('button', { name: '全选兼容' }));
    expect(screen.getByText('已选 4 / 4 兼容')).toBeInTheDocument();

    // Clear all
    await user.click(screen.getByRole('button', { name: '清空' }));
    expect(screen.getByText('已选 0 / 4 兼容')).toBeInTheDocument();
  });

  it('illuminates crosshair headers/rails and updates the live inspection strip on hover', () => {
    const { container } = render(<MatrixHarness repeats={2} />);
    const strip = screen.getByTestId('matrix-inspection-strip');

    // Idle state shows 4-state legend & repeat summary
    expect(strip).toHaveTextContent('已选组合');
    expect(strip).toHaveTextContent('可选空槽');
    expect(strip).toHaveTextContent('已有历史成绩');
    expect(strip).toHaveTextContent('不兼容');
    expect(strip).toHaveTextContent('共 6 任务');

    // Hover a selected cell that has completed coverage history
    const coveredTile = screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' });
    fireEvent.pointerEnter(coveredTile);

    expect(container.querySelector('[data-row-header="1"]')).toHaveAttribute('data-crosshair', 'true');
    expect(container.querySelector('[data-col-header="0"]')).toHaveAttribute('data-crosshair', 'true');
    expect(strip).toHaveTextContent('GPT-5.3 Codex · High');
    expect(strip).toHaveTextContent('2026 春季内部模拟赛');
    expect(strip).toHaveTextContent('已选 · 2× · 30m · 重跑（历史最佳 3/3 题）');

    // Hover an incompatible cell
    const incompatTile = screen.getByRole('button', { name: 'builtin-baseline × Codeforces Round 2050' });
    fireEvent.pointerEnter(incompatTile);
    expect(strip).toHaveTextContent('不兼容 · builtin-responses 仅支持本地答案（local）赛题，不支持远端 OJ 提交');
  });

  it('degrades gracefully when coverage query fails', () => {
    render(<MatrixHarness coverageCells={undefined} coverageStatus="error" />);
    expect(screen.getByRole('button', { name: /仅选未跑/ })).toBeDisabled();
    expect(screen.getByText('覆盖率暂不可用')).toBeInTheDocument();
  });

  it('supports in-place row/column removal and toolbar actions while preserving remaining sparse selections', async () => {
    const user = userEvent.setup();
    function DynamicMatrixHarness() {
      const [state, dispatch] = useReducer(batchComposerReducer, undefined, () =>
        createInitialBatchComposerState({
          agents: agents.map(a => a.path),
          contests: contests.map(c => c.path),
          cells: [
            cellKey(agents[0]!.path, contests[0]!.path),
            cellKey(agents[1]!.path, contests[1]!.path),
          ],
        }),
      );
      const visibleAgents = agents.filter(a => state.selectedAgents.includes(a.path));
      const visibleContests = contests.filter(c => state.selectedContests.includes(c.path));
      return (
        <ExecutionMatrix
          agents={visibleAgents}
          contests={visibleContests}
          selectedCells={new Set(state.selectedCells)}
          compatibility={compatibilityMap}
          coverageCells={sampleCoverage}
          coverageStatus="ready"
          repeats={1}
          isLoading={false}
          onToggleCell={(agent, contest) => dispatch({ type: 'TOGGLE_CELL', agent, contest })}
          onSetCellValue={(agent, contest, selected) => dispatch({ type: 'SET_CELL_VALUE', agent, contest, selected })}
          onToggleRow={() => {}}
          onToggleColumn={() => {}}
          onSelectAllCompatible={keys => dispatch({ type: 'SET_CELLS', keys })}
          onSelectUncovered={uncoveredKeys => dispatch({ type: 'SELECT_UNCOVERED', uncoveredKeys })}
          onInvertCompatible={keys => dispatch({ type: 'INVERT_COMPATIBLE', compatibleKeys: keys })}
          onClearAll={() => dispatch({ type: 'SET_CELLS', keys: [] })}
          onRemoveAgent={path => dispatch({ type: 'REMOVE_AGENT', path })}
          onRemoveContest={path => dispatch({ type: 'REMOVE_CONTEST', path })}
          toolbarActions={
            <button type="button" onClick={() => dispatch({ type: 'TOGGLE_AGENT', path: agents[0]!.path })}>
              恢复 Builtin
            </button>
          }
        />
      );
    }

    render(<DynamicMatrixHarness />);

    // Remove row builtin-baseline -> codex-high × CF 2050 remains selected, builtin row disappears
    await user.click(screen.getByRole('button', { name: '移除 Agent Builtin GPT-4.1 Baseline' }));
    expect(screen.queryByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');

    // Remove column ICPC EC-Final 2024 -> codex-high × CF 2050 still selected
    await user.click(screen.getByRole('button', { name: '移除 Contest ICPC EC-Final 2024' }));
    expect(screen.queryByRole('button', { name: 'codex-high × ICPC EC-Final 2024' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');

    // Toolbar action restores builtin-baseline without altering codex-high's sparse selection
    await user.click(screen.getByRole('button', { name: '恢复 Builtin' }));
    expect(screen.getByRole('button', { name: 'builtin-baseline × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');

    // Removing all remaining agents shows helpful inline empty-axis prompt (does not crash)
    await user.click(screen.getByRole('button', { name: '移除 Agent Builtin GPT-4.1 Baseline' }));
    await user.click(screen.getByRole('button', { name: '移除 Agent GPT-5.3 Codex · High' }));
    expect(screen.getByText(/当前矩阵缺少 Agent/)).toBeInTheDocument();
  });
});
