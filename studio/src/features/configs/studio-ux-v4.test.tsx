import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { ContestItemResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { AgentForm } from './agent-form';
import { ContestForm } from './contest-form';

const mockCapabilities = {
  schema_version: 1 as const,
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
  manifest_formats: ['toml', 'yaml', 'json'] as ('toml' | 'yaml' | 'json')[],
  harnesses: [
    {
      id: 'codex',
      label: 'Codex',
      version: '0.170.0',
      native_format: 'toml' as const,
      supports_overrides: true,
      fields: [
        {
          id: 'reasoning_effort',
          label: '推理强度',
          kind: 'select' as const,
          required: false,
          default: 'default',
          options: [{ value: 'default', label: '使用模型默认值' }, { value: 'high', label: 'high' }],
        },
        // Even if a legacy capability payload sends service_tier, AgentForm must never show a duplicate speed dropdown.
        {
          id: 'service_tier',
          label: '服务档位',
          kind: 'select' as const,
          required: false,
          default: 'default',
          options: [{ value: 'default', label: 'default' }, { value: 'fast', label: 'fast' }],
        },
      ],
    },
  ],
  judge_backends: [
    { kind: 'local', label: '本地精确答案', supports_authoring: true },
    {
      kind: 'codeforces',
      label: 'Codeforces',
      supports_authoring: true,
      language_presets: [
        { id: 'cpp20', label: 'C++20', remote_id: '89' },
        { id: 'pypy3', label: 'PyPy 3', remote_id: '70' },
      ],
    },
  ],
};

function renderWithProviders(element: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.capabilities, mockCapabilities);
  const root = createRootRoute();
  const route = createRoute({ getParentRoute: () => root, path: '/', component: () => element });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('Studio UX v4 form ergonomics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AgentForm shows a single speed selector and collapses vendor/native/preview under advanced section', async () => {
    vi.spyOn(studioApi, 'providers').mockResolvedValue({ providers: [] });
    renderWithProviders(<AgentForm />);

    expect(await screen.findByLabelText('Agent ID')).toBeInTheDocument();
    expect(screen.getByText('速度档位')).toBeInTheDocument();
    expect(screen.queryByText('服务档位')).not.toBeInTheDocument();
    expect(screen.queryByText('模型厂商')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /高级选项与配置预览/ }));
    expect(await screen.findByText('模型厂商')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成脱敏预览' })).toBeInTheDocument();
  });

  it('ContestForm unlocks all 4 steps in edit mode, hides raw contest.json path, uses 3-way auth, and unifies problem table + preset matching', async () => {
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({
      accounts: [{
        id: 'cf-main',
        label: 'CF Main',
        platform: 'codeforces',
        handle: 'bot_main',
        pool: 'default',
        transport: 'cookie',
        backend: 'file',
        ready: true,
        created_at: '2025-01-01T00:00:00.000Z',
        updated_at: '2025-01-01T00:00:00.000Z',
      }],
    });

    const initialContest: ContestItemResponse = {
      path: 'contests/cf-2050/contest.json',
      contest_id: 'cf-2050',
      valid: true,
      issues: [],
      auth: { mode: 'account', account_id: 'cf-main' },
      points_known: false,
      document: {
        schema_version: 2,
        contest_id: 'cf-2050',
        data_version: 1,
        title: 'Codeforces 2050',
        source: { name: 'Codeforces' },
        materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
        problems: [{ id: 'A', max_points: 500, remote_id: '1A' }],
        judge: {
          kind: 'codeforces',
          contest_id: 2050,
          auth: { mode: 'account', account_id: 'cf-main' },
          languages: { py3: '70' },
          points_known: false,
        },
      },
    };

    renderWithProviders(<ContestForm initial={initialContest} />);

    // Step 0 has no raw "清单保存为" input in main flow
    expect(await screen.findByLabelText('Contest ID')).toBeDisabled();
    expect(screen.queryByLabelText('清单保存为')).not.toBeInTheDocument();

    // All 4 step buttons are enabled immediately in edit mode: 1-click jump straight to Step 2
    const step2Btn = screen.getByRole('button', { name: /判题配置/ });
    expect(step2Btn).not.toBeDisabled();
    fireEvent.click(step2Btn);

    // Unified table shows PDF 题号 | 远端题号 | 满分 headers and populated remote_id
    expect(await screen.findByText('PDF 题号')).toBeInTheDocument();
    expect(screen.getByText('远端题号')).toBeInTheDocument();
    expect(screen.getByLabelText('远程题目 1 远端题号')).toHaveValue('1A');

    // Canonical 3-way auth renders ONLY the active mode's field (no simultaneous Handle + Pool)
    expect(screen.getByRole('tab', { name: '已登记 OJ 账号', selected: true })).toBeInTheDocument();
    expect(screen.queryByLabelText('专用用户名（Handle）')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('账号池')).not.toBeInTheDocument();

    // Human-readable points verification wording (zero raw points_known jargon)
    expect(screen.getByText('待核对满分')).toBeInTheDocument();
    expect(screen.queryByText(/points_known/)).not.toBeInTheDocument();

    // Language preset highlights by remote_id even when legacy key is 'py3' instead of 'pypy3'
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /PyPy 3/ })).toHaveAttribute('aria-pressed', 'true');
    });

    // Raw JSON inputs are tucked inside collapsed section
    expect(screen.queryByLabelText('语言映射 JSON')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('题号映射 problem_map')).not.toBeInTheDocument();
  });
});
