import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { vi } from 'vitest';
import type { AgentItemResponse, AgentMigratePreviewResponse, CatalogAgent, CatalogContest, OrphanMaterialsResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConfigsPage } from './configs-page';

const legacyAgentCatalog: CatalogAgent = {
  id: 'legacy-codex',
  path: 'examples/legacy-codex.toml',
  model: 'gpt-5.3-codex',
  harness: 'codex',
  provider_mode: 'legacy_env',
  provider_available: false,
  credential_ready: true,
  valid: true,
  issues: [],
};

const demoContest: CatalogContest = {
  id: 'local-demo',
  path: 'contests/local-demo/contest.json',
  title: 'Local Demo Contest',
  data_version: 1,
  judge_kind: 'local',
  problem_count: 2,
  time_limit_ms: 900_000,
  scoring_mode: 'icpc',
  valid: true,
  issues: [],
};

const legacyAgentItem: AgentItemResponse = {
  path: legacyAgentCatalog.path,
  format: 'toml',
  document: {
    id: 'legacy-codex',
    harness: 'codex',
    api: 'responses',
    model: 'gpt-5.3-codex',
    reasoning_effort: 'high',
    service_tier: 'fast',
    base_url: 'https://api.openai.com/v1',
    api_key_env: 'OPENAI_API_KEY',
  },
  valid: true,
  issues: [],
  id: 'legacy-codex',
  model: 'gpt-5.3-codex',
  harness: 'codex',
};

const migrationPreview: AgentMigratePreviewResponse = {
  source_path: legacyAgentCatalog.path,
  source_format: 'toml',
  legacy_fields: {
    id: 'legacy-codex',
    harness: 'codex',
    model: 'gpt-5.3-codex',
    api: 'responses',
    base_url: 'https://api.openai.com/v1',
    api_key_env: 'OPENAI_API_KEY',
    reasoning_effort: 'high',
    service_tier: 'fast',
    matched_provider: 'openai-prod',
  },
  suggested_manifest: {
    kind: 'contestreplay.dev/agent',
    schema_version: 1,
    id: 'legacy-codex',
    vendor: 'openai',
    model: 'gpt-5.3-codex',
    speed_tier: 'fast',
    provider: 'openai-prod',
    harness: {
      kind: 'codex',
      version: '0.170.0',
      options: { reasoning_effort: 'high' },
    },
  },
  suggested_toml: 'kind = "contestreplay.dev/agent"\nschema_version = 1\nid = "legacy-codex"\nmodel = "gpt-5.3-codex"\nspeed_tier = "fast"\nprovider = "openai-prod"\n',
  suggested_path: 'agents/legacy-codex.toml',
  warnings: [
    '已将旧版 service_tier = "fast" 规范化为 speed_tier = "fast"。',
    '旧版配置依赖环境变量 OPENAI_API_KEY；迁移后由本机 Provider 管理凭据，不会将密钥写入清单。',
  ],
  can_auto_migrate: true,
};

function renderConfigs(initialPath = '/configs') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.capabilities, {
    schema_version: 1,
    features: {
      agent_vendor: true,
      agent_manifests: true,
      connections: true,
      native_overrides: true,
      contest_authoring: true,
      contest_upload: true,
      judge_authoring: true,
      oj_accounts: true,
    },
    manifest_formats: ['toml', 'yaml', 'json'],
    harnesses: [
      {
        id: 'codex',
        label: 'Codex',
        version: '0.170.0',
        native_format: 'toml',
        supports_overrides: true,
        fields: [
          {
            id: 'reasoning_effort',
            label: '推理强度',
            kind: 'select',
            required: false,
            default: 'default',
            options: [
              { value: 'default', label: '使用模型默认值' },
              { value: 'high', label: 'high' },
            ],
          },
        ],
      },
    ],
    judge_backends: [{ kind: 'local', label: '本地精确答案', supports_authoring: true }],
  });

  const root = createRootRoute({ component: () => <Outlet /> });
  const configs = createRoute({
    getParentRoute: () => root,
    path: '/configs',
    validateSearch: (search: Record<string, unknown>) => search,
    component: ConfigsPage,
  });
  const connections = createRoute({
    getParentRoute: () => root,
    path: '/connections',
    validateSearch: (search: Record<string, unknown>) => search,
    component: () => <div>Connections</div>,
  });
  const router = createRouter({
    routeTree: root.addChildren([configs, connections]),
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

describe('Wave 5 Config Library hygiene: orphan materials modal & legacy migration preview', () => {
  beforeEach(() => {
    vi.spyOn(studioApi, 'catalogAgents').mockResolvedValue({ agents: [legacyAgentCatalog] });
    vi.spyOn(studioApi, 'catalogContests').mockResolvedValue({ contests: [demoContest] });
    vi.spyOn(studioApi, 'providers').mockResolvedValue({
      providers: [
        {
          id: 'openai-prod',
          label: 'OpenAI Production',
          protocol: 'responses',
          base_url: 'https://api.openai.com/v1',
          credential_ref: '11111111-1111-4111-8111-111111111111',
          approved_origin: 'https://api.openai.com',
          backend: 'file',
          credential_available: true,
        },
      ],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scans orphan materials from Contests tab, confirms 1-click cleanup, and refreshes to empty state', async () => {
    const initialScan: OrphanMaterialsResponse = {
      orphans: [
        {
          path: 'managed/stale-round/entrypoint/statement-abc.pdf',
          contest_id: 'stale-round',
          kind: 'entrypoint',
          name: 'statement-abc.pdf',
          size_bytes: 204_800,
          updated_at: '2026-06-01T09:00:00.000Z',
        },
        {
          path: 'managed/stale-round/attachment/samples-def.zip',
          contest_id: 'stale-round',
          kind: 'attachment',
          name: 'samples-def.zip',
          size_bytes: 51_200,
          updated_at: '2026-06-01T09:05:00.000Z',
        },
      ],
      count: 2,
      total_bytes: 256_000,
    };
    const orphanSpy = vi.spyOn(studioApi, 'orphanMaterials')
      .mockResolvedValueOnce(initialScan)
      .mockResolvedValueOnce({ orphans: [], count: 0, total_bytes: 0 });
    const cleanupSpy = vi.spyOn(studioApi, 'cleanupOrphanMaterials').mockResolvedValue({
      deleted: initialScan.orphans.map(o => o.path),
      count: 2,
    });

    renderConfigs('/configs?tab=contests');

    const cleanupBtn = await screen.findByRole('button', { name: '孤儿材料检查' });
    fireEvent.click(cleanupBtn);

    const dialog = await screen.findByTestId('orphan-materials-dialog');
    expect(await within(dialog).findByText('statement-abc.pdf')).toBeInTheDocument();
    expect(within(dialog).getByText('samples-def.zip')).toBeInTheDocument();
    expect(within(dialog).getByText(/发现 2 个未引用文件/)).toBeInTheDocument();
    expect(within(dialog).getByText(/可释放 250\.0 KB/)).toBeInTheDocument();

    // Two-step guarded cleanup confirmation
    fireEvent.click(within(dialog).getByRole('button', { name: /一键清理 2 个文件/ }));
    const confirmBar = await within(dialog).findByTestId('orphan-materials-confirm-bar');
    fireEvent.click(within(confirmBar).getByRole('button', { name: /确认清理/ }));

    expect(await within(dialog).findByTestId('orphan-materials-empty')).toHaveTextContent('工作区无未引用孤儿材料');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(orphanSpy).toHaveBeenCalledTimes(2);
  });

  it('displays read-only legacy Agent migration preview and hands off into a pre-filled create-Agent draft without mutating legacy file', async () => {
    vi.spyOn(studioApi, 'agentItem').mockResolvedValue(legacyAgentItem);
    const migrateSpy = vi.spyOn(studioApi, 'migrateAgentPreview').mockResolvedValue(migrationPreview);
    const saveNewSpy = vi.spyOn(studioApi, 'saveAgentDocument').mockResolvedValue({ path: 'agents/legacy-codex.toml' });
    const updateSpy = vi.spyOn(studioApi, 'updateAgent');

    renderConfigs('/configs');

    const editBtn = await screen.findByRole('button', { name: '编辑 legacy-codex' });
    fireEvent.click(editBtn);

    // Opens read-only drawer; clicking 迁移预览 loads structured preview
    const previewToggle = await screen.findByTestId('legacy-migration-preview-toggle');
    fireEvent.click(previewToggle);

    const panel = await screen.findByTestId('legacy-migration-preview-panel');
    expect(await within(panel).findByText(/参数就绪 · 可直接预填新建/)).toBeInTheDocument();
    expect(migrateSpy).toHaveBeenCalledWith(legacyAgentCatalog.path);
    expect(within(panel).getByTestId('legacy-migration-toml')).toHaveTextContent('kind = "contestreplay.dev/agent"');
    expect(within(panel).getByText(/已将旧版 service_tier/)).toBeInTheDocument();

    // Click handoff CTA -> transitions into standard create-Agent form pre-filled from preview
    fireEvent.click(screen.getByTestId('adopt-migration-draft-btn'));

    const banner = await screen.findByTestId('agent-migration-draft-banner');
    expect(banner).toHaveTextContent(legacyAgentCatalog.path);

    const idInput = screen.getByLabelText('Agent ID') as HTMLInputElement;
    const modelInput = screen.getByLabelText('模型标识') as HTMLInputElement;
    expect(idInput).not.toBeDisabled();
    expect(idInput.value).toBe('legacy-codex');
    expect(modelInput.value).toBe('gpt-5.3-codex');

    // Explicit save creates a brand-new v1 Agent via POST /api/agents (never PUT on legacy file)
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    await waitFor(() => {
      expect(saveNewSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateSpy).not.toHaveBeenCalled();
    const savedDoc = saveNewSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(savedDoc.kind).toBe('contestreplay.dev/agent');
    expect(savedDoc.id).toBe('legacy-codex');
    expect(savedDoc.provider).toBe('openai-prod');
    expect(savedDoc.speed_tier).toBe('fast');
  });
});
