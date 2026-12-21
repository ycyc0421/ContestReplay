import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { ContestItemResponse } from '@studio-api';
import { ApiError, studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConfigsPage } from './configs-page';
import { ContestEditPage, ContestNewPage } from './contest-editor-page';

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
  harnesses: [],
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
  protocol_presets: [
    { id: 'short', max_turns: 64, request_timeout_ms: 300000, pdf_max_pages: 32, pdf_max_bytes: 10_000_000, settlement_ms: 60000 },
  ],
};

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
    data_version: 2,
    title: 'Codeforces Round 2050',
    source: { name: 'Codeforces', url: 'https://codeforces.com/contest/2050' },
    materials: {
      entrypoint: { kind: 'pdf', path: 'contests/cf-2050/problems.pdf', redistribution: 'restricted' },
      attachments: [{ name: 'samples.zip', path: 'contests/cf-2050/samples.zip', redistribution: 'restricted' }],
    },
    rules: { time_limit_ms: 7_200_000, max_submissions: 80, scoring_mode: 'cf', protocol_preset: 'short' },
    problems: [
      { id: 'A', max_points: 500, remote_id: 'A', points_verified: true },
      { id: 'B', max_points: 1000, remote_id: 'B', points_verified: true },
    ],
    judge: {
      kind: 'codeforces',
      contest_id: 2050,
      auth: { mode: 'env', handle: 'cf_bot' },
      languages: { cpp20: '89' },
      points_known: true,
    },
  },
};

function renderContestRouter(initialPath: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.capabilities, mockCapabilities);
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
  return { ...view, router, client };
}

describe('ContestEditorPage full-width workspace & routing', () => {
  beforeEach(() => {
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents: [] });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({
      contests: [
        {
          id: 'cf-2050',
          path: 'contests/cf-2050/contest.json',
          title: 'Codeforces Round 2050',
          data_version: 2,
          judge_kind: 'codeforces',
          problem_count: 2,
          time_limit_ms: 7_200_000,
          valid: true,
          issues: [],
        },
      ],
    });
    vi.spyOn(studioApi, 'ojAccounts').mockResolvedValue({ accounts: [] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a new Contest with attachments and returns to /configs preserving search filter', async () => {
    const saveSpy = vi.spyOn(studioApi, 'saveContestDocument').mockResolvedValue({ path: 'contests/math-open/contest.json' });

    const { router } = renderContestRouter('/configs/contests/new?returnTab=contests&returnQ=math');

    expect(await screen.findByRole('button', { name: '返回配置库' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '仅保存' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Contest ID'), { target: { value: 'math-open' } });
    fireEvent.change(screen.getByLabelText(/赛事标题/), { target: { value: 'Math Open 2025' } });
    fireEvent.change(screen.getByLabelText(/题面 PDF/), { target: { value: 'contests/math-open/problems.pdf' } });
    fireEvent.change(screen.getByLabelText('题目 1 可接受答案'), { target: { value: '42' } });

    // Add an attachment by local path
    fireEvent.click(screen.getByRole('button', { name: '引用路径' }));
    fireEvent.change(screen.getByLabelText('附件名称'), { target: { value: 'hints.txt' } });
    fireEvent.change(screen.getByLabelText('附件路径'), { target: { value: 'contests/math-open/hints.txt' } });
    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    expect(screen.getByText('hints.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const [savedDoc] = saveSpy.mock.calls[0] as [Record<string, unknown>];
    expect(savedDoc.contest_id).toBe('math-open');
    expect((savedDoc.materials as { attachments: unknown[] }).attachments).toEqual([
      { name: 'hints.txt', path: 'contests/math-open/hints.txt', redistribution: 'unknown' },
    ]);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({ tab: 'contests', q: 'math' });
    });
  });

  it('edits an existing Contest resolved by id, removes an attachment, and preserves back navigation filter', async () => {
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(sampleCfContest);
    const updateSpy = vi.spyOn(studioApi, 'updateContest').mockResolvedValue({ path: sampleCfContest.path });

    const { router } = renderContestRouter('/configs/contests/edit?id=cf-2050&returnTab=contests&returnQ=2050');

    expect(await screen.findByLabelText('Contest ID')).toHaveValue('cf-2050');
    expect(screen.getByLabelText('Contest ID')).toBeDisabled();
    expect(screen.getByText('samples.zip')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '删除附件 samples.zip' }));
    expect(screen.queryByText('samples.zip')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const [updatedPath, updatedDoc] = updateSpy.mock.calls[0] as [string, { materials: { attachments: unknown[] } }];
    expect(updatedPath).toBe(sampleCfContest.path);
    expect(updatedDoc.materials.attachments).toEqual([]);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({ tab: 'contests', q: '2050' });
    });
  });

  it('clones an existing Contest via ?cloneFrom= and creates a new document via POST', async () => {
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(sampleCfContest);
    const saveSpy = vi.spyOn(studioApi, 'saveContestDocument').mockResolvedValue({ path: 'contests/cf-2050-copy/contest.json' });
    const updateSpy = vi.spyOn(studioApi, 'updateContest').mockResolvedValue({ path: sampleCfContest.path });

    renderContestRouter('/configs/contests/new?cloneFrom=contests/cf-2050/contest.json');

    const idInput = await screen.findByLabelText('Contest ID');
    expect(idInput).toHaveValue('cf-2050-copy');
    expect(idInput).not.toBeDisabled();
    expect(screen.getByText('克隆副本')).toBeInTheDocument();
    expect(screen.getByLabelText('远程题目 1 题号')).toHaveValue('A');
    expect(screen.getByLabelText('远程题目 2 题号')).toHaveValue('B');

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).not.toHaveBeenCalled();
    const [clonedDoc] = saveSpy.mock.calls[0] as [{ contest_id: string; data_version: number; title: string }];
    expect(clonedDoc.contest_id).toBe('cf-2050-copy');
    expect(clonedDoc.data_version).toBe(1);
    expect(clonedDoc.title).toBe('Codeforces Round 2050 (Copy)');
  });

  it('redirects legacy /configs deep links (action=new, edit=, drawer=new-contest, drawer=edit-contest) to dedicated routes', async () => {
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(sampleCfContest);

    const case1 = renderContestRouter('/configs?tab=contests&action=new&q=cf');
    await waitFor(() => {
      expect(case1.router.state.location.pathname).toBe('/configs/contests/new');
      expect(case1.router.state.location.search).toMatchObject({ returnTab: 'contests', returnQ: 'cf' });
    });
    case1.unmount();

    const case2 = renderContestRouter('/configs?tab=contests&drawer=new-contest');
    await waitFor(() => {
      expect(case2.router.state.location.pathname).toBe('/configs/contests/new');
    });
    case2.unmount();

    const case3 = renderContestRouter('/configs?tab=contests&edit=contests/cf-2050/contest.json');
    await waitFor(() => {
      expect(case3.router.state.location.pathname).toBe('/configs/contests/edit');
      expect(case3.router.state.location.search).toMatchObject({ path: 'contests/cf-2050/contest.json' });
    });
    case3.unmount();

    const case4 = renderContestRouter('/configs?tab=contests&drawer=edit-contest&path=contests/cf-2050/contest.json');
    await waitFor(() => {
      expect(case4.router.state.location.pathname).toBe('/configs/contests/edit');
      expect(case4.router.state.location.search).toMatchObject({ path: 'contests/cf-2050/contest.json' });
    });
    case4.unmount();
  });

  it('navigates back to /configs preserving search filter when clicking 返回配置库', async () => {
    const { router } = renderContestRouter('/configs/contests/new?returnTab=contests&returnQ=icpc');
    fireEvent.click(await screen.findByRole('button', { name: '返回配置库' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({ tab: 'contests', q: 'icpc' });
    });
  });

  it('shows live readiness strip and surfaces field-level error jump pills on invalid submit', async () => {
    renderContestRouter('/configs/contests/new');
    const strip = await screen.findByTestId('contest-readiness-strip');
    expect(strip).toHaveTextContent('待填 Contest ID');

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    expect(await screen.findByText(/项校验未通过/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Contest ID' })).toBeInTheDocument();
  });

  it('guards unsaved edits on 返回配置库 with ConfirmDialog and navigates to contests tab after saving from Agents tab', async () => {
    const saveSpy = vi.spyOn(studioApi, 'saveContestDocument').mockResolvedValue({ path: 'contests/dirty-demo/contest.json' });

    const { router } = renderContestRouter(
      '/configs/contests/new?returnTab=agents&returnQ=gpt&returnView=flat&returnSpeed=fast&returnHarness=codex&returnStatus=attention',
    );

    const idInput = await screen.findByLabelText('Contest ID');
    fireEvent.change(idInput, { target: { value: 'dirty-demo' } });

    expect(await screen.findByText('未保存')).toBeInTheDocument();

    // Attempting to leave opens the unsaved-changes confirmation dialog
    fireEvent.click(screen.getByRole('button', { name: '返回配置库' }));
    expect(await screen.findByText('放弃未保存的修改？')).toBeInTheDocument();

    // Dismissing keeps the user on the editor page
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => {
      expect(screen.queryByText('放弃未保存的修改？')).not.toBeInTheDocument();
    });
    expect(router.state.location.pathname).toBe('/configs/contests/new');

    // Confirming discard restores the exact Agents-tab filters
    fireEvent.click(screen.getByRole('button', { name: '返回配置库' }));
    fireEvent.click(await screen.findByRole('button', { name: '放弃并返回' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/configs');
      expect(router.state.location.search).toMatchObject({
        tab: 'agents',
        q: 'gpt',
        view: 'flat',
        speed: 'fast',
        harness: 'codex',
        status: 'attention',
      });
    });

    // When saving a new Contest initiated from Agents tab, bypasses discard prompt and lands on Contests tab preserving view
    const saveRun = renderContestRouter('/configs/contests/new?returnTab=agents&returnView=flat&returnSpeed=fast');
    fireEvent.change(await saveRun.findByLabelText('Contest ID'), { target: { value: 'dirty-demo' } });
    fireEvent.change(saveRun.getByLabelText(/题面 PDF/), { target: { value: 'contests/dirty-demo/problems.pdf' } });
    fireEvent.change(saveRun.getByLabelText('题目 1 可接受答案'), { target: { value: '42' } });
    fireEvent.click(saveRun.getByRole('button', { name: '仅保存' }));

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(saveRun.router.state.location.pathname).toBe('/configs');
      expect(saveRun.router.state.location.search).toMatchObject({ tab: 'contests', view: 'flat' });
    });
    saveRun.unmount();
  });

  it('expands collapsed advanced section and focuses baseUrl when a non-Hydro remote judge reports a base_url error', async () => {
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(sampleCfContest);
    vi.spyOn(studioApi, 'updateContest').mockRejectedValue(
      new ApiError('Validation failed', 400, [
        { path: ['document', 'judge', 'base_url'], message: '镜像地址协议无效' },
      ]),
    );

    renderContestRouter('/configs/contests/edit?path=contests/cf-2050/contest.json');
    expect(await screen.findByLabelText('Contest ID')).toHaveValue('cf-2050');

    // Advanced section starts collapsed so Base URL input is not yet mounted
    expect(screen.queryByLabelText(/Base URL/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));

    // Error auto-expands the collapsed advanced section and surfaces the Base URL error jump pill
    const baseUrlInput = await screen.findByLabelText(/Base URL/);
    expect(baseUrlInput).toBeInTheDocument();
    const jumpPill = await screen.findByRole('button', { name: 'Base URL' });

    // Even if the user collapses the section again, clicking the Base URL error jump pill re-expands and focuses it
    fireEvent.click(screen.getByRole('button', { name: /高级：自定义语言与题号映射 JSON/ }));
    await waitFor(() => {
      expect(screen.queryByLabelText(/Base URL/)).not.toBeInTheDocument();
    });
    fireEvent.click(jumpPill);
    await waitFor(() => {
      expect(screen.getByLabelText(/Base URL/)).toHaveFocus();
    });
  });

  it('resets PDF file input after selection so retrying the same file after filling Contest ID succeeds', async () => {
    const uploadSpy = vi.spyOn(studioApi, 'uploadMaterial').mockResolvedValue({
      path: '.materials/retry-pdf/entrypoint/problems.pdf',
      name: 'problems.pdf',
      size: 1024,
      sha256: 'b'.repeat(64),
      kind: 'entrypoint',
    });

    const { client } = renderContestRouter('/configs/contests/new');
    client.setQueryData(queryKeys.capabilities, {
      ...mockCapabilities,
      features: { ...mockCapabilities.features, contest_upload: true },
    });

    const idInput = await screen.findByLabelText('Contest ID');
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept="application/pdf,.pdf"]');
    expect(fileInput).toBeTruthy();

    const pdfFile = new File(['%PDF-1.4\n'], 'problems.pdf', { type: 'application/pdf' });

    // Selecting file while Contest ID is empty is rejected and input value is cleared
    fireEvent.change(fileInput!, { target: { files: [pdfFile] } });
    expect(uploadSpy).not.toHaveBeenCalled();
    expect(fileInput!.value).toBe('');

    // Fill Contest ID and retry the same file -> upload fires cleanly
    fireEvent.change(idInput, { target: { value: 'retry-pdf' } });
    fireEvent.change(fileInput!, { target: { files: [pdfFile] } });
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(1));
    expect(uploadSpy).toHaveBeenCalledWith(pdfFile, 'retry-pdf', 'entrypoint');
  });

  it('allows replacing an uploaded entrypoint PDF when editing a saved Contest and cleans up pre-save uploads', async () => {
    const savedManagedContest: ContestItemResponse = {
      ...sampleCfContest,
      document: {
        ...(sampleCfContest.document as Record<string, unknown>),
        materials: {
          entrypoint: {
            kind: 'pdf',
            path: '../../runs/.materials/cf-2050/entrypoint/problems.pdf',
            redistribution: 'restricted',
          },
          attachments: [],
        },
      },
    };
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(savedManagedContest);
    const uploadSpy = vi.spyOn(studioApi, 'uploadMaterial')
      .mockResolvedValueOnce({
        path: 'managed/cf-2050/entrypoint/problems-11111111.pdf',
        name: 'problems-11111111.pdf',
        size: 2048,
        sha256: '1'.repeat(64),
        kind: 'entrypoint',
      })
      .mockResolvedValueOnce({
        path: 'managed/cf-2050/entrypoint/problems-22222222.pdf',
        name: 'problems-22222222.pdf',
        size: 4096,
        sha256: '2'.repeat(64),
        kind: 'entrypoint',
      });
    const deleteMatSpy = vi.spyOn(studioApi, 'deleteMaterial').mockResolvedValue({ deleted: [], count: 0 });
    const updateSpy = vi.spyOn(studioApi, 'updateContest').mockResolvedValue({ path: savedManagedContest.path });

    const { client } = renderContestRouter('/configs/contests/edit?path=contests/cf-2050/contest.json');
    client.setQueryData(queryKeys.capabilities, {
      ...mockCapabilities,
      features: { ...mockCapabilities.features, contest_upload: true },
    });

    expect(await screen.findByLabelText('Contest ID')).toHaveValue('cf-2050');
    fireEvent.click(screen.getByRole('tab', { name: '上传文件' }));
    expect(screen.getByText(/替换当前/)).toBeInTheDocument();

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept="application/pdf,.pdf"]');
    expect(fileInput).toBeTruthy();

    const pdfV1 = new File(['%PDF-1.4\n%v1'], 'problems.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput!, { target: { files: [pdfV1] } });
    await waitFor(() => expect(screen.getByText('problems-11111111.pdf')).toBeInTheDocument());

    const pdfV2 = new File(['%PDF-1.4\n%v2'], 'problems.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput!, { target: { files: [pdfV2] } });
    await waitFor(() => expect(screen.getByText('problems-22222222.pdf')).toBeInTheDocument());
    expect(uploadSpy).toHaveBeenCalledTimes(2);
    expect(deleteMatSpy).toHaveBeenCalledWith('managed/cf-2050/entrypoint/problems-11111111.pdf');

    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const [, updatedDoc] = updateSpy.mock.calls[0] as [string, { materials: { entrypoint: { path: string } } }];
    expect(updatedDoc.materials.entrypoint.path).toBe('managed/cf-2050/entrypoint/problems-22222222.pdf');
  });

  it('rebases directory-relative material paths and forwards clone_from when saving a cloned Contest', async () => {
    const relativeSourceContest: ContestItemResponse = {
      ...sampleCfContest,
      path: 'contests/cf-2050/contest.json',
      document: {
        ...(sampleCfContest.document as Record<string, unknown>),
        materials: {
          entrypoint: { kind: 'pdf', path: 'problems.pdf', redistribution: 'restricted' },
          attachments: [
            { name: 'local.txt', path: 'samples/local.txt', redistribution: 'restricted' },
            { name: 'shared.txt', path: '../shared/common.txt', redistribution: 'restricted' },
            { name: 'uploaded.txt', path: '../../runs/.materials/cf-2050/attachment/uploaded.txt', redistribution: 'restricted' },
          ],
        },
      },
    };
    vi.spyOn(studioApi, 'contestItem').mockResolvedValue(relativeSourceContest);
    const saveSpy = vi.spyOn(studioApi, 'saveContestDocument').mockResolvedValue({ path: 'contests/cf-2050-copy/contest.json' });

    renderContestRouter('/configs/contests/new?cloneFrom=contests/cf-2050/contest.json');

    expect(await screen.findByLabelText('Contest ID')).toHaveValue('cf-2050-copy');
    expect(screen.getByLabelText(/题面 PDF/)).toHaveValue('contests/cf-2050/problems.pdf');

    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    const [clonedDoc, clonedFile, cloneFrom] = saveSpy.mock.calls[0] as [
      { materials: { entrypoint: { path: string }; attachments: Array<{ name: string; path: string }> } },
      string | undefined,
      string | undefined,
    ];
    expect(clonedFile).toBeUndefined();
    expect(cloneFrom).toBe('contests/cf-2050/contest.json');
    expect(clonedDoc.materials.entrypoint.path).toBe('contests/cf-2050/problems.pdf');
    expect(clonedDoc.materials.attachments.map(a => a.path)).toEqual([
      'contests/cf-2050/samples/local.txt',
      'contests/shared/common.txt',
      '../../runs/.materials/cf-2050/attachment/uploaded.txt',
    ]);
  });
});
