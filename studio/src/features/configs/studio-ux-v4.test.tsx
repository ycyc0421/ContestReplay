import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { AgentItemResponse, ContestItemResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ProvidersPage } from '@/features/providers/providers-page';
import { formatSecondaryMetric, secondaryHeaderFor } from '@/features/results/results-page';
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
    {
      kind: 'qoj',
      label: 'QOJ',
      supports_authoring: true,
      language_presets: [
        { id: 'cpp20', label: 'C++20', remote_id: 'C++20' },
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

  it('[P1-1] ProvidersPage edit preserves undefined supports_fast/supports_ultrafast when only label changes', async () => {
    const legacyProvider = {
      id: 'openai-legacy',
      label: 'Legacy OpenAI',
      protocol: 'responses' as const,
      base_url: 'https://api.openai.com/v1',
      credential_ref: '11111111-1111-4111-8111-111111111111',
      approved_origin: 'https://api.openai.com',
      backend: 'file' as const,
      credential_available: true,
    };
    vi.spyOn(studioApi, 'providers').mockResolvedValue({ providers: [legacyProvider] });
    const updateSpy = vi.spyOn(studioApi, 'updateProvider').mockResolvedValue({ ...legacyProvider, label: 'Renamed OpenAI' });

    renderWithProviders(<ProvidersPage />);
    const editBtn = await screen.findByRole('button', { name: '编辑 Legacy OpenAI' });
    fireEvent.click(editBtn);

    const fastBox = await screen.findByLabelText(/支持 Fast 档位/) as HTMLInputElement;
    const ultraBox = screen.getByLabelText(/支持 Ultrafast 档位/) as HTMLInputElement;
    expect(fastBox.checked).toBe(true);
    expect(ultraBox.checked).toBe(true);

    const labelInput = screen.getByLabelText('显示名称');
    fireEvent.change(labelInput, { target: { value: 'Renamed OpenAI' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const [, patchPayload] = updateSpy.mock.calls[0]!;
    expect(patchPayload.label).toBe('Renamed OpenAI');
    expect(patchPayload.supports_fast).toBeUndefined();
    expect(patchPayload.supports_ultrafast).toBeUndefined();
  });

  it('[P1-2] AgentForm maps legacy harness.options.service_tier and preserves explicit non-derived override on round-trip', async () => {
    vi.spyOn(studioApi, 'providers').mockResolvedValue({
      providers: [{
        id: 'openai-main',
        label: 'OpenAI',
        protocol: 'responses',
        base_url: 'https://api.openai.com/v1',
        credential_ref: '11111111-1111-4111-8111-111111111111',
        approved_origin: 'https://api.openai.com',
        backend: 'file',
        credential_available: true,
      }],
    });
    const updateSpy = vi.spyOn(studioApi, 'updateAgent').mockResolvedValue({ path: 'agents/legacy-priority.toml' });

    // Case A: legacy manifest with harness.options.service_tier = 'priority' and no speed_tier -> maps to speed_tier: 'ultrafast'
    const priorityInitial: AgentItemResponse = {
      path: 'agents/legacy-priority.toml',
      format: 'toml',
      valid: true,
      issues: [],
      id: 'legacy-priority',
      model: 'gpt-5.3-codex',
      harness: 'codex',
      provider: 'openai-main',
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'legacy-priority',
        name: 'Legacy Priority',
        model: 'gpt-5.3-codex',
        provider: 'openai-main',
        harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high', service_tier: 'priority' } },
      },
    };
    const firstRender = renderWithProviders(<AgentForm initial={priorityInitial} />);
    fireEvent.change(await screen.findByLabelText(/展示名称/), { target: { value: 'Legacy Priority Edited' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const savedDocA = updateSpy.mock.calls[0]![2] as { speed_tier?: string; harness: { options: Record<string, unknown> } };
    expect(savedDocA.speed_tier).toBe('ultrafast');
    expect(savedDocA.harness.options.service_tier).toBeUndefined();
    firstRender.unmount();

    // Case B: speed_tier: 'fast' + explicit override service_tier: 'standard' -> preserves explicit service_tier when speedTier unchanged
    const overrideInitial: AgentItemResponse = {
      path: 'agents/explicit-override.toml',
      format: 'toml',
      valid: true,
      issues: [],
      id: 'explicit-override',
      model: 'gpt-5.3-codex',
      harness: 'codex',
      provider: 'openai-main',
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'explicit-override',
        name: 'Override Agent',
        model: 'gpt-5.3-codex',
        speed_tier: 'fast',
        provider: 'openai-main',
        harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high', service_tier: 'standard' } },
      },
    };
    renderWithProviders(<AgentForm initial={overrideInitial} />);
    fireEvent.change(await screen.findByLabelText(/展示名称/), { target: { value: 'Override Agent Edited' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    const savedDocB = updateSpy.mock.calls[1]![2] as { speed_tier?: string; harness: { options: Record<string, unknown> } };
    expect(savedDocB.speed_tier).toBe('fast');
    expect(savedDocB.harness.options.service_tier).toBe('standard');
  });

  it('[P1-3, P2-2, P2-3] ContestForm preserves legacy flat handle & pool+handle, custom PDF path on toggle, points_verified, and requires handle for non-CF env auth', async () => {
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({ accounts: [] });
    const updateSpy = vi.spyOn(studioApi, 'updateContest').mockResolvedValue({ path: 'contests/legacy-cf.json' });

    // Legacy flat pool + handle + points_verified + custom PDF path
    const legacyContest: ContestItemResponse = {
      path: 'contests/legacy-cf.json',
      contest_id: 'legacy-cf',
      valid: true,
      issues: [],
      points_known: false,
      document: {
        schema_version: 2,
        contest_id: 'legacy-cf',
        data_version: 1,
        title: 'Legacy Pool Handle CF',
        source: { name: 'Codeforces' },
        materials: { entrypoint: { kind: 'pdf', path: '../materials/custom-icpc.pdf' } },
        problems: [
          { id: 'A', max_points: 500, remote_id: 'A', points_verified: true },
          { id: 'B', max_points: 1, remote_id: 'B', points_verified: false },
        ],
        judge: {
          kind: 'codeforces',
          contest_id: 2050,
          pool: 'main-pool',
          handle: 'alice_cf',
          languages: { cpp20: '89' },
          points_known: false,
        },
      },
    };

    const customCaps = { ...mockCapabilities, features: { ...mockCapabilities.features, contest_upload: true } };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.capabilities, customCaps);
    const root = createRootRoute();
    const route = createRoute({ getParentRoute: () => root, path: '/', component: () => <ContestForm initial={legacyContest} /> });
    const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: ['/'] }) });
    const firstRender = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    // P2-2(a): toggle material mode path -> upload -> path must restore custom PDF path, NOT reset to 'problems.pdf'
    fireEvent.click(await screen.findByRole('button', { name: /比赛材料/ }));
    expect(await screen.findByLabelText(/题面 PDF/)).toHaveValue('../materials/custom-icpc.pdf');
    fireEvent.click(screen.getByRole('tab', { name: '上传文件' }));
    fireEvent.click(screen.getByRole('tab', { name: '引用本机路径' }));
    expect(await screen.findByLabelText(/题面 PDF/)).toHaveValue('../materials/custom-icpc.pdf');

    // Edit title only and save -> preserves pool+handle (no auth coercion) AND problems[].points_verified
    fireEvent.click(screen.getByRole('button', { name: /基本信息/ }));
    fireEvent.change(await screen.findByLabelText(/赛事标题/), { target: { value: 'Legacy Pool Handle CF v2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const savedDoc = updateSpy.mock.calls[0]![1] as {
      problems: Array<{ id: string; max_points: number; remote_id?: string; points_verified?: boolean }>;
      judge: { auth?: unknown; pool?: string; handle?: string; points_known?: boolean };
    };
    expect(savedDoc.judge.auth).toBeUndefined();
    expect(savedDoc.judge.pool).toBe('main-pool');
    expect(savedDoc.judge.handle).toBe('alice_cf');
    expect(savedDoc.judge.points_known).toBe(false);
    expect(savedDoc.problems).toEqual([
      { id: 'A', max_points: 500, remote_id: 'A', points_verified: true },
      { id: 'B', max_points: 1, remote_id: 'B', points_verified: false },
    ]);
    firstRender.unmount();

    // P2-2(b): QOJ + env auth with empty handle must fail Step 2 validation and block submission
    const qojInitial: ContestItemResponse = {
      path: 'contests/qoj-env.json',
      contest_id: 'qoj-env',
      valid: true,
      issues: [],
      document: {
        schema_version: 2,
        contest_id: 'qoj-env',
        data_version: 1,
        title: 'QOJ Env Check',
        source: { name: 'QOJ' },
        materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
        problems: [{ id: 'A', max_points: 100, remote_id: '1001' }],
        judge: { kind: 'qoj', contest_id: '42', languages: { cpp20: 'C++20' } },
      },
    };
    renderWithProviders(<ContestForm initial={qojInitial} />);
    fireEvent.click(await screen.findByRole('button', { name: /判题配置/ }));
    fireEvent.click(await screen.findByRole('tab', { name: '环境变量（兼容）' }));
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    expect(await screen.findByText('环境变量模式下请填写专用用户名（Handle）')).toBeInTheDocument();
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it('[P2-1] ResultsPage formats CF secondary metric as duration instead of raw milliseconds', () => {
    expect(secondaryHeaderFor('cf')).toBe('末次 AC');
    expect(formatSecondaryMetric({
      scoring: {
        mode: 'cf',
        primary: 400,
        secondary: 1_800_000,
        solved: 1,
        tie_break_ms: 1_800_000,
        last_ac_ms: 1_800_000,
        per_problem: {},
      },
    })).toBe('30:00');
  });
});
