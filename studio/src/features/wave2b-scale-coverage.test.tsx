import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { CatalogAgent, CatalogContest, CoverageCell } from '@studio-api';
import { studioApi } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  buildCoverageRows,
  COVERAGE_PAGE_SIZE,
  CoveragePanel,
  isKnownIncompatible,
} from '@/features/results/coverage-panel';
import {
  ExecutionMatrix,
  MATRIX_COL_PAGE_SIZE,
  MATRIX_ROW_PAGE_SIZE,
  summarizeCellCoverage,
} from '@/features/batches/execution-matrix';
import { deriveCatalogCompatibility, NewBatchPage } from '@/features/batches/new-batch-page';
import { cellKey, createRerunHandoff } from '@/state/batch-composer.machine';

function makeAgent(id: string, overrides: Partial<CatalogAgent> = {}): CatalogAgent {
  return {
    id,
    name: `Agent ${id}`,
    path: `agents/${id}.toml`,
    model: 'gpt-5.3-codex',
    vendor: 'openai',
    harness: 'codex',
    provider: 'openai-prod',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
    ...overrides,
  };
}

function makeContest(id: string, overrides: Partial<CatalogContest> = {}): CatalogContest {
  return {
    id,
    path: `contests/${id}/contest.json`,
    title: `Contest ${id}`,
    data_version: 1,
    judge_kind: 'local',
    problem_count: 3,
    time_limit_ms: 900_000,
    scoring_mode: 'icpc',
    protocol_preset: 'short',
    valid: true,
    issues: [],
    ...overrides,
  };
}

function renderWithRouter(initialPath: string, routes: Array<{ path: string; component: () => React.ReactNode }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({ component: () => <Outlet /> });
  const childRoutes = routes.map(r =>
    createRoute({
      getParentRoute: () => root,
      path: r.path,
      validateSearch: (search: Record<string, unknown>) => search,
      component: r.component,
    }),
  );
  const router = createRouter({
    routeTree: root.addChildren(childRoutes),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 2B F-12: revision-aware coverage, compatibility, and ~1,000-contest frontend scale', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('treats edited Agent (effective_sha256 mismatch) and edited Contest (contest_revision mismatch) as uncovered in CoveragePanel and ExecutionMatrix', () => {
    const revA1 = 'a'.repeat(64);
    const revA2 = 'b'.repeat(64);
    const revC1 = 'c'.repeat(64);
    const revC2 = 'd'.repeat(64);

    const agentEdited = makeAgent('codex-a', { effective_sha256: revA2, profile_sha256: revA2 });
    const agentCurrent = makeAgent('codex-b', { effective_sha256: revA1, profile_sha256: revA1 });
    const contestCurrent = makeContest('round-1', { contest_revision: revC1 });
    const contestEdited = makeContest('round-2', { contest_revision: revC2 });

    const cells: CoverageCell[] = [
      // Stale agent revision for codex-a × round-1
      {
        agent_id: 'codex-a',
        agent_revision: revA1,
        contest_id: 'round-1',
        contest_revision: revC1,
        data_version: 1,
        protocol_preset: 'short',
        completed_count: 1,
        void_count: 0,
        latest_status: 'completed',
        solved_count: 3,
        total_problems: 3,
      },
      // Matching revision for codex-b × round-1
      {
        agent_id: 'codex-b',
        agent_revision: revA1,
        contest_id: 'round-1',
        contest_revision: revC1,
        data_version: 1,
        protocol_preset: 'short',
        completed_count: 1,
        void_count: 0,
        latest_status: 'completed',
        solved_count: 2,
        total_problems: 3,
      },
      // Stale contest revision for codex-b × round-2
      {
        agent_id: 'codex-b',
        agent_revision: revA1,
        contest_id: 'round-2',
        contest_revision: revC1,
        data_version: 1,
        protocol_preset: 'short',
        completed_count: 1,
        void_count: 0,
        latest_status: 'completed',
        solved_count: 1,
        total_problems: 3,
      },
    ];

    // ExecutionMatrix summarizeCellCoverage
    expect(summarizeCellCoverage(agentEdited, contestCurrent, cells).completedCount).toBe(0);
    expect(summarizeCellCoverage(agentCurrent, contestCurrent, cells).completedCount).toBe(1);
    expect(summarizeCellCoverage(agentCurrent, contestEdited, cells).completedCount).toBe(0);

    // CoveragePanel buildCoverageRows marks edited pairs as uncovered gaps
    const rows = buildCoverageRows(cells, [agentEdited, agentCurrent], [contestCurrent, contestEdited]);
    const uncoveredKeys = new Set(rows.filter(r => r.kind === 'uncovered').map(r => `${r.agent_id}×${r.contest_id}`));
    expect(uncoveredKeys.has('codex-a×round-1')).toBe(true);
    expect(uncoveredKeys.has('codex-b×round-2')).toBe(true);
    expect(uncoveredKeys.has('codex-a×round-2')).toBe(true);
    expect(uncoveredKeys.has('codex-b×round-1')).toBe(false);
  });

  it('treats builtin-responses × local contest with attachment_count > 0 as incompatible in CoveragePanel and NewBatchPage', () => {
    const builtinAgent = makeAgent('builtin-1', { harness: 'builtin-responses' });
    const codexAgent = makeAgent('codex-1', { harness: 'codex' });
    const localWithAtt = makeContest('local-att', { judge_kind: 'local', attachment_count: 2 });
    const localNoAtt = makeContest('local-plain', { judge_kind: 'local', attachment_count: 0 });

    expect(isKnownIncompatible(builtinAgent, localWithAtt)).toBe(true);
    expect(isKnownIncompatible(builtinAgent, localNoAtt)).toBe(false);
    expect(isKnownIncompatible(codexAgent, localWithAtt)).toBe(false);

    expect(deriveCatalogCompatibility(builtinAgent, localWithAtt).compatible).toBe(false);
    expect(deriveCatalogCompatibility(builtinAgent, localNoAtt).compatible).toBe(true);

    const rows = buildCoverageRows([], [builtinAgent, codexAgent], [localWithAtt, localNoAtt]);
    const uncovered = rows.filter(r => r.kind === 'uncovered').map(r => `${r.agent_id}×${r.contest_id}`);
    expect(uncovered).not.toContain('builtin-1×local-att');
    expect(uncovered).toContain('builtin-1×local-plain');
    expect(uncovered).toContain('codex-1×local-att');
  });

  it('indexes and paginates large CoveragePanel datasets (2,500 rows) with bounded DOM nodes', async () => {
    const agents = Array.from({ length: 25 }, (_, i) => makeAgent(`a-${i}`));
    const contests = Array.from({ length: 100 }, (_, i) => makeContest(`c-${i}`));
    const cells: CoverageCell[] = Array.from({ length: 500 }, (_, i) => ({
      agent_id: `a-${i % 25}`,
      agent_revision: 'e'.repeat(64),
      contest_id: `c-${Math.floor(i / 25)}`,
      data_version: 1,
      protocol_preset: 'short',
      completed_count: 1,
      void_count: 0,
      latest_status: 'completed',
    }));

    const startMs = performance.now();
    const rows = buildCoverageRows(cells, agents, contests);
    const elapsedMs = performance.now() - startMs;
    expect(rows.length).toBe(2500);
    expect(elapsedMs).toBeLessThan(1000);

    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells });
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });

    const { container } = renderWithRouter('/results', [
      { path: '/results', component: CoveragePanel },
      { path: '/batches/new', component: () => <div>Batch</div> },
      { path: '/runs/$runId', component: () => <div>Run</div> },
    ]);

    await waitFor(() => {
      expect(screen.getByText(/显示第 1–100 \/ 共 2,500 条/)).toBeInTheDocument();
    });
    expect(container.querySelectorAll('tbody tr').length).toBe(COVERAGE_PAGE_SIZE);

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => {
      expect(screen.getByText(/显示第 101–200 \/ 共 2,500 条/)).toBeInTheDocument();
    });
  });

  it('windows ExecutionMatrix DOM nodes for large matrices while keeping selection & pagination working', () => {
    const agents = Array.from({ length: 40 }, (_, i) => makeAgent(`a-${i}`));
    const contests = Array.from({ length: 50 }, (_, i) => makeContest(`c-${i}`));
    const compatibility = new Map(
      agents.flatMap(a => contests.map(c => [cellKey(a.path, c.path), { agent: a.path, contest: c.path, compatible: true }])),
    );

    const { container } = render(
      <ExecutionMatrix
        agents={agents}
        contests={contests}
        selectedCells={new Set([cellKey(agents[0]!.path, contests[0]!.path)])}
        compatibility={compatibility}
        coverageCells={[]}
        coverageStatus="ready"
        repeats={1}
        isLoading={false}
        onToggleCell={() => {}}
        onSetCellValue={() => {}}
        onToggleRow={() => {}}
        onToggleColumn={() => {}}
        onSelectAllCompatible={() => {}}
        onSelectUncovered={() => {}}
        onInvertCompatible={() => {}}
        onClearAll={() => {}}
      />,
    );

    expect(container.querySelector('[data-matrix-pagination="true"]')).toBeTruthy();
    expect(container.querySelectorAll('tbody button[data-state]').length).toBe(MATRIX_ROW_PAGE_SIZE * MATRIX_COL_PAGE_SIZE);
    expect(screen.getByText('Contest 列 1–24 / 50')).toBeInTheDocument();
    expect(screen.getByText('Agent 行 1–25 / 40')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下页列' }));
    expect(screen.getByText('Contest 列 25–48 / 50')).toBeInTheDocument();
  });

  it('unblocks NewBatchPage when agents × contests > 50,000 without calling POST /api/matrix', async () => {
    // 60 agents × 1,000 contests = 60,000 axis cells (> 50,000 server matrix cap)
    const agents = Array.from({ length: 60 }, (_, i) => makeAgent(`a-${String(i).padStart(3, '0')}`));
    const contests = Array.from({ length: 1_000 }, (_, i) => makeContest(`c-${String(i).padStart(4, '0')}`));

    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], error: null, busy: false });
    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells: [] });
    const matrixSpy = vi.spyOn(studioApi, 'matrix').mockRejectedValue(new Error('Should not call POST /api/matrix above 50,000 cells'));

    // Seed sparse selection referencing all 60 agents and all 1,000 contests (1,000 diagonal pairs)
    const sparsePairs = contests.map((c, idx) => {
      const a = agents[idx % agents.length]!;
      return {
        agent_id: a.id,
        agent_path: a.path,
        contest_id: c.id,
        contest_path: c.path,
        data_version: c.data_version,
      };
    });
    const token = createRerunHandoff(sparsePairs);

    renderWithRouter(`/batches/new#rerun=${token}`, [
      { path: '/batches/new', component: NewBatchPage },
      { path: '/', component: () => <div>Home</div> },
    ]);

    await waitFor(() => {
      expect(screen.getByText(/大矩阵窗口视图/)).toBeInTheDocument();
    });
    expect(matrixSpy).not.toHaveBeenCalled();

    const reviewBtn = screen.getByRole('button', { name: '核对执行计划' });
    await waitFor(() => {
      expect(reviewBtn).not.toBeDisabled();
    });
  });

  it('R2-01: matches real CoverageCells where agent_revision != profile_sha256/effective_sha256, and flags profile_sha256, effective_sha256, or contest_revision edits as uncovered', () => {
    const revForHash = 'f'.repeat(64);
    const profBuiltin1 = '1'.repeat(64);
    const profBuiltin2 = '2'.repeat(64);
    const effBuiltin = '3'.repeat(64);
    const profCodex1 = '4'.repeat(64);
    const effCodex1 = '5'.repeat(64);
    const effCodex2 = '6'.repeat(64);
    const contestRev1 = '7'.repeat(64);
    const contestRev2 = '8'.repeat(64);

    const builtinAgent = makeAgent('builtin-a', {
      harness: 'builtin-responses',
      profile_sha256: profBuiltin1,
      effective_sha256: effBuiltin,
    });
    const codexAgent = makeAgent('codex-a', {
      harness: 'codex',
      profile_sha256: profCodex1,
      effective_sha256: effCodex1,
    });
    const contest1 = makeContest('round-real', { contest_revision: contestRev1 });

    // Realistic CoverageCells from GET /api/coverage: agent_revision is revisionFor(...) != profile/effective digests
    const cells: CoverageCell[] = [
      {
        agent_id: 'builtin-a',
        agent_revision: revForHash,
        profile_sha256: profBuiltin1,
        effective_sha256: effBuiltin,
        contest_id: 'round-real',
        contest_revision: contestRev1,
        data_version: 1,
        protocol_preset: 'short',
        completed_count: 1,
        void_count: 0,
        latest_status: 'completed',
        solved_count: 3,
        total_problems: 3,
      },
      {
        agent_id: 'codex-a',
        agent_revision: revForHash,
        profile_sha256: profCodex1,
        effective_sha256: effCodex1,
        contest_id: 'round-real',
        contest_revision: contestRev1,
        data_version: 1,
        protocol_preset: 'short',
        completed_count: 1,
        void_count: 0,
        latest_status: 'completed',
        solved_count: 2,
        total_problems: 3,
      },
    ];

    // 1. Unedited agents & contest MUST be recognized as covered in both ExecutionMatrix and CoveragePanel
    expect(summarizeCellCoverage(builtinAgent, contest1, cells).completedCount).toBe(1);
    expect(summarizeCellCoverage(codexAgent, contest1, cells).completedCount).toBe(1);
    const rowsMatched = buildCoverageRows(cells, [builtinAgent, codexAgent], [contest1]);
    expect(rowsMatched.filter(r => r.kind === 'uncovered')).toHaveLength(0);
    expect(rowsMatched.find(r => r.agent_id === 'builtin-a')?.agent_path).toBe(builtinAgent.path);
    expect(rowsMatched.find(r => r.agent_id === 'codex-a')?.agent_path).toBe(codexAgent.path);

    // 2. Editing builtin-responses model/temperature changes profile_sha256 while effective_sha256 stays identical -> MUST become uncovered
    const builtinModelEdited = makeAgent('builtin-a', {
      harness: 'builtin-responses',
      profile_sha256: profBuiltin2,
      effective_sha256: effBuiltin,
    });
    expect(summarizeCellCoverage(builtinModelEdited, contest1, cells).completedCount).toBe(0);
    const rowsBuiltinEdited = buildCoverageRows(cells, [builtinModelEdited, codexAgent], [contest1]);
    expect(rowsBuiltinEdited.filter(r => r.kind === 'uncovered').map(r => `${r.agent_id}×${r.contest_id}`)).toEqual([
      'builtin-a×round-real',
    ]);

    // 3. Editing codex native_config changes effective_sha256 -> MUST become uncovered
    const codexEffectiveEdited = makeAgent('codex-a', {
      harness: 'codex',
      profile_sha256: profCodex1,
      effective_sha256: effCodex2,
    });
    expect(summarizeCellCoverage(codexEffectiveEdited, contest1, cells).completedCount).toBe(0);
    const rowsCodexEdited = buildCoverageRows(cells, [builtinAgent, codexEffectiveEdited], [contest1]);
    expect(rowsCodexEdited.filter(r => r.kind === 'uncovered').map(r => `${r.agent_id}×${r.contest_id}`)).toEqual([
      'codex-a×round-real',
    ]);

    // 4. Editing contest changes contest_revision -> MUST become uncovered for both agents
    const contestEdited = makeContest('round-real', { contest_revision: contestRev2 });
    expect(summarizeCellCoverage(builtinAgent, contestEdited, cells).completedCount).toBe(0);
    expect(summarizeCellCoverage(codexAgent, contestEdited, cells).completedCount).toBe(0);
    const rowsContestEdited = buildCoverageRows(cells, [builtinAgent, codexAgent], [contestEdited]);
    expect(rowsContestEdited.filter(r => r.kind === 'uncovered').map(r => `${r.agent_id}×${r.contest_id}`).sort()).toEqual([
      'builtin-a×round-real',
      'codex-a×round-real',
    ]);
  });

  it('steps CoveragePanel pagination from clamped currentPage after filter shrinks total pages', async () => {
    const agents = Array.from({ length: 10 }, (_, i) => makeAgent(`pa-${i}`));
    const contests = Array.from({ length: 60 }, (_, i) => makeContest(`pc-${i}`));
    // 250 completed cells + 350 uncovered rows = 600 total rows (6 pages in 'all', 3 pages in 'completed')
    const cells: CoverageCell[] = Array.from({ length: 250 }, (_, i) => ({
      agent_id: `pa-${i % 10}`,
      agent_revision: 'f'.repeat(64),
      contest_id: `pc-${Math.floor(i / 10)}`,
      data_version: 1,
      protocol_preset: 'short',
      completed_count: 1,
      void_count: 0,
      latest_status: 'completed',
    }));

    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells });
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });

    renderWithRouter('/results', [
      { path: '/results', component: CoveragePanel },
      { path: '/batches/new', component: () => <div>Batch</div> },
      { path: '/runs/$runId', component: () => <div>Run</div> },
    ]);

    await waitFor(() => {
      expect(screen.getByText('1 / 6')).toBeInTheDocument();
    });

    // Advance to page 6 / 6 (raw page = 5)
    for (let i = 0; i < 5; i++) {
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    }
    expect(screen.getByText('6 / 6')).toBeInTheDocument();

    // Filter to 'completed' (250 rows -> 3 pages, currentPage clamped to 2 => '3 / 3')
    fireEvent.click(screen.getByRole('button', { name: /已完赛/ }));
    await waitFor(() => {
      expect(screen.getByText('3 / 3')).toBeInTheDocument();
    });

    // Single click on '上一页' must immediately move from 3 / 3 to 2 / 3 (not silently decrement raw 5 -> 4)
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    expect(screen.getByText('2 / 3')).toBeInTheDocument();
  });
});
