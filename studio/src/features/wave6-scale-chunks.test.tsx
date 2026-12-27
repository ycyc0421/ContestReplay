import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { BatchSummary, CatalogAgent, CatalogContest, PlanResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConfigsPage } from '@/features/configs/configs-page';
import { MAX_CHUNKED_PLAN_CELLS, NewBatchPage } from '@/features/batches/new-batch-page';
import { BatchCard } from '@/features/batches/batch-card';

function makeScaleAgents(count: number): CatalogAgent[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = String(idx + 1).padStart(3, '0');
    const isGpt = idx % 2 === 0;
    return {
      id: `agent-${n}`,
      name: `Scale Agent ${n}`,
      path: `agents/agent-${n}.toml`,
      model: isGpt ? 'gpt-5.3-codex' : 'claude-sonnet-4-5',
      vendor: isGpt ? 'openai' : 'anthropic',
      harness: 'codex',
      reasoning_effort: idx % 3 === 0 ? 'high' : 'medium',
      speed_tier: idx % 4 === 0 ? 'fast' : 'standard',
      provider: 'openai-prod',
      provider_mode: 'provider',
      provider_available: true,
      valid: true,
      issues: [],
    };
  });
}

function makeScaleContests(count: number): CatalogContest[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = String(idx + 1).padStart(3, '0');
    const platform = idx < Math.floor(count * 0.7) ? 'codeforces' : idx < Math.floor(count * 0.9) ? 'qoj' : 'local';
    return {
      id: `contest-${n}`,
      path: `contests/contest-${n}/contest.json`,
      title: `Scale Contest #${n}`,
      data_version: 1,
      judge_kind: platform,
      problem_count: 6,
      time_limit_ms: 7_200_000,
      scoring_mode: platform === 'codeforces' ? 'cf' : 'icpc',
      protocol_preset: platform === 'codeforces' ? 'cf-2h' : 'icpc-5h',
      valid: true,
      issues: [],
    };
  });
}

function renderAt(path: string, routes: Array<{ path: string; component: () => React.ReactNode }>) {
  sessionStorage.clear();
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
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 6 Scale Virtualized Catalog, Chunked Review UI & Batch Chunk Badges', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders 500 Contests and 200 Agents in ConfigLibrary with bounded DOM nodes while preserving search & filtering', async () => {
    const agents = makeScaleAgents(200);
    const contests = makeScaleContests(500);

    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });

    renderAt('/configs?tab=contests', [
      { path: '/configs', component: ConfigsPage },
      { path: '/configs/contests/new', component: () => <div>New</div> },
      { path: '/configs/contests/edit', component: () => <div>Edit</div> },
      { path: '/batches/new', component: () => <div>NewBatch</div> },
    ]);

    const cfGroupList = await screen.findByTestId('contest-group-list-codeforces');
    expect(cfGroupList).toHaveAttribute('data-virtualized', 'true');
    expect(cfGroupList).toHaveAttribute('data-total-count', '350');
    const renderedCount = Number(cfGroupList.getAttribute('data-rendered-count'));
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThan(40);

    // Search still finds an item deep in the 500-contest catalog
    const searchInput = screen.getByLabelText('搜索已有配置');
    fireEvent.change(searchInput, { target: { value: 'Scale Contest #487' } });

    await waitFor(() => {
      expect(screen.getByText('Scale Contest #487')).toBeInTheDocument();
    });

    // Clear search and check Agents tab (200 agents -> 100 per model family, virtualized)
    fireEvent.change(searchInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: /Agents/ }));
    const gptGroupList = await screen.findByTestId('agent-group-list-gpt-5.3-codex');
    expect(gptGroupList).toHaveAttribute('data-virtualized', 'true');
    expect(gptGroupList).toHaveAttribute('data-total-count', '100');
    expect(Number(gptGroupList.getAttribute('data-rendered-count'))).toBeLessThan(40);
  });

  it('keeps NewBatchPage Step 1 DOM bounded for 500 Contests & 200 Agents while tri-state group select & 选择当前结果 select ALL matching items', async () => {
    const agents = makeScaleAgents(200);
    const contests = makeScaleContests(500);

    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], error: null, busy: false });

    renderAt('/batches/new', [
      { path: '/batches/new', component: NewBatchPage },
      { path: '/configs', component: () => <div>Configs</div> },
    ]);

    const cfGroupList = await screen.findByTestId('batch-contest-group-list-codeforces');
    expect(cfGroupList).toHaveAttribute('data-virtualized', 'true');
    expect(cfGroupList).toHaveAttribute('data-total-count', '350');
    expect(Number(cfGroupList.getAttribute('data-rendered-count'))).toBeLessThan(35);

    // Clicking group tri-state checkbox selects ALL 350 Codeforces contests (not just visible windowed rows)
    const cfGroupCheckbox = screen.getByRole('checkbox', { name: '全选平台组 Codeforces' });
    fireEvent.click(cfGroupCheckbox);
    await waitFor(() => {
      expect(cfGroupCheckbox).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText('500 个结果 · 350 已选')).toBeInTheDocument();
    });

    // Clicking "选择当前结果" for Agents selects ALL 200 valid Agents (200 × 350 = 70,000 cells > 50,000 cap)
    const selectAllButtons = screen.getAllByRole('button', { name: '选择当前结果' });
    fireEvent.click(selectAllButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText('200 个结果 · 200 已选')).toBeInTheDocument();
      expect(screen.getByTestId('batch-cell-cap-notice')).toHaveTextContent(MAX_CHUNKED_PLAN_CELLS.toLocaleString());
    });
  });

  it('enforces the 50,000-cell chunked schedule cap in NewBatchPage Step 2 without calling POST /api/plan over cap', async () => {
    const agents = makeScaleAgents(200);
    const contests = makeScaleContests(500);

    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], error: null, busy: false });
    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells: [] });
    const matrixSpy = vi.spyOn(studioApi, 'matrix').mockRejectedValue(new Error('Should not call POST /api/matrix above 50,000 cells'));
    const planSpy = vi.spyOn(studioApi, 'planCells').mockRejectedValue(new Error('Should not call POST /api/plan above 50,000 cells'));

    renderAt('/batches/new', [
      { path: '/batches/new', component: NewBatchPage },
      { path: '/configs', component: () => <div>Configs</div> },
    ]);

    const cfGroupCheckbox = await screen.findByRole('checkbox', { name: '全选平台组 Codeforces' });
    fireEvent.click(cfGroupCheckbox);
    const selectAllButtons = screen.getAllByRole('button', { name: '选择当前结果' });
    fireEvent.click(selectAllButtons[0]!);

    await waitFor(() => {
      expect(screen.getByTestId('batch-cell-cap-notice')).toBeInTheDocument();
    });

    // Step 2 remains reachable so users can narrow down a >50,000 selection, but review is blocked until <= 50,000
    fireEvent.click(screen.getByRole('button', { name: '调整矩阵' }));
    const warning = await screen.findByTestId('batch-cell-cap-warning');
    expect(warning).toHaveTextContent('70,000');
    expect(warning).toHaveTextContent('50,000');
    expect(matrixSpy).not.toHaveBeenCalled();

    const reviewBtn = screen.getByRole('button', { name: /核对执行计划/ });
    expect(reviewBtn).toBeDisabled();
    fireEvent.click(reviewBtn);
    expect(planSpy).not.toHaveBeenCalled();

    // Clearing the oversized selection clears the cap warning and lets the user pick a bounded subset
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    await waitFor(() => {
      expect(screen.queryByTestId('batch-cell-cap-warning')).not.toBeInTheDocument();
    });
    const firstCell = document.querySelector('tbody button[data-state]') as HTMLButtonElement | null;
    expect(firstCell).not.toBeNull();
    fireEvent.click(firstCell!);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /核对执行计划/ })).not.toBeDisabled();
    });
  });

  it('displays multi-chunk review summary in NewBatchPage Step 3 and launches via startChunkedBatch', async () => {
    const agents = makeScaleAgents(2);
    const contests = makeScaleContests(4);
    const digest = 'a'.repeat(64);

    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], error: null, busy: false });
    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells: [] });
    vi.spyOn(studioApi, 'matrix').mockResolvedValue({
      cells: agents.flatMap(a => contests.map(c => ({ agent: a.path, contest: c.path, compatible: true }))),
    });

    const execution = {
      backend: 'vexelos-vm', topology: 'shared_vm_multi_domain', session_memory: '128m',
      kernel_sha: 'sha256:' + digest, rootfs_sha: 'sha256:' + digest,
      harness_version: '1', backend_version: '1', bin_path: '/bin/agent',
      managed: { kernel_path: '/kernel', rootfs_path: '/rootfs', accel: 'kvm' },
    } as const;
    const chunkedResponse: PlanResponse = {
      token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      chunked: true,
      chunk_group_id: 'chk_1234567890abcdef12345678',
      chunk_count: 3,
      total_cells: 8,
      total_jobs: 8,
      jobs: [
        {
          execution, image: execution.rootfs_sha,
          agent_id: 'agent-001',
          agent_name: 'Scale Agent 001',
          agent_revision: digest,
          contest_id: 'contest-001',
          contest_title: 'Scale Contest #001',
          data_version: 1,
          protocol_preset: 'cf-2h',
          protocol_sha256: digest,
        },
      ],
      chunks: [
        { chunk_index: 1, chunk_total: 3, cell_count: 3, job_count: 3 },
        { chunk_index: 2, chunk_total: 3, cell_count: 3, job_count: 3 },
        { chunk_index: 3, chunk_total: 3, cell_count: 2, job_count: 2 },
      ],
    };
    const planSpy = vi.spyOn(studioApi, 'planCells').mockResolvedValue(chunkedResponse);
    vi.spyOn(studioApi, 'preflight').mockResolvedValue({
      ok: true,
      checked_at: '2026-01-01T00:00:00.000Z',
      images: [],
      agents: [],
      contests: [],
      compatibility: [],
    });
    const launchSpy = vi.spyOn(studioApi, 'startChunkedBatch').mockResolvedValue({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      batch_ids: [
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ],
      chunk_group_id: 'chk_1234567890abcdef12345678',
      chunk_count: 3,
    });

    renderAt('/batches/new', [
      { path: '/', component: () => <div data-testid="dashboard-home">Dashboard</div> },
      { path: '/batches/new', component: NewBatchPage },
      { path: '/configs', component: () => <div>Configs</div> },
    ]);

    const selectAllButtons = await screen.findAllByRole('button', { name: '选择当前结果' });
    fireEvent.click(selectAllButtons[0]!);
    fireEvent.click(selectAllButtons[1]!);

    fireEvent.click(screen.getByRole('button', { name: '调整矩阵' }));
    const reviewBtn = await screen.findByRole('button', { name: /核对执行计划/ });
    await waitFor(() => expect(reviewBtn).not.toBeDisabled());
    fireEvent.change(await screen.findByLabelText('执行后端'), { target: { value: execution.topology } });
    expect(reviewBtn).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/VexelOS 配置/), { target: { value: JSON.stringify(execution) } });
    await waitFor(() => expect(reviewBtn).not.toBeDisabled());
    fireEvent.click(reviewBtn);
    expect(await screen.findByText(/锁定环境 · vexelos-vm · shared_vm_multi_domain/)).toBeInTheDocument();
    expect(planSpy.mock.calls[0]?.[2]).toEqual(execution);
    expect(screen.getByText(/"kernel_path":/)).toHaveTextContent('/kernel');

    const summary = await screen.findByTestId('chunked-plan-summary');
    expect(within(summary).getByText('将自动拆分为 3 个分片批次依次执行')).toBeInTheDocument();
    expect(within(summary).getByTestId('plan-chunk-item-1')).toHaveTextContent('分片 1/3');
    expect(within(summary).getByTestId('plan-chunk-item-3')).toHaveTextContent('分片 3/3');
    expect(planSpy).toHaveBeenCalledTimes(1);

    const launchButton = screen.getByRole('button', { name: /确认并启动 3 个分片批次/ });
    fireEvent.click(launchButton);

    await waitFor(() => {
      expect(launchSpy).toHaveBeenCalledWith({
        token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        concurrency: 1,
      });
    });
    expect(await screen.findByTestId('dashboard-home')).toBeInTheDocument();
  });

  it('renders subtle 分片 k/N badge on BatchCard for chunked batches and omits it for single batches', async () => {
    const chunkBatch: BatchSummary = {
      id: '8bd084e4-96b2-4b4b-8d8d-985c17b84c46',
      created_at: '2026-01-01T08:00:00.000Z',
      chunk_group_id: 'chk_aabbccddeeff001122334455',
      chunk_index: 2,
      chunk_total: 3,
      jobs: [{
        status: 'queued',
        agent_id: 'codex-high',
        agent_revision: 'a'.repeat(64),
        contest_id: 'demo-final',
        contest_title: 'Demo Final',
        data_version: 1,
        harness: 'codex',
      }],
    };
    const singleBatch: BatchSummary = {
      id: '9bd084e4-96b2-4b4b-8d8d-985c17b84c47',
      created_at: '2026-01-01T07:00:00.000Z',
      jobs: chunkBatch.jobs,
    };

    renderAt('/', [
      {
        path: '/',
        component: () => (
          <div>
            <BatchCard batch={chunkBatch} busy={false} />
            <BatchCard batch={singleBatch} busy={false} />
          </div>
        ),
      },
    ]);

    const badge = await screen.findByTestId('batch-chunk-badge');
    expect(badge).toHaveTextContent('分片 2/3');
    expect(screen.getAllByTestId('batch-chunk-badge')).toHaveLength(1);
  });
});
