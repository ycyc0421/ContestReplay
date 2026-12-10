import { test, expect } from '@playwright/test';

const digest = 'a'.repeat(64);
const provider = { id: 'demo', label: 'Demo Provider', protocol: 'responses', base_url: 'https://api.openai.com/v1', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', approved_origin: 'https://api.openai.com', backend: 'file', credential_available: true };
const capabilities = {
  schema_version: 1,
  features: { agent_vendor: true, agent_manifests: true, connections: true, native_overrides: true, contest_authoring: true, contest_upload: true, judge_authoring: true, oj_accounts: true, push_targets: true, variant_builder: true },
  manifest_formats: ['toml', 'yaml', 'json'],
  harnesses: [{ id: 'codex', label: 'Codex', version: '0.170.0', native_format: 'toml', supports_overrides: true, fields: [{ id: 'reasoning_effort', label: '推理强度', kind: 'select', required: false, default: 'default', options: ['default', 'high', 'max'].map(value => ({ value, label: value })) }] }],
  judge_backends: [
    { kind: 'local', label: '本地精确答案', supports_authoring: true },
    { kind: 'codeforces', label: 'Codeforces', supports_authoring: true, supports_gym: true, language_presets: [{ id: 'cpp17', label: 'C++17', remote_id: '54' }] },
    { kind: 'qoj', label: 'QOJ', supports_authoring: true, language_presets: [{ id: 'cpp17', label: 'C++17', remote_id: 'C++17' }] },
    { kind: 'hydro', label: 'Hydro', supports_authoring: true, requires_base_url: true, language_presets: [{ id: 'cpp17', label: 'C++17', remote_id: 'cc.cc17o2' }] },
  ],
  protocol_presets: [{ id: 'short', max_turns: 128, request_timeout_ms: 600000, pdf_max_pages: 64, pdf_max_bytes: 1000, settlement_ms: 120000 }],
};
const baseAgent = { id: 'agent-base', name: 'Base Agent', path: 'agents/agent-base.toml', model: 'gpt-test', vendor: 'openai', harness: 'codex', provider: 'demo', provider_available: true, speed_tier: 'standard', valid: true, issues: [] };
const baseContest = { id: 'contest-demo', path: 'contests/contest-demo.json', title: 'Contest Demo', data_version: 1, judge_kind: 'local', problem_count: 1, time_limit_ms: 900000, valid: true, issues: [] };

async function mockShell(page: import('@playwright/test').Page) {
  await page.route('**/api/capabilities', route => route.fulfill({ json: capabilities }));
  await page.route('**/api/providers', route => route.fulfill({ json: { providers: [provider] } }));
  await page.route('**/api/oj-accounts', route => route.fulfill({ json: { accounts: [] } }));
}

test('edits an Agent and dry-runs then applies a variant matrix', async ({ page }) => {
  await mockShell(page);
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [baseAgent] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [] } }));
  const document = { kind: 'contestreplay.dev/agent', schema_version: 1, id: 'agent-base', name: 'Base Agent', vendor: 'openai', provider: 'demo', model: 'gpt-test', speed_tier: 'standard', harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' } } };
  await page.route('**/api/agents/item?*', route => route.fulfill({ json: { path: baseAgent.path, format: 'toml', document, valid: true, issues: [], id: 'agent-base', name: 'Base Agent', model: 'gpt-test', vendor: 'openai', harness: 'codex', provider: 'demo', speed_tier: 'standard', digests: { profile_sha256: digest, effective_sha256: digest } } }));
  let updated: any;
  await page.route('**/api/agents/item', route => {
    if (route.request().method() === 'PUT') { updated = route.request().postDataJSON(); return route.fulfill({ json: { path: baseAgent.path } }); }
    return route.continue();
  });
  const variant = { id: 'agent-base-high', path: 'agents/agent-base-high.toml', format: 'toml', manifest: document, revision: digest, digests: { profile_sha256: digest, effective_sha256: digest }, warnings: [] };
  const variantCalls: any[] = [];
  await page.route('**/api/agents/variants', async route => {
    const body = route.request().postDataJSON();
    variantCalls.push(body);
    if (body.dry_run) await new Promise(resolve => setTimeout(resolve, 150));
    return route.fulfill({ status: body.dry_run ? 200 : 201, json: { dry_run: body.dry_run, variants: [variant] } });
  });
  await page.goto('/configs');
  await page.getByRole('button', { name: '编辑 agent-base', exact: true }).click();
  await expect(page.getByLabel('Agent ID')).toBeDisabled();
  await page.getByLabel('展示名称').fill('Base / Fast');
  await page.getByRole('combobox', { name: '速度档位' }).click();
  await page.getByRole('option', { name: 'Fast', exact: true }).click();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  expect(updated.path).toBe(baseAgent.path);
  expect(updated.document.name).toBe('Base / Fast');
  expect(updated.document.speed_tier).toBe('fast');
  await page.getByRole('button', { name: '更多操作 agent-base', exact: true }).click();
  await page.getByRole('button', { name: /派生变体矩阵/ }).click();
  // Toggling default effort on while standard speed is the only speed triggers source collision guard.
  await page.getByRole('checkbox', { name: 'effort default', exact: true }).click();
  await expect(page.getByText(/输出 ID 与源配置或已有文件冲突/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Dry-run 预览' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'effort default', exact: true }).click();
  await page.getByRole('button', { name: 'Dry-run 预览' }).click();
  // Choices are locked while Dry-run is in flight so Create can never submit a drifted matrix
  await expect(page.getByRole('checkbox', { name: 'effort high', exact: true })).toBeDisabled();
  await expect(page.getByText('agent-base-high', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /创建 1 个变体/ }).click();
  expect(variantCalls.map(call => call.dry_run)).toEqual([true, false]);
  expect(variantCalls[0].reasoning_efforts).toEqual(['high']);
  expect(variantCalls[1].reasoning_efforts).toEqual(variantCalls[0].reasoning_efforts);
  expect(variantCalls[1].speed_tiers).toEqual(variantCalls[0].speed_tiers);
});

test('preserves external native_config, shows legacy Agent read-only, and clears editor on delete', async ({ page }) => {
  await mockShell(page);
  const legacyAgent = { id: 'demo-codex', path: 'examples/demo/codex.toml', model: 'gpt-5.3-codex', harness: 'codex', provider_available: true, valid: true, issues: [] };
  let agentCatalog = [baseAgent, legacyAgent];
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: agentCatalog } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [] } }));
  const nativeOverride = { format: 'toml', path: 'override.toml', sha256: digest };
  let currentExtDoc: any = {
    kind: 'contestreplay.dev/agent', schema_version: 1, id: 'agent-base', name: 'Base Agent', vendor: 'openai', provider: 'demo', model: 'gpt-test',
    harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' }, native_config: nativeOverride },
  };
  const legacyDoc = { id: 'demo-codex', harness: 'codex', api: 'responses', model: 'gpt-5.3-codex', reasoning_effort: 'medium', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY' };
  let failNextAgentReload = false;
  let delayNextAgentReload = false;
  await page.route('**/api/agents/item?*', async route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    if (route.request().method() === 'DELETE') {
      agentCatalog = agentCatalog.filter(item => item.path !== path);
      return route.fulfill({ json: { deleted: true, path } });
    }
    if (path === legacyAgent.path) {
      return route.fulfill({ json: { path: legacyAgent.path, format: 'toml', document: legacyDoc, valid: true, issues: [], id: 'demo-codex', model: 'gpt-5.3-codex', harness: 'codex' } });
    }
    if (delayNextAgentReload) {
      delayNextAgentReload = false;
      await new Promise(resolve => setTimeout(resolve, 180));
    }
    if (failNextAgentReload) {
      failNextAgentReload = false;
      return route.fulfill({ status: 500, json: { error: 'reload failed' } });
    }
    return route.fulfill({ json: { path: baseAgent.path, format: 'toml', document: currentExtDoc, valid: true, issues: [], id: 'agent-base', name: currentExtDoc.name, model: 'gpt-test', vendor: 'openai', harness: 'codex', provider: 'demo', speed_tier: 'standard' } });
  });
  let previewReq: any;
  await page.route('**/api/agents/preview', route => {
    previewReq = route.request().postDataJSON();
    return route.fulfill({ json: { format: 'toml', content: 'model_verbosity = "low"\n' } });
  });
  const updates: any[] = [];
  await page.route('**/api/agents/item', route => {
    if (route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      updates.push(payload);
      currentExtDoc = payload.document;
      return route.fulfill({ json: { path: baseAgent.path } });
    }
    return route.continue();
  });

  await page.goto('/configs');
  // Legacy Agent renders read-only inside drawer without a Save button
  await page.getByRole('button', { name: '编辑 demo-codex', exact: true }).click();
  await expect(page.getByText(/此配置使用旧版 Agent 格式/)).toBeVisible();
  await expect(page.getByText('OPENAI_API_KEY', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存修改' })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭抽屉' }).click();

  // External native_config { path, sha256, format } is preserved on name-only save and preview sends file: initial.path
  await page.getByRole('button', { name: '编辑 agent-base', exact: true }).click();
  await page.getByRole('button', { name: /高级选项与配置预览/ }).click();
  await page.getByRole('button', { name: '生成脱敏预览' }).click();
  await expect(page.getByText('model_verbosity = "low"')).toBeVisible();
  expect(previewReq.file).toBe(baseAgent.path);

  await page.getByLabel('展示名称').fill('Base Renamed');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  expect(updates[0].document.harness.native_config).toEqual(nativeOverride);
  expect(updates[0].document.model_family_id).toBeUndefined();
  // Drawer closes after save so list is unobstructed
  await expect(page.getByRole('button', { name: '编辑 agent-base', exact: true })).toBeVisible();

  // Re-open agent-base, remove external native_config, and save
  await page.getByRole('button', { name: '编辑 agent-base', exact: true }).click();
  await page.getByRole('button', { name: /高级选项与配置预览/ }).click();
  await page.getByLabel('移除已绑定的外部原生覆盖文件').check();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  expect(updates[1].document.harness.native_config).toBeUndefined();

  // Re-open agent-base after reload failure shows clear error state instead of stale snapshot
  failNextAgentReload = true;
  await page.getByRole('button', { name: '编辑 agent-base', exact: true }).click();
  await expect(page.getByText('无法读取配置')).toBeVisible();
  await page.getByRole('button', { name: '关闭抽屉' }).click();

  // Deleting an Agent removes it cleanly from the library
  await page.getByRole('button', { name: '更多操作 demo-codex', exact: true }).click();
  await page.getByRole('button', { name: '删除配置', exact: true }).click();
  await page.getByRole('button', { name: '删除配置', exact: true }).click();
  await expect(page.getByRole('button', { name: '编辑 demo-codex', exact: true })).toHaveCount(0);
});

test('save-and-add-to-batch waits for catalog refetch and disables batch add on invalid configs', async ({ page }) => {
  await mockShell(page);
  const invalidAgent = { ...baseAgent, id: 'agent-bad', path: 'agents/agent-bad.toml', valid: false, issues: ['invalid model'] };
  const newAgent = { ...baseAgent, id: 'agent-fresh', name: 'Fresh Agent', path: 'agents/agent-fresh.toml' };
  let catalogAgents = [baseAgent, invalidAgent];
  let createdNew = false;
  await page.route('**/api/catalog/agents', async route => {
    if (createdNew) await new Promise(resolve => setTimeout(resolve, 150));
    return route.fulfill({ json: { agents: catalogAgents } });
  });
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [baseContest] } }));
  await page.route('**/api/agents', route => {
    createdNew = true;
    catalogAgents = [baseAgent, invalidAgent, newAgent];
    return route.fulfill({ status: 201, json: { path: newAgent.path } });
  });

  await page.goto('/configs');
  await expect(page.getByRole('button', { name: '将 agent-bad 加入批次', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  await page.getByLabel('Agent ID').fill('agent-fresh');
  await page.getByLabel('模型标识').fill('gpt-test');
  await page.getByRole('combobox', { name: 'Provider' }).click();
  await page.getByRole('option', { name: /Demo Provider/ }).click();
  await page.getByRole('button', { name: '保存并加入批次', exact: true }).click();
  await expect(page.getByRole('heading', { name: '新建评测批次' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Fresh Agent/ })).toHaveAttribute('aria-checked', 'true');

  // If the fresh catalog refetch marks a previously cached valid Agent invalid, pending must NOT select it
  let refetchCount = 0;
  await page.route('**/api/catalog/agents', async route => {
    refetchCount += 1;
    if (refetchCount >= 2) {
      await new Promise(resolve => setTimeout(resolve, 120));
      return route.fulfill({ json: { agents: [{ ...baseAgent, valid: false, issues: ['now invalid'] }] } });
    }
    return route.fulfill({ json: { agents: [baseAgent] } });
  });
  await page.goto('/configs');
  await expect(page.getByRole('button', { name: '将 agent-base 加入批次', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '将 agent-base 加入批次', exact: true }).click();
  await expect(page.getByRole('heading', { name: '新建评测批次' })).toBeVisible();
  await expect(page.getByText('0 Agents · 0 Contests')).toBeVisible();
});

test('merges partial remote preview mappings, carries points_known=false for incomplete CF weights, and renders Push Target load errors', async ({ page }) => {
  await mockShell(page);
  const existingCf = { id: 'cf-partial', path: 'contests/cf-partial.json', title: 'CF Partial', data_version: 1, judge_kind: 'codeforces', problem_count: 2, time_limit_ms: 900000, valid: true, issues: [] };
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [existingCf] } }));
  const cfDoc = {
    kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: 'cf-partial', data_version: 1, title: 'CF Partial', source: { name: 'CF' },
    materials: { entrypoint: { kind: 'pdf', path: 'paper.pdf', sha256: digest, redistribution: 'restricted' }, attachments: [] },
    problems: [{ id: 'A', max_points: 1 }, { id: 'B', max_points: 1000 }],
    rules: { time_limit_ms: 7_200_000, max_submissions: 100 },
    judge: { kind: 'codeforces', contest_id: 1999, handle: 'cf_bot', languages: { cpp17: '54' }, problem_map: { A: 'C' } },
  };
  await page.route('**/api/contests/item?*', route => route.fulfill({ json: { path: existingCf.path, document: cfDoc, valid: true, issues: [], contest_id: 'cf-partial', contest_revision: digest, judge_kind: 'codeforces' } }));
  let previewReq: any;
  await page.route('**/api/contests/preview', route => {
    previewReq = route.request().postDataJSON();
    return route.fulfill({ json: {
      preview: {
        platform: 'codeforces', contest_ref: '1999', title: 'Codeforces 1999', status: 'finished',
        problems: [{ remote_id: 'A', title: 'Alpha', max_points: 500 }, { remote_id: 'C', title: 'Gamma', max_points: 500 }],
        suggested_languages: [],
      },
      language_presets: [{ id: 'cpp17', label: 'C++17', remote_id: '54' }],
      pdf_info: {
        path: 'contests/paper.pdf', size_bytes: 1024, sha256: digest, page_count: 2,
        problems: [{ id: 'A', title: 'Alpha' }, { id: 'B', title: 'Beta' }],
        problem_ids: ['A', 'B'], text_length: 100, text_truncated: false, extractor: 'fallback',
      },
      problem_map_suggestion: {
        problem_map: { A: 'A' }, confirmed_map: { A: 'A' }, suggested_map: {},
        matches: [{ local_id: 'A', remote_id: 'A', strategy: 'exact', confidence: 'exact' }],
        unmapped_local: ['B'], unmapped_remote: ['C'],
      },
    } });
  });
  let savedCf: any;
  await page.route('**/api/contests/item', route => {
    if (route.request().method() === 'PUT') { savedCf = route.request().postDataJSON(); return route.fulfill({ json: { path: existingCf.path } }); }
    return route.continue();
  });

  await page.goto('/configs');
  await page.getByRole('tab', { name: /Contests/ }).click();
  await page.getByRole('button', { name: '编辑 cf-partial', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  // Full-width two-column workspace: judge settings and problem table are immediately visible without step pagination
  await page.getByRole('button', { name: '拉取赛事信息' }).click();
  await expect(page.getByText(/未自动映射的本地题号/)).toBeVisible();
  // Saved weight A=1 does NOT match upstream C=500 -> 待核对满分 notice shown (points_known=false)
  await expect(page.getByText('待核对满分', { exact: true })).toBeVisible();
  expect(previewReq.manifest_path).toBe('contests/cf-partial.json');
  expect(previewReq.manifest_contest_id).toBe('cf-partial');
  expect(previewReq.pdf_path).toBe('paper.pdf');
  // Existing problem B must NOT be dropped, and explicit mapping A->C must NOT be overwritten by suggestion A->A
  await expect(page.getByLabel('远程题目 1 题号')).toHaveValue('A');
  await expect(page.getByLabel('远程题目 1 远端题号')).toHaveValue('C');
  await expect(page.getByLabel('远程题目 2 题号')).toHaveValue('B');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/configs(\?|$)/);
  expect(savedCf.document.problems).toEqual([{ id: 'A', max_points: 1, remote_id: 'C' }, { id: 'B', max_points: 1000 }]);
  expect(savedCf.document.judge.handle).toBe('cf_bot');
  expect(savedCf.document.judge.auth).toBeUndefined();
  expect(savedCf.document.judge.points_known).toBe(false);

  // Creating a fresh CF contest: preview verifies A=500, but editing A to 1 MUST drop points_known to false;
  // manual confirmation only binds the confirmed weights and invalidates on subsequent edits.
  let createdCf: any;
  await page.route('**/api/contests', route => { createdCf = route.request().postDataJSON(); return route.fulfill({ status: 201, json: { path: 'contests/cf-new/contest.json' } }); });
  await page.route('**/api/contests/preview', route => route.fulfill({ json: {
    preview: { platform: 'codeforces', contest_ref: '2000', title: 'Codeforces 2000', status: 'finished', problems: [{ remote_id: 'A', title: 'Alpha', max_points: 500 }], suggested_languages: [] },
    language_presets: [{ id: 'cpp17', label: 'C++17', remote_id: '54' }],
  } }));
  await page.getByRole('button', { name: '新建 Contest', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/new/);
  await page.getByLabel('Contest ID').fill('cf-new');
  await page.getByRole('tab', { name: '引用本机路径' }).click();
  await page.getByLabel('题面 PDF').fill('contests/cf-new/problems.pdf');
  await page.getByRole('combobox', { name: '判题后端' }).click();
  await page.getByRole('option', { name: 'Codeforces', exact: true }).click();
  await page.getByLabel('Codeforces 赛事 ID').fill('2000');
  await page.getByRole('tab', { name: '环境变量（兼容）' }).click();
  await page.getByLabel('专用用户名（Handle）').fill('cf_bot');
  await page.getByRole('button', { name: '拉取赛事信息' }).click();
  await expect(page.getByLabel('远程题目 1 分值')).toHaveValue('500');
  // Override verified 500 with unverified 1 -> notice appears, points_known becomes false
  await page.getByLabel('远程题目 1 分值').fill('1');
  await expect(page.getByText('待核对满分', { exact: true })).toBeVisible();
  // Confirming binds to weight=1, then changing weight to 2 clears confirmation so restoring 1 does NOT silently reactivate it
  await page.getByLabel(/我已手工核对并确认全部题目满分/).check();
  await expect(page.getByText('题目满分已核对', { exact: true })).toBeVisible();
  await page.getByLabel('远程题目 1 分值').fill('2');
  await expect(page.getByText('待核对满分', { exact: true })).toBeVisible();
  await page.getByLabel('远程题目 1 分值').fill('1');
  await expect(page.getByLabel(/我已手工核对并确认全部题目满分/)).not.toBeChecked();
  await expect(page.getByText('待核对满分', { exact: true })).toBeVisible();
  // Confirming on a custom mirror must match between UI display and saved manifest (points_known=true)
  await page.getByRole('button', { name: /高级：自定义语言与题号映射 JSON/ }).click();
  await page.getByLabel('Base URL').fill('https://mirror.codeforces.com');
  await page.getByLabel(/我已手工核对并确认全部题目满分/).check();
  await expect(page.getByText('题目满分已核对', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '仅保存', exact: true }).click();
  await expect(page).toHaveURL(/\/configs(\?|$)/);
  expect(createdCf.file).toBeUndefined();
  expect(createdCf.document.problems).toEqual([{ id: 'A', max_points: 1 }]);
  expect(createdCf.document.judge.auth).toEqual({ mode: 'env', handle: 'cf_bot' });
  expect(createdCf.document.judge.base_url).toBe('https://mirror.codeforces.com');
  expect(createdCf.document.judge.points_known).toBe(true);

  // PushTargetsPanel surfaces load errors cleanly instead of empty state
  await page.route('**/api/push-targets', route => route.fulfill({ status: 500, json: { error: 'push store unavailable' } }));
  await page.route('**/api/push-deliveries?*', route => route.fulfill({ json: { deliveries: [] } }));
  await page.goto('/connections');
  await page.getByRole('tab', { name: '事件推送' }).click();
  await expect(page.getByText('无法读取 Push Targets')).toBeVisible();
  await expect(page.getByText('push store unavailable')).toBeVisible();
});

test('preserves sub-minute time limit, PDF digest and local judge binding on metadata-only Contest edit and saves QOJ explicit problems', async ({ page }) => {
  await mockShell(page);
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [baseContest] } }));
  const localDoc = {
    kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: 'contest-demo', data_version: 1, title: 'Contest Demo', source: { name: 'Local' },
    materials: { entrypoint: { kind: 'pdf', path: 'contests/contest-demo/problems.pdf', sha256: digest, redistribution: 'restricted' }, attachments: [] },
    problems: [{ id: '1', max_points: 10 }],
    rules: { time_limit_ms: 90_000, max_submissions: 100 },
    judge: { kind: 'local', answers: { path: 'contests/contest-demo/judge.json', sha256: digest, redistribution: 'restricted' } },
  };
  await page.route('**/api/contests/item?*', route => route.fulfill({ json: {
    path: baseContest.path, document: localDoc, valid: true, issues: [], contest_id: 'contest-demo', contest_revision: digest, judge_kind: 'local',
    judge: { schema_version: 1, problems: [{ id: '1', max_points: 10, accepted_answers: ['42'] }] },
  } }));
  let updated: any;
  await page.route('**/api/contests/item', route => {
    if (route.request().method() === 'PUT') { updated = route.request().postDataJSON(); return route.fulfill({ json: { path: baseContest.path } }); }
    return route.continue();
  });
  let createdQoj: any;
  await page.route('**/api/contests', route => {
    createdQoj = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { path: 'contests/qoj-1.json' } });
  });

  await page.goto('/configs');
  await page.getByRole('tab', { name: /Contests/ }).click();
  await page.getByRole('button', { name: '编辑 contest-demo', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  await page.getByLabel('赛事标题').fill('Contest Demo Renamed');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/configs(\?|$)/);
  expect(updated.document.title).toBe('Contest Demo Renamed');
  expect(updated.document.rules.time_limit_ms).toBe(90_000);
  expect(updated.document.materials.entrypoint.sha256).toBe(digest);
  expect(updated.document.judge).toEqual(localDoc.judge);

  // Create QOJ Contest with explicit problems and string language IDs
  await page.getByRole('button', { name: '新建 Contest', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/new/);
  await page.getByLabel('Contest ID').fill('qoj-1');
  await page.getByRole('tab', { name: '引用本机路径' }).click();
  await page.getByLabel('题面 PDF').fill('contests/qoj-1/problems.pdf');
  await page.getByRole('combobox', { name: '判题后端' }).click();
  await page.getByRole('option', { name: 'QOJ', exact: true }).click();
  await page.getByLabel('远程题目 1 题号').fill('A');
  await page.getByLabel('远程题目 1 远端题号').fill('1001');
  await page.getByLabel('远程题目 1 分值').fill('100');
  await page.getByRole('button', { name: '仅保存', exact: true }).click();
  await expect(page).toHaveURL(/\/configs(\?|$)/);
  expect(createdQoj.document.problems).toEqual([{ id: 'A', max_points: 100, remote_id: '1001' }]);
  expect(createdQoj.document.judge.kind).toBe('qoj');
  expect(createdQoj.document.judge.languages).toEqual({ cpp17: 'C++17' });
});

test('updates Contest data and local judge atomically', async ({ page }) => {
  await mockShell(page);
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [baseContest] } }));
  const document = {
    kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: 'contest-demo', data_version: 1, title: 'Contest Demo', source: { name: 'Local' },
    materials: { entrypoint: { kind: 'pdf', path: 'contests/contest-demo/problems.pdf', redistribution: 'restricted' }, attachments: [{ kind: 'text', path: 'contests/contest-demo/note.txt', name: 'note.txt', redistribution: 'restricted' }] },
    rules: { time_limit_ms: 900000, max_submissions: 100 }, judge: { kind: 'local', answers: { path: 'contests/contest-demo/judge.json' } },
  };
  await page.route('**/api/contests/item?*', route => route.fulfill({ json: { path: baseContest.path, document, valid: true, issues: [], contest_id: 'contest-demo', contest_revision: digest, judge_kind: 'local', judge: { schema_version: 1, problems: [{ id: '1', max_points: 10, accepted_answers: ['42'] }] } } }));
  let updated: any;
  await page.route('**/api/contests/item', route => { if (route.request().method() === 'PUT') { updated = route.request().postDataJSON(); return route.fulfill({ json: { path: baseContest.path } }); } return route.continue(); });
  await page.goto('/configs');
  await page.getByRole('tab', { name: /Contests/ }).click();
  await page.getByRole('button', { name: '编辑 contest-demo', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  await expect(page.getByLabel('Contest ID')).toBeDisabled();
  await page.getByLabel('数据版本').fill('2');
  await expect(page.getByLabel('题面 PDF')).toHaveValue('contests/contest-demo/problems.pdf');
  await page.getByLabel('题目 1 可接受答案').fill('99');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page).toHaveURL(/\/configs(\?|$)/);
  expect(updated.path).toBe(baseContest.path);
  expect(updated.document.data_version).toBe(2);
  expect(updated.document.judge.problems[0].accepted_answers).toEqual(['99']);
  expect(updated.document.materials.attachments).toHaveLength(1);
});

test('creates OJ account with multi-format Cookie Importer + session probe and Push Target without echoing secrets', async ({ page }) => {
  let accounts: any[] = [];
  let targets: any[] = [];
  await page.route('**/api/providers', route => route.fulfill({ json: { providers: [] } }));
  await page.route('**/api/oj-accounts/probe', async route => {
    const input = route.request().postDataJSON();
    expect(input.platform).toBe('codeforces');
    expect(input.secret).toBe('JSESSIONID=oj-cookie-secret; 39ce7=xyz');
    return route.fulfill({
      json: {
        ok: true,
        authenticated: true,
        origin: 'https://codeforces.com',
        detected_handle: 'cf_handle',
        message: '已验证登录态：cf_handle',
      },
    });
  });
  await page.route('**/api/oj-accounts', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { accounts } });
    const input = route.request().postDataJSON();
    expect(input.secret).toBe('JSESSIONID=oj-cookie-secret; 39ce7=xyz');
    expect(input.handle).toBe('cf_handle');
    accounts = [{ id: 'cf-main', label: input.label, platform: 'codeforces', handle: input.handle, pool: 'default', transport: 'cookie', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', ready: true, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' }];
    return route.fulfill({ status: 201, json: accounts[0] });
  });
  await page.route('**/api/push-targets', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { targets } });
    const input = route.request().postDataJSON();
    expect(input.secret).toBe('push-secret');
    targets = [{ id: 'local-hook', instance_id: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', label: input.label, url: input.url, approved_origin: 'https://hooks.example.com', enabled: true, events: input.events, auth_mode: 'bearer', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', credential_available: true, timeout_ms: 10000, max_retries: 3, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' }];
    return route.fulfill({ status: 201, json: targets[0] });
  });
  await page.route('**/api/push-deliveries?*', route => route.fulfill({ json: { deliveries: [] } }));
  // Verify legacy /providers route still works identically to /connections
  await page.goto('/providers');
  await page.getByRole('tab', { name: 'OJ 账号池' }).click();
  await page.getByRole('button', { name: '登记第一个账号' }).click();
  // Switching from Hydro with custom URL to Codeforces clears destination-bound URL/cookie/handle
  await page.getByRole('button', { name: /Hydro/ }).click();
  await page.getByLabel(/Hydro 站点地址/).fill('https://hydro.example.com');
  await page.getByRole('button', { name: /Codeforces/ }).click();
  await expect(page.getByText('目标站点：https://codeforces.com')).toBeVisible();

  // Paste Netscape cookies.txt format into CookieImporter -> immediately masked in DOM (never echoed in cleartext)
  const netscapeCookies = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.codeforces.com\tTRUE\t/\tTRUE\t2147483647\tJSESSIONID\toj-cookie-secret',
    '.codeforces.com\tTRUE\t/\tFALSE\t2147483647\t39ce7\txyz',
  ].join('\n');
  await page.getByLabel(/登录 Cookie/).fill(netscapeCookies);
  await expect(page.getByText(/已暂存脱敏 Cookie/)).toBeVisible();
  await expect(page.getByText('JSESSIONID=•••')).toBeVisible();
  await expect(page.getByText('39ce7=•••')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('oj-cookie-secret');

  // If user already typed a conflicting handle, probe asks for confirmation rather than silently overwriting
  await page.getByLabel(/Codeforces 用户名/).fill('manual_handle');
  await page.getByRole('button', { name: '验证并识别用户名' }).click();
  await expect(page.getByLabel(/Codeforces 用户名/)).toHaveValue('manual_handle');
  await page.getByRole('button', { name: '采用探测用户名' }).click();
  await expect(page.getByLabel(/Codeforces 用户名/)).toHaveValue('cf_handle');
  await page.getByRole('button', { name: '创建账号' }).click();
  await expect(page.getByText('Codeforces · cf_handle', { exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('oj-cookie-secret');

  await page.getByRole('tab', { name: '事件推送' }).click();
  await page.getByRole('button', { name: '创建第一个 Target' }).click();
  await page.getByLabel('显示名称').fill('Local Hook');
  await page.getByLabel('Webhook URL').fill('https://hooks.example.com/contestreplay');
  await page.getByRole('combobox', { name: '认证方式' }).click();
  await page.getByRole('option', { name: 'Bearer Token' }).click();
  await page.getByLabel('Webhook Secret', { exact: true }).fill('push-secret');
  await page.getByRole('button', { name: '创建 Target', exact: true }).click();
  await expect(page.getByText('Local Hook', { exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('push-secret');
});

test('does not leak cancelled rotation secrets across OJ accounts or Push Targets', async ({ page }) => {
  const accounts = [
    { id: 'cf-a', label: 'CF A', platform: 'codeforces', handle: 'bot_a', pool: 'default', transport: 'cookie', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', ready: true, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' },
    { id: 'cf-b', label: 'CF B', platform: 'codeforces', handle: 'bot_b', pool: 'default', transport: 'cookie', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', ready: true, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' },
  ];
  const targets = [
    { id: 'hook-a', instance_id: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', label: 'Hook A', url: 'https://a.example.com/hook', approved_origin: 'https://a.example.com', enabled: true, events: ['run.completed'], auth_mode: 'bearer', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', credential_available: true, timeout_ms: 10000, max_retries: 3, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' },
    { id: 'hook-b', instance_id: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', label: 'Hook B', url: 'https://b.example.com/hook', approved_origin: 'https://b.example.com', enabled: true, events: ['run.completed'], auth_mode: 'bearer', credential_ref: 'a720a849-3c7d-4f35-a4bd-51ee0baf7f15', backend: 'file', credential_available: true, timeout_ms: 10000, max_retries: 3, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z' },
  ];
  await page.route('**/api/providers', route => route.fulfill({ json: { providers: [] } }));
  await page.route('**/api/oj-accounts', route => route.fulfill({ json: { accounts } }));
  await page.route('**/api/push-targets', route => route.fulfill({ json: { targets } }));
  await page.route('**/api/push-deliveries?*', route => route.fulfill({ json: { deliveries: [] } }));

  await page.goto('/connections');
  await page.getByRole('tab', { name: 'OJ 账号池' }).click();
  await page.getByRole('button', { name: '轮换 OJ 账号 CF A', exact: true }).click();
  await page.getByLabel('新 Cookie / Session', { exact: true }).fill('JSESSIONID=secret-for-cf-a');
  await expect(page.getByText('JSESSIONID=•••')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('secret-for-cf-a');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '轮换 OJ 账号 CF B', exact: true }).click();
  await expect(page.getByText('JSESSIONID=•••')).toHaveCount(0);
  await expect(page.getByLabel('新 Cookie / Session', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: '取消', exact: true }).click();

  await page.getByRole('tab', { name: '事件推送' }).click();
  await page.getByRole('button', { name: '轮换 Push Target Hook A', exact: true }).click();
  await page.getByLabel('新 Webhook Secret', { exact: true }).fill('secret-for-hook-a');
  await page.getByRole('button', { name: '显示秘密' }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '轮换 Push Target Hook B', exact: true }).click();
  const hookInput = page.getByLabel('新 Webhook Secret', { exact: true });
  await expect(hookInput).toHaveValue('');
  await expect(hookInput).toHaveAttribute('type', 'password');
});

test('Studio V3 layout invariants: all 5 routes render cleanly without overflow or console errors in light/dark mode and Scheme A drawer docks right', async ({ page }) => {
  await mockShell(page);
  await page.route('**/api/batches', route => route.fulfill({ json: { batches: [], busy: false, error: null } }));
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [baseAgent] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [baseContest] } }));
  await page.route('**/api/results/ranked?*', route => route.fulfill({ json: { scoring_mode: null, group_by: 'revision', groups: [], omitted_runs: [] } }));
  await page.route('**/api/coverage', route => route.fulfill({ json: { cells: [] } }));
  await page.route('**/api/oj-accounts', route => route.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/push-targets', route => route.fulfill({ json: { targets: [] } }));
  await page.route('**/api/push-deliveries?*', route => route.fulfill({ json: { deliveries: [] } }));

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  for (const routePath of ['/', '/batches/new', '/results', '/configs', '/connections']) {
    await page.goto(routePath);
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
    // Sidebar uses unified Chinese navigation labels without raw "Providers"
    await expect(page.getByRole('link', { name: /连接与凭据/ })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `horizontal overflow on ${routePath}`).toBeLessThanOrEqual(1);
  }

  // Scheme A SlideDrawer opens docked to the right edge with opaque card surface
  await page.goto('/configs');
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  const vp = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await drawer.boundingBox();
    return box ? Math.abs((box.x + box.width) - vp.width) : 999;
  }).toBeLessThanOrEqual(2);
  const bgAlpha = await drawer.evaluate(el => {
    const bg = getComputedStyle(el).backgroundColor;
    const match = bg.match(/rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/);
    return match?.[1] ? Number(match[1]) : 1;
  });
  expect(bgAlpha).toBe(1);
  // Escape dismisses drawer cleanly
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  // Dark mode toggle + WAI-ARIA keyboard navigation on SegmentedTabs
  await page.getByRole('button', { name: '切换深色主题' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.goto('/connections?tab=oj');
  const ojTab = page.getByRole('tab', { name: 'OJ 账号池', selected: true });
  await expect(ojTab).toBeVisible();
  await expect(ojTab).toHaveAttribute('tabindex', '0');
  await expect(page.getByRole('tab', { name: '模型 API' })).toHaveAttribute('tabindex', '-1');
  await ojTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '事件推送', selected: true })).toBeFocused();
  expect(errors).toEqual([]);
});

test('Wave 3 full-width Contest editor preserves sidebar active state, filter-aware back nav, deep-link redirects, clone flow, and responsive balance', async ({ page }) => {
  await mockShell(page);
  const cfContest = { id: 'cf-2050', path: 'contests/cf-2050/contest.json', title: 'Codeforces 2050', data_version: 1, judge_kind: 'codeforces', problem_count: 2, time_limit_ms: 7_200_000, valid: true, issues: [] };
  const cfDoc = {
    kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: 'cf-2050', data_version: 1, title: 'Codeforces 2050', source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: 'contests/cf-2050/problems.pdf', redistribution: 'restricted' }, attachments: [{ name: 'samples.zip', path: 'contests/cf-2050/samples.zip', redistribution: 'restricted' }] },
    problems: [{ id: 'A', max_points: 500, remote_id: 'A' }, { id: 'B', max_points: 1000, remote_id: 'B' }],
    rules: { time_limit_ms: 7_200_000, max_submissions: 100, scoring_mode: 'cf' },
    judge: { kind: 'codeforces', contest_id: 2050, auth: { mode: 'env', handle: 'cf_bot' }, languages: { cpp17: '54' }, points_known: true },
  };
  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [baseAgent] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [cfContest] } }));
  await page.route('**/api/contests/item?*', route => route.fulfill({ json: { path: cfContest.path, document: cfDoc, valid: true, issues: [], contest_id: 'cf-2050', contest_revision: digest, judge_kind: 'codeforces', auth: { mode: 'env', handle: 'cf_bot' }, points_known: true } }));

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  // Filter on /configs?tab=contests, open full-width edit page, verify sidebar 04 配置库 stays active, then return with filter intact
  await page.goto('/configs?tab=contests&q=2050');
  await expect(page.getByLabel('搜索已有配置')).toHaveValue('2050');
  await page.getByRole('button', { name: '编辑 cf-2050', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  await expect(page.getByRole('link', { name: /配置库/ })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByLabel('Contest ID')).toHaveValue('cf-2050');
  await expect(page.getByText('samples.zip', { exact: true })).toBeVisible();

  // Verify two columns render side-by-side at 1440px and without overflow at 1100px
  await page.setViewportSize({ width: 1440, height: 900 });
  const leftBox = await page.locator('section').first().boundingBox();
  const rightBox = await page.locator('#contest-section-problems').boundingBox();
  expect(leftBox && rightBox && rightBox.x > leftBox.x + 200).toBe(true);
  const overflow1440 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow1440).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 1100, height: 800 });
  const overflow1100 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow1100).toBeLessThanOrEqual(1);

  // Return to config library preserves tab=contests and q=2050
  await page.getByRole('button', { name: '返回配置库' }).click();
  await expect(page).toHaveURL(/\/configs\?.*tab=contests/);
  await expect(page.getByLabel('搜索已有配置')).toHaveValue('2050');

  // Deep-link backward-compatibility redirects
  await page.goto('/configs?tab=contests&action=new');
  await expect(page).toHaveURL(/\/configs\/contests\/new/);
  await expect(page.getByRole('link', { name: /配置库/ })).toHaveAttribute('aria-current', 'page');

  await page.goto(`/configs?tab=contests&edit=${encodeURIComponent(cfContest.path)}`);
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  await expect(page.getByLabel('Contest ID')).toHaveValue('cf-2050');

  // Clone route pre-populates editable copy
  await page.goto(`/configs/contests/new?cloneFrom=${encodeURIComponent(cfContest.path)}`);
  await expect(page.getByLabel('Contest ID')).toHaveValue('cf-2050-copy');
  await expect(page.getByLabel('Contest ID')).toBeEnabled();
  await expect(page.getByText('克隆副本')).toBeVisible();

  expect(errors).toEqual([]);
});

test('Wave 4 grouped Config Library collapse/filter with return state preservation and New Batch 1-click group selection', async ({ page }) => {
  await mockShell(page);
  const scaleAgents = [
    { id: 'codex-low', name: 'GPT-5.3 Codex · Low', path: 'agents/codex-low.toml', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'low', speed_tier: 'standard', provider: 'openai-prod', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'codex-high-fast', name: 'GPT-5.3 Codex · High Fast', path: 'agents/codex-high-fast.toml', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'high', speed_tier: 'fast', provider: 'openai-prod', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'codex-high-ultra', name: 'GPT-5.3 Codex · High Ultrafast', path: 'agents/codex-high-ultra.toml', model: 'openai/gpt-5.3-codex:ultrafast', vendor: 'openai', harness: 'codex', reasoning_effort: 'high', speed_tier: 'ultrafast', provider: 'openai-prod', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'claude-std', name: 'Claude Sonnet 4.5 · Med', path: 'agents/claude-std.toml', model: 'claude-sonnet-4-5-20250929', vendor: 'anthropic', harness: 'codex', reasoning_effort: 'medium', speed_tier: 'standard', provider: 'anthropic-prod', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'claude-broken', name: 'Claude Sonnet 4.5 · Broken', path: 'agents/claude-broken.toml', model: 'claude-sonnet-4-5', vendor: 'anthropic', harness: 'builtin-responses', speed_tier: 'standard', provider: 'anthropic-prod', provider_mode: 'provider', provider_available: false, valid: false, issues: ['Provider is unavailable'] },
  ];
  const scaleContests = [
    { id: 'cf-2050', path: 'contests/cf-2050/contest.json', title: 'Codeforces Round 2050 (Div. 2)', data_version: 1, judge_kind: 'codeforces', problem_count: 6, time_limit_ms: 7_200_000, scoring_mode: 'cf', protocol_preset: 'cf-2h', valid: true, issues: [] },
    { id: 'cf-gym-icpc', path: 'contests/cf-gym-icpc/contest.json', title: 'CF Gym 2025 ICPC Regional', data_version: 1, judge_kind: 'codeforces', problem_count: 11, time_limit_ms: 18_000_000, scoring_mode: 'icpc', protocol_preset: 'icpc-5h', valid: true, issues: [] },
    { id: 'qoj-ec-final', path: 'contests/qoj-ec-final/contest.json', title: 'QOJ EC-Final 2025', data_version: 1, judge_kind: 'qoj', problem_count: 13, time_limit_ms: 18_000_000, scoring_mode: 'icpc', protocol_preset: 'icpc-5h', valid: true, issues: [] },
    { id: 'local-math', path: 'contests/local-math/contest.json', title: 'Local Math Archive', data_version: 1, judge_kind: 'local', problem_count: 4, time_limit_ms: 3_600_000, scoring_mode: 'ioi', protocol_preset: 'short', valid: true, issues: [] },
  ];
  const cfDoc = {
    kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: 'cf-2050', data_version: 1, title: 'Codeforces Round 2050 (Div. 2)', source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: 'contests/cf-2050/problems.pdf', redistribution: 'restricted' } },
    problems: [{ id: 'A', max_points: 500, remote_id: 'A' }],
    rules: { time_limit_ms: 7_200_000, max_submissions: 100, scoring_mode: 'cf', protocol_preset: 'cf-2h' },
    judge: { kind: 'codeforces', contest_id: 2050, auth: { mode: 'env', handle: 'cf_bot' }, languages: { cpp20: '89' }, points_known: true },
  };

  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: scaleAgents } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: scaleContests } }));
  await page.route('**/api/contests/item?*', route => route.fulfill({ json: { path: 'contests/cf-2050/contest.json', document: cfDoc, valid: true, issues: [], contest_id: 'cf-2050', contest_revision: digest, judge_kind: 'codeforces', auth: { mode: 'env', handle: 'cf_bot' }, points_known: true } }));
  await page.route('**/api/matrix', route => {
    const body = route.request().postDataJSON();
    return route.fulfill({ json: { cells: body.agents.flatMap((a: string) => body.contests.map((c: string) => ({ agent: a, contest: c, compatible: true }))) } });
  });
  await page.route('**/api/coverage', route => route.fulfill({ json: { cells: [] } }));
  await page.route('**/api/batches', route => route.fulfill({ json: { batches: [], busy: false, error: null } }));

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  // 1. Config Library Agents: grouped by model family, collapse/expand, multi-dimensional filter
  await page.goto('/configs');
  await expect(page.getByTestId('agents-grouped-list')).toBeVisible();
  await expect(page.getByTestId('agent-group-gpt-5.3-codex')).toContainText('3 个变体');
  await expect(page.getByTestId('agent-group-claude-sonnet-4-5')).toContainText('1 无效');

  await page.getByRole('button', { name: '全部折叠' }).click();
  await expect(page.getByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).toHaveCount(0);
  await page.getByRole('button', { name: '全部展开' }).click();
  await expect(page.getByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).toBeVisible();

  await page.getByTestId('agent-filter-bar').getByRole('button', { name: 'fast', exact: true }).click();
  await expect(page.getByRole('button', { name: 'GPT-5.3 Codex · High Fast' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Claude Sonnet 4.5 · Med' })).toHaveCount(0);

  // 2. Config Library Contests: grouped by platform, filter by Codeforces + CF, open editor & return preserving filters
  await page.getByRole('tab', { name: /Contests/ }).click();
  await expect(page.getByTestId('contests-grouped-list')).toBeVisible();
  await expect(page.getByTestId('contest-group-codeforces')).toContainText('2 场赛事');

  const contestFilterBar = page.getByTestId('contest-filter-bar');
  await contestFilterBar.getByRole('button', { name: /Codeforces/ }).click();
  await contestFilterBar.getByRole('button', { name: 'CF', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Codeforces Round 2050 (Div. 2)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'CF Gym 2025 ICPC Regional' })).toHaveCount(0);

  await page.getByRole('button', { name: '编辑 cf-2050', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/edit/);
  await page.getByRole('button', { name: '返回配置库' }).click();
  await expect(page).toHaveURL(/\/configs\?.*platform=codeforces.*scoring=cf/);
  await expect(page.getByRole('button', { name: 'Codeforces Round 2050 (Div. 2)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'QOJ EC-Final 2025' })).toHaveCount(0);

  // 3. New Batch: Step 1 1-click tri-state group selection + Step 2 grouped in-place quick picker
  await page.goto('/batches/new');
  await expect(page.getByTestId('batch-agents-grouped-list')).toBeVisible();
  const codexGroupBox = page.getByRole('checkbox', { name: '全选模型组 gpt-5.3-codex' });
  await expect(codexGroupBox).toHaveAttribute('aria-checked', 'false');
  await codexGroupBox.click();
  await expect(codexGroupBox).toHaveAttribute('aria-checked', 'true');

  const cfGroupBox = page.getByRole('checkbox', { name: '全选平台组 Codeforces' });
  await cfGroupBox.click();
  await expect(cfGroupBox).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('3 Agents · 2 Contests')).toBeVisible();

  await page.getByRole('button', { name: '调整矩阵', exact: true }).click();
  await expect(page.getByRole('heading', { name: '3 个 Agent × 2 场 Contest' })).toBeVisible();

  // Step 2 in-place Contest picker grouped by platform with 1-click 全选本组
  await page.getByRole('button', { name: /调整 Contest/ }).click();
  await expect(page.getByTestId('matrix-contest-picker-list')).toBeVisible();
  await page.getByRole('button', { name: '全选本组 QOJ' }).click();
  await expect(page.getByRole('heading', { name: '3 个 Agent × 3 场 Contest' })).toBeVisible();

  expect(errors).toEqual([]);
});

test('preserves Agents-tab Wave 4 filters and guards unsaved edits across Contest full-width editor round-trip', async ({ page }) => {
  await mockShell(page);
  const scaleAgents = [
    { id: 'codex-high-fast', name: 'GPT-5.3 Codex · High Fast', path: 'agents/codex-high-fast.toml', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'high', speed_tier: 'fast', provider: 'demo', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'codex-unready-fast', name: 'GPT-5.3 Codex · Unready Fast', path: 'agents/codex-unready-fast.toml', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'medium', speed_tier: 'fast', provider: 'missing', provider_mode: 'provider', provider_available: false, valid: true, issues: [] },
    { id: 'gemini-exp', name: 'Gemini 2.5 Pro Exp', path: 'agents/gemini-exp.toml', model: 'google/gemini-2.5-pro-exp-03-25', vendor: 'google', harness: 'codex', reasoning_effort: 'high', speed_tier: 'standard', provider: 'demo', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
    { id: 'gemini-preview', name: 'Gemini 2.5 Pro Preview', path: 'agents/gemini-preview.toml', model: 'google/gemini-2.5-pro-preview-06-05', vendor: 'google', harness: 'codex', reasoning_effort: 'medium', speed_tier: 'standard', provider: 'demo', provider_mode: 'provider', provider_available: true, valid: true, issues: [] },
  ];

  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: scaleAgents } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [] } }));
  await page.route('**/api/batches', route => route.fulfill({ json: { batches: [], busy: false, error: null } }));

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.goto('/configs');
  // Unready badge is visible on the grouped header, and -exp-03-25 merges with -preview-06-05 under gemini-2.5-pro
  await expect(page.getByTestId('agent-group-gpt-5.3-codex')).toContainText('1 未就绪');
  await expect(page.getByTestId('agent-group-gemini-2.5-pro')).toContainText('2 个变体');

  // Filter Agents by status=attention + speed=fast + flat view
  const filterBar = page.getByTestId('agent-filter-bar');
  await filterBar.getByRole('button', { name: /异常或旧版/ }).click();
  await filterBar.getByRole('button', { name: 'fast', exact: true }).click();
  await page.getByRole('button', { name: '平铺', exact: true }).click();
  await expect(page.getByRole('button', { name: 'GPT-5.3 Codex · Unready Fast' })).toBeVisible();

  // Open Contest full-width editor from Agents tab, make a dirty edit, and test unsaved-changes dialog
  await page.getByRole('button', { name: '新建 Contest', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/new\?.*returnTab=agents.*returnSpeed=fast.*returnStatus=attention/);

  await page.getByLabel('Contest ID').fill('draft-contest');
  await expect(page.getByText('未保存', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '返回配置库' }).click();
  await expect(page.getByText('放弃未保存的修改？')).toBeVisible();

  // Cancel keeps user on editor
  await page.getByRole('button', { name: '返回', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\/contests\/new/);

  // Confirm discards and restores Agents tab + all Wave 4 filters
  await page.getByRole('button', { name: '返回配置库' }).click();
  await page.getByRole('button', { name: '放弃并返回', exact: true }).click();
  await expect(page).toHaveURL(/\/configs\?.*tab=agents.*view=flat.*speed=fast.*status=attention/);
  await expect(page.getByRole('button', { name: 'GPT-5.3 Codex · Unready Fast' })).toBeVisible();

  expect(errors).toEqual([]);
});

test('scans and cleans orphan materials in 1 click and previews + hands off legacy Agent into v1 create draft', async ({ page }) => {
  await mockShell(page);
  const legacyAgent = {
    id: 'demo-legacy',
    path: 'examples/demo/legacy.toml',
    model: 'gpt-5.3-codex',
    harness: 'codex',
    provider_mode: 'legacy_env',
    provider_available: false,
    credential_ready: true,
    valid: true,
    issues: [],
  };
  let orphans = [
    {
      path: 'managed/old-round/entrypoint/statement-1234.pdf',
      contest_id: 'old-round',
      kind: 'entrypoint',
      name: 'statement-1234.pdf',
      size_bytes: 153_600,
      updated_at: '2026-06-01T08:00:00.000Z',
    },
  ];
  let createdV1Payload: any = null;

  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents: [baseAgent, legacyAgent] } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests: [baseContest] } }));
  await page.route('**/api/batches', route => route.fulfill({ json: { batches: [], busy: false, error: null } }));
  await page.route('**/api/contests/materials*', route => {
    const method = route.request().method();
    if (method === 'GET') {
      const totalBytes = orphans.reduce((sum, item) => sum + item.size_bytes, 0);
      return route.fulfill({ json: { orphans, count: orphans.length, total_bytes: totalBytes } });
    }
    if (method === 'DELETE') {
      const deleted = orphans.map(o => o.path);
      orphans = [];
      return route.fulfill({ json: { deleted, count: deleted.length } });
    }
    return route.continue();
  });
  await page.route('**/api/agents/item?*', route => route.fulfill({
    json: {
      path: legacyAgent.path,
      format: 'toml',
      document: {
        id: 'demo-legacy',
        harness: 'codex',
        api: 'responses',
        model: 'gpt-5.3-codex',
        reasoning_effort: 'high',
        base_url: 'https://api.openai.com/v1',
        api_key_env: 'OPENAI_API_KEY',
      },
      valid: true,
      issues: [],
      id: 'demo-legacy',
      model: 'gpt-5.3-codex',
      harness: 'codex',
    },
  }));
  await page.route('**/api/agents/migrate-preview?*', route => route.fulfill({
    json: {
      source_path: legacyAgent.path,
      source_format: 'toml',
      legacy_fields: {
        id: 'demo-legacy',
        harness: 'codex',
        model: 'gpt-5.3-codex',
        api: 'responses',
        base_url: 'https://api.openai.com/v1',
        api_key_env: 'OPENAI_API_KEY',
        reasoning_effort: 'high',
        matched_provider: 'demo',
      },
      suggested_manifest: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'demo-legacy',
        vendor: 'openai',
        model: 'gpt-5.3-codex',
        speed_tier: 'standard',
        provider: 'demo',
        harness: {
          kind: 'codex',
          version: '0.170.0',
          options: { reasoning_effort: 'high' },
        },
      },
      suggested_toml: 'kind = "contestreplay.dev/agent"\nschema_version = 1\nid = "demo-legacy"\nprovider = "demo"\nmodel = "gpt-5.3-codex"\n',
      suggested_path: 'agents/demo-legacy.toml',
      warnings: ['旧版配置依赖环境变量 OPENAI_API_KEY；迁移后由本机 Provider 管理凭据，不会将密钥写入清单。'],
      can_auto_migrate: true,
    },
  }));
  await page.route('**/api/agents', route => {
    if (route.request().method() === 'POST') {
      createdV1Payload = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: { path: 'agents/demo-legacy.toml' } });
    }
    return route.continue();
  });

  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));

  // 1. Orphan materials scan modal lists seeded orphan file, cleans it in 1 click, and re-scans to empty
  await page.goto('/configs?tab=contests');
  await page.getByRole('button', { name: '孤儿材料检查' }).click();
  const dialog = page.getByTestId('orphan-materials-dialog');
  await expect(dialog.getByText('statement-1234.pdf')).toBeVisible();
  await expect(dialog.getByText(/可释放 150\.0 KB/)).toBeVisible();

  await dialog.getByRole('button', { name: /一键清理 1 个文件/ }).click();
  await dialog.getByRole('button', { name: /确认清理/ }).click();
  await expect(dialog.getByTestId('orphan-materials-empty')).toContainText('工作区无未引用孤儿材料');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();

  // 2. Legacy Agent opens read-only migration preview and hands off into a pre-filled v1 Agent create draft
  await page.getByRole('tab', { name: /Agents/ }).click();
  await page.getByRole('button', { name: '编辑 demo-legacy', exact: true }).click();
  await page.getByTestId('legacy-migration-preview-toggle').click();
  await expect(page.getByTestId('legacy-migration-toml')).toContainText('kind = "contestreplay.dev/agent"');

  await page.getByTestId('adopt-migration-draft-btn').click();
  await expect(page.getByTestId('agent-migration-draft-banner')).toContainText(legacyAgent.path);
  await expect(page.getByLabel('Agent ID')).toHaveValue('demo-legacy');
  await expect(page.getByLabel('模型标识')).toHaveValue('gpt-5.3-codex');
  await page.getByRole('button', { name: '仅保存', exact: true }).click();

  await expect.poll(() => createdV1Payload?.document?.id).toBe('demo-legacy');
  expect(createdV1Payload.document.kind).toBe('contestreplay.dev/agent');
  expect(createdV1Payload.document.provider).toBe('demo');
  expect(errors).toEqual([]);
});
