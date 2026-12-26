import { makeVmFingerprint } from '../../web/src/test/vm-fingerprint';
import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';

const DIST_WEB_DIR = resolve(import.meta.dirname, '../../dist/web');
const SAMPLE_IMPORT_PATH = resolve(import.meta.dirname, '../../web/public/data/sample-import.json');
const OFFICIAL_RESULTS_PATH = resolve(import.meta.dirname, '../../web/public/data/official-results.json');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

function startStaticWebServer(rootDir: string): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
      const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
      const full = resolve(rootDir, rel);
      if (!full.startsWith(rootDir) || !existsSync(full) || !statSync(full).isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }
      const ext = extname(full);
      res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; font-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
      );
      res.end(readFileSync(full));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind static test server'));
        return;
      }
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test.describe('Classic XCPCIO Precision Board (dist/web)', () => {
  let server: Server;
  let baseUrl: string;

  test.beforeAll(async () => {
    const started = await startStaticWebServer(DIST_WEB_DIR);
    server = started.server;
    baseUrl = started.url;
  });

  test.afterAll(async () => {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  });

  test('isolates a matching local run when only the execution environment changes', async ({ page }) => {
    const [run] = JSON.parse(readFileSync(SAMPLE_IMPORT_PATH, 'utf8')).results;
    const changed = { ...run, environment_fingerprint: makeVmFingerprint(run.protocol_sha256) };
    await page.goto(baseUrl);
    await page.getByRole('button', { name: /导入自跑 results\.json/ }).click();
    await page.getByTestId('results-file-input').setInputFiles({
      name: 'environment-only.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ schema_version: 4, results: [changed] })),
    });
    const report = page.getByTestId('import-audit-report');
    await expect(report.getByText(/执行环境指纹不一致/)).toBeVisible();
    await expect(report).not.toContainText(/评测协议摘要不一致|场次数据版本不一致|场次材料修订不一致/);
    await page.getByRole('button', { name: '返回榜单查看对比' }).click();
    const panel = page.getByTestId('mismatch-isolation-panel');
    await expect(panel.getByText(/执行环境指纹不一致/)).toBeVisible();
    const row = page.getByTestId(`standings-row-${run.agent_id}`);
    await expect(row).toHaveCount(0);
    const preview = panel.getByRole('checkbox');
    await preview.check();
    await expect(row.locator('td').first()).toHaveText('—');
    await expect(row.getByRole('checkbox')).toBeDisabled();
    await preview.uncheck();
    await expect(row).toHaveCount(0);
  });

  test('verifies XCPC board, Policy A two-layer merging, repeat run switching, problem breakdown popover, brand icons, duplicate conflict handling, Ghost Racing, and 1440/1100 light & dark zero-overflow', async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Default School Rank view loads cleanly with zero page overflow & inline brand SVG icons
    await expect(page.getByText('ContestReplay 公开榜单')).toBeVisible();
    const topRow = page.getByTestId('standings-row-codex-gpt53-high-fast');
    await expect(topRow).toBeVisible();
    await expect(topRow.locator('[data-vendor-brand="openai"] svg')).toBeVisible();
    await expect(page.getByTestId('xcpc-summary-footer')).toBeVisible();

    const overflowLight = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowLight).toBeLessThanOrEqual(1);

    // 2. Layer-1 repeat aggregation: ×3 badge defaults to Best Run (9 / 1082), clicking switches to Run #3 (8 / 930) & back
    const runsBadge = page.getByTestId('runs-badge-codex-gpt53-high-fast');
    await expect(runsBadge).toHaveText('×3');
    await expect(topRow).toContainText('1082');

    await runsBadge.click();
    await expect(page.getByTestId('entrant-runs-popover-codex-gpt53-high-fast')).toBeVisible();
    await page.getByTestId('select-repeat-run-codex-gpt53-high-fast-3').click();
    await expect(topRow).toContainText('930');
    await page.getByTestId('select-repeat-run-codex-gpt53-high-fast-1').click();
    await expect(topRow).toContainText('1082');
    await page.keyboard.press('Escape');

    // 3. Per-problem submission & penalty formula popover
    await page.getByTestId('pcell-codex-gpt53-high-fast-C').click();
    const popover = page.getByTestId('problem-breakdown-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toContainText('42 min + 1 × 20 min');
    await expect(popover).toContainText('= 62 min');
    await page.keyboard.press('Escape');

    // 4. Expand model sibling variants inline (* rank marker) aligned with A-J grid
    const expandBtn = page.getByTestId('expand-variants-gpt-5.3-codex');
    await expandBtn.click();
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
    const variantStd = page.getByTestId('variant-row-codex-gpt53-high-std');
    await expect(variantStd).toBeVisible();
    await expect(variantStd.locator('td').first()).toHaveText('*');
    await expect(page.getByTestId('variant-row-codex-gpt53-med-ultrafast')).toBeVisible();

    // 5. Switch to Team Rank (全部配置（队排）) and Standard track (仅 Standard)
    await page.getByRole('tab', { name: '全部配置（队排）' }).click();
    await expect(page.getByTestId('standings-row-codex-gpt53-low-std')).toBeVisible();

    await page.getByRole('tab', { name: '仅 Standard' }).click();
    await expect(page.getByTestId('standings-row-codex-gpt53-high-fast')).toHaveCount(0);
    await expect(page.getByTestId('standings-row-codex-gpt53-high-std')).toBeVisible();

    // Restore All tracks + School Rank
    await page.getByRole('tab', { name: '全部赛道' }).click();
    await page.getByRole('tab', { name: '按模型合并（校排）' }).click();

    // 6. Import custom results.json containing consistent run + mismatched run + duplicate run_id conflict
    const sampleJson = JSON.parse(readFileSync(SAMPLE_IMPORT_PATH, 'utf8'));
    const officialJson = JSON.parse(readFileSync(OFFICIAL_RESULTS_PATH, 'utf8'));
    const conflictPayload = {
      schema_version: 4,
      results: [
        sampleJson.results[0],
        {
          ...sampleJson.results[1],
          environment_fingerprint: makeVmFingerprint(sampleJson.results[1].protocol_sha256),
        },
        {
          ...officialJson.results[0],
          agent_name: '冲突重号测试 Run',
          score: 10,
        },
      ],
    };

    await page.getByRole('button', { name: /导入自跑 results\.json/ }).click();
    await page.getByTestId('results-file-input').setInputFiles({
      name: 'custom-with-conflict.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(conflictPayload), 'utf8'),
    });

    await expect(page.getByTestId('import-duplicate-conflicts')).toBeVisible();
    await expect(page.getByTestId('import-duplicate-conflicts')).toContainText('内容冲突');

    const audit = page.getByTestId('import-audit-report');
    await expect(audit).toBeVisible();
    await expect(audit.getByText(/执行环境指纹不一致/)).toBeVisible();
    await expect(audit.getByText(/vexelos-vm\/vexelos-x86_64-musl-abi-v1/)).toBeVisible();
    await expect(audit.getByText('我的本机调优 Codex · High')).toBeVisible();
    await expect(audit.getByText('协议与数据版本一致')).toBeVisible();
    await expect(audit.getByText('旧协议自跑 Run (v1)')).toBeVisible();
    await expect(audit.getByText('不一致（已隔离）')).toBeVisible();

    await page.getByRole('button', { name: '返回榜单查看对比' }).click();

    // Consistent self-run highlighted in XCPC board; mismatch isolated
    const selfRow = page.getByTestId('standings-row-local-codex-tuned');
    await expect(selfRow).toBeVisible();
    await expect(selfRow).toContainText('自跑 ✓一致');

    const mismatchPanel = page.getByTestId('mismatch-isolation-panel');
    await expect(mismatchPanel).toBeVisible();
    await expect(mismatchPanel.getByText(/执行环境指纹不一致/)).toBeVisible();
    await expect(mismatchPanel.getByText(/vexelos-vm\/vexelos-x86_64-musl-abi-v1/)).toBeVisible();
    await expect(mismatchPanel.getByText('评测协议摘要不一致')).toBeVisible();
    await expect(mismatchPanel.getByText('场次数据版本不一致')).toBeVisible();

    // 7. Launch Ghost Racing comparing official top run + imported consistent self-run
    await page.getByTestId('standings-row-codex-gpt53-high-fast').getByRole('checkbox').click();
    await page.getByTestId('standings-row-local-codex-tuned').getByRole('checkbox').click();
    await page.getByTestId('toggle-ghost-race').click();

    await expect(page.getByTestId('ghost-race-view')).toBeVisible();
    await expect(page.getByTestId('ghost-curve-codex-gpt53-high-fast')).toBeVisible();
    await expect(page.getByTestId('ghost-curve-local-codex-tuned')).toBeVisible();
    await expect(page.getByTestId('ghost-standing-local-codex-tuned')).toBeVisible();
    await expect(page.getByTestId('ghost-standing-local-codex-tuned').locator('[data-vendor-brand="openai"] svg')).toBeVisible();

    // 8. Dark mode & 1100×800 zero page-level overflow
    await page.getByRole('button', { name: '切换深色主题' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    const overflowDark = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowDark).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 1100, height: 800 });
    await page.getByTestId('toggle-ghost-race').click();
    await expect(page.getByTestId('standings-row-codex-gpt53-high-fast')).toBeVisible();
    const overflow1100 = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow1100).toBeLessThanOrEqual(1);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
