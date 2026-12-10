import { test, expect } from '@playwright/test';

const digest = 'a'.repeat(64);
const batch1 = '11111111-1111-4111-8111-111111111111';
const batch2 = '22222222-2222-4222-8222-222222222222';
const batch3 = '33333333-3333-4333-8333-333333333333';
const chunkGroupId = 'chk_wave6e2e0011223344556677';

function buildScaleContests(count: number) {
  return Array.from({ length: count }, (_, idx) => {
    const n = String(idx + 1).padStart(3, '0');
    const platform = idx < 90 ? 'codeforces' : idx < 110 ? 'qoj' : 'local';
    return {
      id: `cf-scale-${n}`,
      path: `contests/cf-scale-${n}/contest.json`,
      title: `Scale Round #${n}`,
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

function buildScaleAgents() {
  return [
    {
      id: 'codex-high',
      name: 'GPT-5.3 Codex · High',
      path: 'agents/codex-high.toml',
      model: 'gpt-5.3-codex',
      vendor: 'openai',
      harness: 'codex',
      reasoning_effort: 'high',
      speed_tier: 'standard',
      provider: 'openai-prod',
      provider_mode: 'provider',
      provider_available: true,
      valid: true,
      issues: [],
    },
    {
      id: 'codex-fast',
      name: 'GPT-5.3 Codex · Fast',
      path: 'agents/codex-fast.toml',
      model: 'gpt-5.3-codex',
      vendor: 'openai',
      harness: 'codex',
      reasoning_effort: 'medium',
      speed_tier: 'fast',
      provider: 'openai-prod',
      provider_mode: 'provider',
      provider_available: true,
      valid: true,
      issues: [],
    },
  ];
}

test('handles 120 Contests with bounded windowed DOM, chunked Step 3 launch, and Dashboard chunk badges', async ({ page }) => {
  const agents = buildScaleAgents();
  const contests = buildScaleContests(120);
  let launchedBatches: unknown[] = [];

  await page.route('**/api/catalog/agents', route => route.fulfill({ json: { agents } }));
  await page.route('**/api/catalog/contests', route => route.fulfill({ json: { contests } }));
  await page.route('**/api/coverage', route => route.fulfill({ json: { cells: [] } }));
  await page.route('**/api/batches', route => route.fulfill({ json: { batches: launchedBatches, error: null, busy: false } }));
  await page.route('**/api/matrix', route => {
    const req = route.request().postDataJSON() as { agents: string[]; contests: string[] };
    const cells = req.agents.flatMap(a => req.contests.map(c => ({ agent: a, contest: c, compatible: true })));
    return route.fulfill({ json: { cells } });
  });
  await page.route('**/api/preflight', route =>
    route.fulfill({
      json: {
        ok: true,
        checked_at: '2026-01-01T00:00:00.000Z',
        images: [{ harness: 'codex', image: 'cr-codex:latest', ok: true }],
        agents: [],
        contests: [],
        compatibility: [],
      },
    }),
  );

  let lastPlanChunkSize: number | undefined;
  await page.route('**/api/plan', route => {
    const req = route.request().postDataJSON() as { cells: Array<{ agent: string; contest: string }>; chunk_size?: number };
    lastPlanChunkSize = req.chunk_size;
    const chunkSize = req.chunk_size ?? 1000;
    const total = req.cells.length;
    const chunkCount = Math.ceil(total / chunkSize);
    const previewJobs = req.cells.slice(0, Math.min(chunkSize, total)).map((c, idx) => ({
      agent_id: 'codex-high',
      agent_name: 'GPT-5.3 Codex · High',
      agent_revision: digest,
      contest_id: `cf-scale-${String(idx + 1).padStart(3, '0')}`,
      contest_title: `Scale Round #${String(idx + 1).padStart(3, '0')}`,
      data_version: 1,
      protocol_preset: 'cf-2h',
      protocol_sha256: digest,
    }));
    if (chunkCount <= 1) {
      return route.fulfill({
        json: {
          token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          jobs: previewJobs,
        },
      });
    }
    const chunks = Array.from({ length: chunkCount }, (_, i) => {
      const start = i * chunkSize;
      const count = Math.min(chunkSize, total - start);
      return {
        chunk_index: i + 1,
        chunk_total: chunkCount,
        cell_count: count,
        job_count: count,
      };
    });
    return route.fulfill({
      json: {
        token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        jobs: previewJobs,
        chunked: true,
        chunk_group_id: chunkGroupId,
        chunk_count: chunkCount,
        total_cells: total,
        total_jobs: total,
        chunks,
      },
    });
  });

  await page.route('**/api/batches/chunked', route => {
    launchedBatches = [
      {
        id: batch1,
        created_at: '2026-01-01T08:00:00.000Z',
        chunk_group_id: chunkGroupId,
        chunk_index: 1,
        chunk_total: 3,
        jobs: [{ status: 'completed', run_id: '44444444-4444-4444-8444-444444444444', agent_id: 'codex-high', agent_name: 'GPT-5.3 Codex · High', agent_revision: digest, contest_id: 'cf-scale-001', contest_title: 'Scale Round #001', data_version: 1, harness: 'codex' }],
      },
      {
        id: batch2,
        created_at: '2026-01-01T08:00:00.000Z',
        chunk_group_id: chunkGroupId,
        chunk_index: 2,
        chunk_total: 3,
        jobs: [{ status: 'running', run_id: '55555555-5555-4555-8555-555555555555', agent_id: 'codex-high', agent_name: 'GPT-5.3 Codex · High', agent_revision: digest, contest_id: 'cf-scale-051', contest_title: 'Scale Round #051', data_version: 1, harness: 'codex' }],
      },
      {
        id: batch3,
        created_at: '2026-01-01T08:00:00.000Z',
        chunk_group_id: chunkGroupId,
        chunk_index: 3,
        chunk_total: 3,
        jobs: [{ status: 'queued', agent_id: 'codex-high', agent_name: 'GPT-5.3 Codex · High', agent_revision: digest, contest_id: 'cf-scale-101', contest_title: 'Scale Round #101', data_version: 1, harness: 'codex' }],
      },
    ];
    return route.fulfill({
      status: 202,
      json: {
        id: batch1,
        batch_ids: [batch1, batch2, batch3],
        chunk_group_id: chunkGroupId,
        chunk_count: 3,
      },
    });
  });

  // 1. Verify Config Library bounded windowed rendering on 120 Contests
  await page.goto('/configs?tab=contests');
  const cfGroup = page.getByTestId('contest-group-list-codeforces');
  await expect(cfGroup).toHaveAttribute('data-virtualized', 'true');
  await expect(cfGroup).toHaveAttribute('data-total-count', '90');
  const renderedRows = Number(await cfGroup.getAttribute('data-rendered-count'));
  expect(renderedRows).toBeLessThan(35);

  // Search narrows accurately to item #117
  await page.getByLabel('搜索已有配置').fill('Scale Round #117');
  await expect(page.getByText('Scale Round #117')).toBeVisible();

  // 2. Navigate to New Batch, verify bounded windowing + select all 120 contests + 1 agent
  await page.goto('/batches/new');
  const batchCfGroup = page.getByTestId('batch-contest-group-list-codeforces');
  await expect(batchCfGroup).toHaveAttribute('data-virtualized', 'true');
  expect(Number(await batchCfGroup.getAttribute('data-rendered-count'))).toBeLessThan(30);

  await page.getByRole('checkbox', { name: /GPT-5\.3 Codex · High/ }).click();
  await page.getByRole('button', { name: '选择当前结果' }).nth(1).click();
  await expect(page.getByText('120 个结果 · 120 已选')).toBeVisible();

  // Go to Step 2 Matrix -> Step 3 Review
  await page.getByRole('button', { name: '调整矩阵', exact: true }).click();
  await page.getByRole('button', { name: '核对执行计划', exact: true }).click();

  // Select 50 cells / chunk in Step 3 Review -> triggers 3-chunk schedule
  await page.getByLabel('单批分片上限').click();
  await page.getByRole('option', { name: '50 格 / 分片', exact: true }).click();

  await expect(page.getByTestId('chunked-plan-summary')).toBeVisible();
  await expect(page.getByText('将自动拆分为 3 个分片批次依次执行')).toBeVisible();
  expect(lastPlanChunkSize).toBe(50);

  // Launch chunked batches -> Dashboard shows 分片 1/3, 2/3, 3/3 badges
  await page.getByRole('button', { name: '确认并启动 3 个分片批次' }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByTestId('batch-chunk-badge')).toHaveCount(3);
  await expect(page.getByText('分片 1/3')).toBeVisible();
  await expect(page.getByText('分片 2/3')).toBeVisible();
  await expect(page.getByText('分片 3/3')).toBeVisible();
});
