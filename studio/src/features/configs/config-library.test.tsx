import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { CatalogAgent, CatalogContest, ContestItemResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConfigsPage } from './configs-page';
import { ContestEditPage, ContestNewPage } from './contest-editor-page';

const scaleAgents: CatalogAgent[] = [
  {
    id: 'codex-low-std',
    name: 'GPT-5.3 Codex · Low',
    path: 'agents/codex-low-std.toml',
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
    id: 'codex-high-ultra',
    name: 'GPT-5.3 Codex · High Ultrafast',
    path: 'agents/codex-high-ultra.toml',
    model: 'openai/gpt-5.3-codex:ultrafast',
    vendor: 'openai',
    harness: 'codex',
    reasoning_effort: 'high',
    speed_tier: 'ultrafast',
    provider: 'openai-prod',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
  },
  {
    id: 'claude-sonnet-std',
    name: 'Claude Sonnet 4.5',
    path: 'agents/claude-sonnet-std.toml',
    model: 'claude-sonnet-4-5-20250929',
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
    id: 'claude-sonnet-broken',
    name: 'Claude Sonnet Broken',
    path: 'agents/claude-sonnet-broken.toml',
    model: 'claude-sonnet-4-5',
    vendor: 'anthropic',
    harness: 'builtin-responses',
    speed_tier: 'standard',
    provider: 'anthropic-main',
    provider_mode: 'provider',
    provider_available: false,
    valid: false,
    issues: ['Provider is unavailable'],
  },
];

const scaleContests: CatalogContest[] = [
  {
    id: 'cf-2050',
    path: 'contests/cf-2050/contest.json',
    title: 'Codeforces Round 2050 (Div. 2)',
    data_version: 1,
    judge_kind: 'codeforces',
    problem_count: 6,
    time_limit_ms: 7_200_000,
    scoring_mode: 'cf',
    protocol_preset: 'cf-2h',
    valid: true,
    issues: [],
  },
  {
    id: 'cf-gym-icpc',
    path: 'contests/cf-gym-icpc/contest.json',
    title: 'CF Gym 2025 ICPC Regional',
    data_version: 1,
    judge_kind: 'codeforces',
    problem_count: 11,
    time_limit_ms: 18_000_000,
    scoring_mode: 'icpc',
    protocol_preset: 'icpc-5h',
    valid: true,
    issues: [],
  },
  {
    id: 'qoj-ec-final',
    path: 'contests/qoj-ec-final/contest.json',
    title: 'QOJ EC-Final 2025',
    data_version: 1,
    judge_kind: 'qoj',
    problem_count: 13,
    time_limit_ms: 18_000_000,
    scoring_mode: 'icpc',
    protocol_preset: 'icpc-5h',
    valid: true,
    issues: [],
  },
  {
    id: 'local-math',
    path: 'contests/local-math/contest.json',
    title: 'Local Math Archive',
    data_version: 2,
    judge_kind: 'local',
    problem_count: 4,
    time_limit_ms: 3_600_000,
    scoring_mode: 'ioi',
    protocol_preset: 'short',
    valid: true,
    issues: [],
  },
];

const sampleCfContest: ContestItemResponse = {
  path: 'contests/cf-2050/contest.json',
  contest_id: 'cf-2050',
  valid: true,
  issues: [],
  auth: { mode: 'env', handle: 'cf_bot' },
  points_known: true,
  document: {
    kind: 'contestreplay.dev/contest',
    schema_version: 2,
    contest_id: 'cf-2050',
    data_version: 1,
    title: 'Codeforces Round 2050 (Div. 2)',
    source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: 'contests/cf-2050/problems.pdf', redistribution: 'restricted' } },
    rules: { time_limit_ms: 7_200_000, max_submissions: 80, scoring_mode: 'cf', protocol_preset: 'cf-2h' },
    problems: [{ id: 'A', max_points: 500, remote_id: 'A', points_verified: true }],
    judge: { kind: 'codeforces', contest_id: 2050, auth: { mode: 'env', handle: 'cf_bot' }, languages: { cpp20: '89' }, points_known: true },
  },
};

function renderConfigsRouter(initialPath: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.capabilities, {
    schema_version: 1,
    features: {
      agent_vendor: true,
      agent_manifests: true,
      connections: true,
      native_overrides: true,
      contest_authoring: true,
      contest_upload: false,
      judge_authoring: true,
      oj_accounts: true,
    },
    manifest_formats: ['toml', 'yaml', 'json'],
    harnesses: [],
    judge_backends: [
      { kind: 'local', label: '本地精确答案', supports_authoring: true },
      { kind: 'codeforces', label: 'Codeforces', supports_authoring: true, language_presets: [{ id: 'cpp20', label: 'C++20', remote_id: '89' }] },
    ],
  });
  const root = createRootRoute({ component: () => <Outlet /> });
  const configs = createRoute({
    getParentRoute: () => root,
    path: '/configs',
    validateSearch: (search: Record<string, unknown>) => search,
    component: ConfigsPage,
  });
  const contestNew = createRoute({
    getParentRoute: () => root,
    path: '/configs/contests/new',
    validateSearch: (search: Record<string, unknown>) => search,
    component: ContestNewPage,
  });
  const contestEdit = createRoute({
    getParentRoute: () => root,
    path: '/configs/contests/edit',
    validateSearch: (search: Record<string, unknown>) => search,
    component: ContestEditPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([configs, contestNew, contestEdit]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  const view = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { ...view, router };
}

describe('ConfigLibrary Wave 4 grouped catalog & multi-dimensional filtering', () => {
  beforeEach(() => {
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents: scaleAgents });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests: scaleContests });
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({ accounts: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to grouped model-family view for Agents, supports collapse/expand, flat toggle, and multi-dimensional filter chips', async () => {
    renderConfigsRouter('/configs');

    const groupedList = await screen.findByTestId('agents-grouped-list');
    const codexGroup = within(groupedList).getByTestId('agent-group-gpt-5.3-codex');
    const claudeGroup = within(groupedList).getByTestId('agent-group-claude-sonnet-4-5');

    expect(codexGroup).toHaveTextContent('3 个变体');
    expect(claudeGroup).toHaveTextContent('2 个变体');
    expect(claudeGroup).toHaveTextContent('1 无效');

    // Collapse all groups then expand all
    fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).not.toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
    expect(await screen.findByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).toBeInTheDocument();

    // Multi-dimensional filter chips: speed_tier = fast
    const filterBar = screen.getByTestId('agent-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: 'fast' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Claude Sonnet 4.5' })).not.toBeInTheDocument();
    });

    // Clear filters and filter by status = 异常或旧版
    fireEvent.click(within(filterBar).getByRole('button', { name: '清空筛选' }));
    fireEvent.click(within(filterBar).getByRole('button', { name: /异常或旧版/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Claude Sonnet Broken' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'GPT-5.3 Codex · Low' })).not.toBeInTheDocument();
    });

    // Switch to flat view
    fireEvent.click(screen.getByRole('button', { name: '平铺' }));
    await waitFor(() => {
      expect(screen.queryByTestId('agents-grouped-list')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Claude Sonnet Broken' })).toBeInTheDocument();
    });
  });

  it('groups Contests by platform, filters by platform + scoring mode, and preserves filter & view state across Contest editor navigation', async () => {
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(sampleCfContest);
    const { router } = renderConfigsRouter('/configs?tab=contests');

    const groupedList = await screen.findByTestId('contests-grouped-list');
    const cfGroup = within(groupedList).getByTestId('contest-group-codeforces');
    expect(cfGroup).toHaveTextContent('2 场赛事');
    expect(cfGroup).toHaveTextContent('1 CF');
    expect(cfGroup).toHaveTextContent('1 ICPC');

    const filterBar = screen.getByTestId('contest-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: /Codeforces/ }));
    fireEvent.click(within(filterBar).getByRole('button', { name: 'CF' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Codeforces Round 2050 (Div. 2)' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'CF Gym 2025 ICPC Regional' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'QOJ EC-Final 2025' })).not.toBeInTheDocument();
    });

    // Navigate into full-width Contest editor and return back -> platform & scoring filters persist!
    fireEvent.click(screen.getByRole('button', { name: '编辑 cf-2050' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs/contests/edit');
    });
    fireEvent.click(await screen.findByRole('button', { name: '返回配置库' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({
        tab: 'contests',
        platform: 'codeforces',
        scoring: 'cf',
      });
    });
    expect(screen.getByRole('button', { name: 'Codeforces Round 2050 (Div. 2)' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'QOJ EC-Final 2025' })).not.toBeInTheDocument();
  });

  it('preserves Agents-tab filters (speed, harness, status=attention, view, q) across 新建 Contest -> 返回配置库 and surfaces unready group badges', async () => {
    const agentsWithUnready: CatalogAgent[] = [
      ...scaleAgents,
      {
        id: 'codex-unready-fast',
        name: 'GPT-5.3 Codex · Unready Fast',
        path: 'agents/codex-unready-fast.toml',
        model: 'gpt-5.3-codex',
        vendor: 'openai',
        harness: 'codex',
        reasoning_effort: 'medium',
        speed_tier: 'fast',
        provider: 'openai-missing',
        provider_mode: 'provider',
        provider_available: false,
        valid: true,
        issues: [],
      },
    ];
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents: agentsWithUnready });

    const { router } = renderConfigsRouter('/configs');

    // Valid agent with unready provider surfaces a warning badge on the model-family group header
    const groupedList = await screen.findByTestId('agents-grouped-list');
    const codexGroup = within(groupedList).getByTestId('agent-group-gpt-5.3-codex');
    expect(codexGroup).toHaveTextContent('1 未就绪');

    // Apply multi-dimensional Agents filters + flat view + search query
    const filterBar = screen.getByTestId('agent-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: /异常或旧版/ }));
    fireEvent.click(within(filterBar).getByRole('button', { name: 'fast' }));
    fireEvent.click(within(filterBar).getByRole('button', { name: 'codex' }));
    fireEvent.click(screen.getByRole('button', { name: '平铺' }));
    fireEvent.change(screen.getByLabelText('搜索已有配置'), { target: { value: 'Unready' } });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'GPT-5.3 Codex · Unready Fast' })).toBeInTheDocument();
    });

    // Click 新建 Contest from the Agents tab, then click 返回配置库 without saving
    fireEvent.click(screen.getByRole('button', { name: '新建 Contest' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs/contests/new');
      expect(router.state.location.search).toMatchObject({
        returnTab: 'agents',
        returnQ: 'Unready',
        returnView: 'flat',
        returnSpeed: 'fast',
        returnHarness: 'codex',
        returnStatus: 'attention',
      });
    });

    fireEvent.click(await screen.findByRole('button', { name: '返回配置库' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({
        tab: 'agents',
        q: 'Unready',
        view: 'flat',
        speed: 'fast',
        harness: 'codex',
        status: 'attention',
      });
    });
    expect(screen.getByRole('button', { name: 'GPT-5.3 Codex · Unready Fast' })).toBeInTheDocument();
  });
});
