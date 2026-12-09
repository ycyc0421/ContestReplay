import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { CatalogAgent, CatalogContest, CoverageCell } from '@studio-api';
import { studioApi } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createRerunHandoff } from '@/state/batch-composer.machine';
import { NewBatchPage } from '@/features/batches/new-batch-page';
import { buildCoverageRows, CoveragePanel } from './coverage-panel';

const mockAgents: CatalogAgent[] = [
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
  {
    id: 'claude-sonnet',
    name: 'Claude Sonnet 4.5',
    path: 'agents/claude-sonnet.toml',
    model: 'claude-sonnet-4-5',
    vendor: 'anthropic',
    harness: 'codex',
    speed_tier: 'standard',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'builtin-local',
    name: 'Builtin GPT-4.1',
    path: 'agents/builtin-local.toml',
    model: 'gpt-4.1',
    vendor: 'openai',
    harness: 'builtin-responses',
    speed_tier: 'standard',
    provider_available: true,
    valid: true,
    issues: [],
  },
];

const mockContests: CatalogContest[] = [
  {
    id: 'spring-local',
    path: 'contests/spring-local.json',
    title: '2026 春季内部模拟赛',
    data_version: 1,
    judge_kind: 'local',
    problem_count: 3,
    time_limit_ms: 1_800_000,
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
    time_limit_ms: 7_200_000,
    protocol_preset: 'cf-2h',
    valid: true,
    issues: [],
  },
];

const mockCoverageCells: CoverageCell[] = [
  {
    agent_id: 'codex-high',
    agent_name: 'GPT-5.3 Codex · High',
    agent_revision: 'a'.repeat(64),
    contest_id: 'spring-local',
    contest_title: '2026 春季内部模拟赛',
    data_version: 1,
    protocol_preset: 'short',
    completed_count: 1,
    void_count: 0,
    latest_status: 'completed',
    latest_run_id: '11111111-1111-4111-8111-111111111111',
    solved_count: 3,
    total_problems: 3,
    raw_score: 300,
    raw_max_score: 300,
  },
  {
    agent_id: 'codex-high',
    agent_name: 'GPT-5.3 Codex · High',
    agent_revision: 'a'.repeat(64),
    contest_id: 'cf-2050',
    contest_title: 'Codeforces Round 2050',
    data_version: 1,
    protocol_preset: 'cf-2h',
    completed_count: 0,
    void_count: 1,
    latest_status: 'void',
    latest_run_id: '22222222-2222-4222-8222-222222222222',
  },
  {
    agent_id: 'claude-sonnet',
    agent_name: 'Claude Sonnet 4.5',
    agent_revision: 'b'.repeat(64),
    contest_id: 'cf-2050',
    contest_title: 'Codeforces Round 2050',
    data_version: 1,
    protocol_preset: 'cf-2h',
    completed_count: 1,
    void_count: 0,
    latest_status: 'completed',
    latest_run_id: '33333333-3333-4333-8333-333333333333',
    solved_count: 4,
    total_problems: 6,
    raw_score: 4000,
    raw_max_score: 6000,
  },
];

function renderFlow(initialPath = '/results?tab=coverage') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute();
  const resultsRoute = createRoute({
    getParentRoute: () => root,
    path: '/results',
    component: () => <CoveragePanel />,
  });
  const newBatchRoute = createRoute({
    getParentRoute: () => root,
    path: '/batches/new',
    component: () => <NewBatchPage />,
  });
  const runsRoute = createRoute({
    getParentRoute: () => root,
    path: '/runs/$runId',
    component: () => <div>Run Detail</div>,
  });
  const configsRoute = createRoute({
    getParentRoute: () => root,
    path: '/configs',
    component: () => <div>Configs</div>,
  });
  const dashboardRoute = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => <div>Dashboard</div>,
  });
  const router = createRouter({
    routeTree: root.addChildren([dashboardRoute, resultsRoute, newBatchRoute, runsRoute, configsRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  return {
    router,
    ...render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  };
}

describe('CoveragePanel & sparse rerun handoff', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells: mockCoverageCells });
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents: mockAgents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests: mockContests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], busy: false, error: null });
    vi.spyOn(studioApi, 'matrix').mockImplementation(async (agents, contests) => ({
      cells: agents.flatMap(agent =>
        contests.map(contest => ({
          agent,
          contest,
          compatible: !(agent.includes('builtin-local') && contest.includes('cf-2050')),
          ...(agent.includes('builtin-local') && contest.includes('cf-2050')
            ? { reason: 'built-in Responses supports PDF and local answers only' }
            : {}),
        })),
      ),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('synthesizes uncovered catalog gaps while skipping incompatible builtin × remote OJ combinations', () => {
    const rows = buildCoverageRows(mockCoverageCells, mockAgents, mockContests);
    const uncovered = rows.filter(row => row.kind === 'uncovered');
    // Uncovered compatible pairs:
    // - claude-sonnet × spring-local
    // - builtin-local × spring-local
    // (builtin-local × cf-2050 is incompatible and excluded)
    expect(uncovered.map(row => `${row.agent_id}×${row.contest_id}`)).toEqual([
      'builtin-local×spring-local',
      'claude-sonnet×spring-local',
    ]);
    // Void/attention rows appear first
    expect(rows[0]!.agent_id).toBe('codex-high');
    expect(rows[0]!.contest_id).toBe('cf-2050');
    expect(rows[0]!.needsAttention).toBe(true);
  });

  it('filters status categories, selects uncovered & void rows, and hands off exact sparse cells to Step 2 Matrix', async () => {
    const user = userEvent.setup();
    renderFlow('/results?tab=coverage');

    // Wait for rows & catalog gaps to render
    await waitFor(() => {
      expect(screen.getByText('执行覆盖档案')).toBeInTheDocument();
      expect(screen.getAllByText('未跑缺口').length).toBeGreaterThanOrEqual(2);
    });

    const cta = screen.getByRole('button', { name: /带入新建批次补跑/ });
    expect(cta).toBeDisabled();
    expect(cta).toHaveTextContent('(0)');

    // Filter to 含作废 -> only 1 row visible
    await user.click(screen.getByRole('button', { name: /含作废/ }));
    expect(screen.getByRole('checkbox', { name: '选择补跑 GPT-5.3 Codex · High × Codeforces Round 2050' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: '选择补跑 Claude Sonnet 4.5 × 2026 春季内部模拟赛' })).not.toBeInTheDocument();

    // Select the void row
    await user.click(screen.getByRole('checkbox', { name: '选择补跑 GPT-5.3 Codex · High × Codeforces Round 2050' }));
    expect(cta).toHaveTextContent('(1)');

    // Switch to 未跑缺口 and select claude-sonnet × spring-local
    await user.click(screen.getByRole('button', { name: /未跑缺口/ }));
    await user.click(screen.getByRole('checkbox', { name: '选择补跑 Claude Sonnet 4.5 × 2026 春季内部模拟赛' }));
    expect(cta).toHaveTextContent('(2)');
    expect(cta).toBeEnabled();

    // Click CTA -> jumps directly to Step 2 Matrix with ONLY those 2 exact diagonal pairs selected
    await user.click(cta);

    await waitFor(() => {
      expect(screen.getByTestId('rerun-handoff-banner')).toHaveTextContent('已从覆盖率带入 2 个补跑组合');
      expect(screen.getByRole('grid', { name: '批次执行矩阵' })).toBeInTheDocument();
    });

    // Verify exact sparse selection: 2 requested cells pressed, 2 off-diagonal Cartesian cells NOT pressed!
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'claude-sonnet × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'codex-high × 2026 春季内部模拟赛' })).toHaveAttribute('aria-pressed', 'false');
      expect(screen.getByRole('button', { name: 'claude-sonnet × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'false');
    });

    // Dismissing the banner removes it cleanly
    await user.click(screen.getByRole('button', { name: '关闭补跑提示' }));
    expect(screen.queryByTestId('rerun-handoff-banner')).not.toBeInTheDocument();
  });

  it('supports one-click 全选作废/未完成 and 清空选择 presets', async () => {
    const user = userEvent.setup();
    renderFlow('/results?tab=coverage');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /全选作废\/未完成/ })).toHaveTextContent('(3)');
    });

    await user.click(screen.getByRole('button', { name: /全选作废\/未完成/ }));
    expect(screen.getByRole('button', { name: /带入新建批次补跑/ })).toHaveTextContent('(3)');

    await user.click(screen.getByRole('button', { name: '清空选择' }));
    expect(screen.getByRole('button', { name: /带入新建批次补跑/ })).toHaveTextContent('(0)');
    expect(screen.getByRole('button', { name: /带入新建批次补跑/ })).toBeDisabled();
  });

  it('shows graceful warning banner when rerun handoff references missing catalog entries', async () => {
    const token = createRerunHandoff([
      { agent_id: 'codex-high', contest_id: 'cf-2050' },
      { agent_id: 'deleted-agent', contest_id: 'cf-2050' },
    ]);

    renderFlow(`/batches/new#rerun=${token}`);

    await waitFor(() => {
      const banner = screen.getByTestId('rerun-handoff-banner');
      expect(banner).toHaveTextContent('已从覆盖率带入 1 个补跑组合');
      expect(banner).toHaveTextContent('已跳过 1 项不可用组合');
      expect(banner).toHaveTextContent('未找到 Agent「deleted-agent」');
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'codex-high × Codeforces Round 2050' })).toHaveAttribute('aria-pressed', 'true');
    });
  });
});
