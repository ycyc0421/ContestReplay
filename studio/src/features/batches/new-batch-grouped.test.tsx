import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { CatalogAgent, CatalogContest } from '@studio-api';
import { studioApi } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NewBatchPage } from './new-batch-page';

const agents: CatalogAgent[] = [
  {
    id: 'codex-low',
    name: 'GPT-5.3 Codex · Low',
    path: 'agents/codex-low.toml',
    model: 'gpt-5.3-codex',
    vendor: 'openai',
    harness: 'codex',
    reasoning_effort: 'low',
    speed_tier: 'standard',
    provider: 'openai-prod',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'codex-high-fast',
    name: 'GPT-5.3 Codex · High Fast',
    path: 'agents/codex-high-fast.toml',
    model: 'gpt-5.3-codex',
    vendor: 'openai',
    harness: 'codex',
    reasoning_effort: 'high',
    speed_tier: 'fast',
    provider: 'openai-prod',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'claude-med',
    name: 'Claude Sonnet 4.5 · Med',
    path: 'agents/claude-med.toml',
    model: 'claude-sonnet-4-5',
    vendor: 'anthropic',
    harness: 'codex',
    reasoning_effort: 'medium',
    speed_tier: 'standard',
    provider: 'anthropic-main',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'claude-high-ultra',
    name: 'Claude Sonnet 4.5 · High Ultra',
    path: 'agents/claude-high-ultra.toml',
    model: 'claude-sonnet-4-5',
    vendor: 'anthropic',
    harness: 'codex',
    reasoning_effort: 'high',
    speed_tier: 'ultrafast',
    provider: 'anthropic-main',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
  },
];

const contests: CatalogContest[] = [
  {
    id: 'cf-2050',
    path: 'contests/cf-2050/contest.json',
    title: 'Codeforces Round 2050',
    data_version: 1,
    judge_kind: 'codeforces',
    problem_count: 6,
    time_limit_ms: 7_200_000,
    scoring_mode: 'cf',
    valid: true,
    issues: [],
  },
  {
    id: 'cf-2051',
    path: 'contests/cf-2051/contest.json',
    title: 'Codeforces Round 2051',
    data_version: 1,
    judge_kind: 'codeforces',
    problem_count: 5,
    time_limit_ms: 7_200_000,
    scoring_mode: 'cf',
    valid: true,
    issues: [],
  },
  {
    id: 'qoj-final',
    path: 'contests/qoj-final/contest.json',
    title: 'QOJ EC-Final',
    data_version: 1,
    judge_kind: 'qoj',
    problem_count: 13,
    time_limit_ms: 18_000_000,
    scoring_mode: 'icpc',
    valid: true,
    issues: [],
  },
];

function renderNewBatch() {
  sessionStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRootRoute({ component: () => <Outlet /> });
  const batchRoute = createRoute({
    getParentRoute: () => root,
    path: '/batches/new',
    validateSearch: (search: Record<string, unknown>) => search,
    component: NewBatchPage,
  });
  const configsRoute = createRoute({
    getParentRoute: () => root,
    path: '/configs',
    component: () => <div>Configs</div>,
  });
  const router = createRouter({
    routeTree: root.addChildren([batchRoute, configsRoute]),
    history: createMemoryHistory({ initialEntries: ['/batches/new'] }),
  });

  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('NewBatchPage Wave 4 grouped selection & Step 2 grouped quick pickers', () => {
  beforeEach(() => {
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests });
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ batches: [], busy: false, error: null });
    vi.spyOn(studioApi, 'coverage').mockResolvedValue({ cells: [] });
    vi.spyOn(studioApi, 'matrix').mockImplementation(async (agentPaths, contestPaths) => ({
      cells: agentPaths.flatMap(agent => contestPaths.map(contest => ({ agent, contest, compatible: true }))),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('supports tri-state group checkboxes in Step 1 and 1-click 全选本组 inside Step 2 grouped pickers', async () => {
    renderNewBatch();

    const agentGrouped = await screen.findByTestId('batch-agents-grouped-list');
    const codexCheckbox = within(agentGrouped).getByRole('checkbox', { name: '全选模型组 gpt-5.3-codex' });
    expect(codexCheckbox).toHaveAttribute('aria-checked', 'false');

    // Selecting 1 item makes the group checkbox indeterminate ("mixed")
    fireEvent.click(within(agentGrouped).getByRole('checkbox', { name: /GPT-5\.3 Codex · Low/ }));
    expect(codexCheckbox).toHaveAttribute('aria-checked', 'mixed');

    // Clicking the indeterminate group checkbox selects the entire model family in 1 click
    fireEvent.click(codexCheckbox);
    expect(codexCheckbox).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('2 Agents · 0 Contests')).toBeInTheDocument();

    // Click CF platform group checkbox to select both Codeforces rounds in 1 click
    const contestGrouped = screen.getByTestId('batch-contests-grouped-list');
    const cfCheckbox = within(contestGrouped).getByRole('checkbox', { name: '全选平台组 Codeforces' });
    fireEvent.click(cfCheckbox);
    expect(cfCheckbox).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('2 Agents · 2 Contests')).toBeInTheDocument();

    // Proceed to Step 2 Matrix and open grouped in-place Agent picker
    fireEvent.click(screen.getByRole('button', { name: '调整矩阵' }));
    const agentPickerBtn = await screen.findByRole('button', { name: /调整 Agent/ });
    fireEvent.click(agentPickerBtn);

    const pickerList = await screen.findByTestId('matrix-agent-picker-list');
    const claudeGroup = within(pickerList).getByTestId('matrix-agent-group-claude-sonnet-4-5');
    fireEvent.click(within(claudeGroup).getByRole('button', { name: '全选本组 claude-sonnet-4-5' }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '4 个 Agent × 2 场 Contest' })).toBeInTheDocument();
    });
  });
});
