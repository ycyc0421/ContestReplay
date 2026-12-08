import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { toast } from 'sonner';
import { vi } from 'vitest';
import type { ContestItemResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { OjAccountsPanel } from './providers/oj-accounts-panel';
import { ContestForm } from './configs/contest-form';
import { AgentForm } from './configs/agent-form';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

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
      fields: [],
    },
  ],
  judge_backends: [
    { kind: 'local', label: '本地精确答案', supports_authoring: true },
    {
      kind: 'codeforces',
      label: 'Codeforces',
      supports_authoring: true,
      language_presets: [{ id: 'cpp20', label: 'C++20', remote_id: '89' }],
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

describe('Unmount generation guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('suppresses late probe toasts (resolve and reject) when OjAccountsPanel unmounts mid-request', async () => {
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({ accounts: [] });
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    for (const mode of ['resolve', 'reject'] as const) {
      const pending = deferred<Awaited<ReturnType<typeof studioApi.probeOjAccount>>>();
      const probeSpy = vi.spyOn(studioApi, 'probeOjAccount').mockReturnValueOnce(pending.promise);

      const { unmount } = renderWithProviders(<OjAccountsPanel />);
      const openBtn = await screen.findByRole('button', { name: '新增 OJ 账号' });
      fireEvent.click(openBtn);

      const cookieInput = await screen.findByLabelText(/登录 Cookie/);
      fireEvent.change(cookieInput, { target: { value: 'JSESSIONID=test_probe_secret_123' } });

      const probeBtn = await screen.findByRole('button', { name: '验证并识别用户名' });
      await waitFor(() => expect(probeBtn).not.toBeDisabled());
      fireEvent.click(probeBtn);
      await waitFor(() => expect(probeSpy).toHaveBeenCalledTimes(1));

      unmount();
      if (mode === 'resolve') {
        pending.resolve({
          ok: true,
          authenticated: true,
          origin: 'https://codeforces.com',
          detected_handle: 'late_bot',
          message: 'Codeforces 会话有效',
        });
      } else {
        pending.reject(new Error('late probe failure'));
      }
      await flushPromises();

      expect(successSpy).not.toHaveBeenCalled();
      expect(warningSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    }
  });

  it('suppresses late previewContest toasts (resolve and reject) when ContestForm unmounts mid-request', async () => {
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({ accounts: [] });
    const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    const initialContest: ContestItemResponse = {
      path: 'contests/cf-1900.json',
      contest_id: 'cf-1900',
      valid: true,
      issues: [],
      document: {
        schema_version: 2,
        contest_id: 'cf-1900',
        data_version: 1,
        title: 'CF 1900',
        source: { name: 'CF' },
        materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
        problems: [{ id: 'A', max_points: 500 }],
        judge: { kind: 'codeforces', contest_id: 1900, languages: { cpp20: '89' } },
      },
    };

    for (const mode of ['resolve', 'reject'] as const) {
      const pending = deferred<Awaited<ReturnType<typeof studioApi.previewContest>>>();
      const previewSpy = vi.spyOn(studioApi, 'previewContest').mockReturnValueOnce(pending.promise);

      const { unmount } = renderWithProviders(<ContestForm initial={initialContest} />);
      fireEvent.click(await screen.findByRole('button', { name: '继续' }));
      fireEvent.click(await screen.findByRole('button', { name: '继续' }));

      const previewBtn = await screen.findByRole('button', { name: '拉取赛事信息' });
      fireEvent.click(previewBtn);
      await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));

      unmount();
      if (mode === 'resolve') {
        pending.resolve({
          preview: {
            platform: 'codeforces',
            contest_ref: '1900',
            title: 'Codeforces Round 911',
            status: 'finished',
            problems: [{ remote_id: 'A', max_points: 500 }],
            suggested_languages: [{ id: 'cpp20', label: 'C++20', remote_id: '89' }],
          },
          language_presets: [{ id: 'cpp20', label: 'C++20', remote_id: '89' }],
        });
      } else {
        pending.reject(new Error('late contest preview error'));
      }
      await flushPromises();

      expect(successSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    }
  });

  it('suppresses late previewAgent error toasts when AgentForm unmounts mid-request', async () => {
    vi.spyOn(studioApi, 'providers').mockResolvedValue({ providers: [] });
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    const pending = deferred<Awaited<ReturnType<typeof studioApi.previewAgent>>>();
    const previewSpy = vi.spyOn(studioApi, 'previewAgent').mockReturnValueOnce(pending.promise);

    const { unmount } = renderWithProviders(<AgentForm />);
    const advancedBtn = await screen.findByRole('button', { name: /高级选项与配置预览/ });
    fireEvent.click(advancedBtn);

    const previewBtn = await screen.findByRole('button', { name: '生成脱敏预览' });
    fireEvent.click(previewBtn);
    await waitFor(() => expect(previewSpy).toHaveBeenCalledTimes(1));

    unmount();
    pending.reject(new Error('late agent preview error'));
    await flushPromises();

    expect(errorSpy).not.toHaveBeenCalled();
  });
});
