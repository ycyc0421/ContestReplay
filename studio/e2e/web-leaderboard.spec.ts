import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

const DIST_WEB_DIR = resolve(import.meta.dirname, '../../dist/web');
const SAMPLE_IMPORT_PATH = resolve(import.meta.dirname, '../../web/public/data/sample-import.json');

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
      res.setHeader('Content-Security-Policy', "default-src 'self'; font-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'");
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

test.describe('Public Static Web Leaderboard (dist/web)', () => {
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

  test('renders pure static dist/web with Policy C/A toggle, Standard/Fast tracks, local results.json import, consistency isolation, and Ghost Racing', async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', err => pageErrors.push(String(err)));

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Default Model Representative view (Policy C) loads cleanly with zero overflow
    await expect(page.getByRole('heading', { name: '公开算法竞赛评测榜单' })).toBeVisible();
    await expect(page.getByTestId('standings-row-codex-gpt53-high-fast')).toBeVisible();

    const overflowLight = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowLight).toBeLessThanOrEqual(1);

    // 2. Expand model variants inline
    const expandBtn = page.getByTestId('expand-variants-gpt-5.3-codex');
    await expandBtn.click();
    await expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('variant-row-codex-gpt53-high-std')).toBeVisible();
    await expect(page.getByTestId('variant-row-codex-gpt53-med-ultrafast')).toBeVisible();

    // 3. Switch to 全部配置 (Policy A) and 仅 Standard speed track
    await page.getByRole('tab', { name: '全部配置' }).click();
    await expect(page.getByTestId('standings-row-codex-gpt53-low-std')).toBeVisible();

    await page.getByRole('tab', { name: '仅 Standard' }).click();
    await expect(page.getByTestId('standings-row-codex-gpt53-high-fast')).toHaveCount(0);
    await expect(page.getByTestId('standings-row-codex-gpt53-high-std')).toBeVisible();

    // Restore 全部赛道 + 模型主代表
    await page.getByRole('tab', { name: '全部赛道' }).click();
    await page.getByRole('tab', { name: '模型主代表' }).click();

    // 4. Import local results.json file (contains 1 consistent + 1 mismatched self-run)
    await page.getByRole('button', { name: /导入自跑 results\.json/ }).click();
    await page.getByTestId('results-file-input').setInputFiles(SAMPLE_IMPORT_PATH);

    const audit = page.getByTestId('import-audit-report');
    await expect(audit).toBeVisible();
    await expect(audit.getByText('我的本机调优 Codex · High')).toBeVisible();
    await expect(audit.getByText('协议与数据版本一致')).toBeVisible();
    await expect(audit.getByText('旧协议自跑 Run (v1)')).toBeVisible();
    await expect(audit.getByText('不一致（已隔离）')).toBeVisible();

    await page.getByRole('button', { name: '返回榜单查看对比' }).click();

    // Consistent self-run highlighted in standings, mismatched run isolated with explicit diff reasons
    const selfRow = page.getByTestId('standings-row-local-codex-tuned');
    await expect(selfRow).toBeVisible();
    await expect(selfRow.getByText('自跑导入')).toBeVisible();

    const mismatchPanel = page.getByTestId('mismatch-isolation-panel');
    await expect(mismatchPanel).toBeVisible();
    await expect(mismatchPanel.getByText('旧协议自跑 Run (v1)')).toBeVisible();
    await expect(mismatchPanel.getByText('评测协议摘要不一致')).toBeVisible();
    await expect(mismatchPanel.getByText('场次数据版本不一致')).toBeVisible();

    // 5. Launch Ghost Racing comparing official top run + imported consistent self-run
    await page.getByTestId('standings-row-codex-gpt53-high-fast').getByRole('checkbox').click();
    await page.getByTestId('standings-row-local-codex-tuned').getByRole('checkbox').click();
    await page.getByRole('button', { name: /进入赛时竞速对比/ }).click();

    await expect(page.getByTestId('ghost-race-view')).toBeVisible();
    await expect(page.getByTestId('ghost-curve-codex-gpt53-high-fast')).toBeVisible();
    await expect(page.getByTestId('ghost-curve-local-codex-tuned')).toBeVisible();
    await expect(page.getByTestId('ghost-standing-local-codex-tuned')).toBeVisible();

    // 6. Toggle Dark Mode & check zero horizontal overflow in dark mode + 1100px width
    await page.getByRole('button', { name: '切换深色主题' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    const overflowDark = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflowDark).toBeLessThanOrEqual(1);

    await page.setViewportSize({ width: 1100, height: 900 });
    await page.getByRole('tab', { name: '排行榜' }).click();
    const overflow1100 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow1100).toBeLessThanOrEqual(1);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
