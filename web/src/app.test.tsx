import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeVmFingerprint } from './test/vm-fingerprint';
import { App } from './App';
import { datasetMetaSchema, MAX_IMPORT_BYTES, parseResultsBundleText, type NormalizedResult } from './lib/results-schema';

function loadFixtures() {
  const officialRaw = readFileSync(resolve(import.meta.dirname, '../public/data/official-results.json'), 'utf8');
  const sampleRaw = readFileSync(resolve(import.meta.dirname, '../public/data/sample-import.json'), 'utf8');
  const metaRaw = readFileSync(resolve(import.meta.dirname, '../public/data/dataset-meta.json'), 'utf8');

  const official = parseResultsBundleText(officialRaw, 'official');
  const sample = parseResultsBundleText(sampleRaw, 'imported');
  const meta = datasetMetaSchema.parse(JSON.parse(metaRaw));

  if (!official.ok || !sample.ok) throw new Error('Invalid fixture data');
  return { official: official.results, sample: sample.results, meta, sampleRaw };
}

describe('Classic XCPCIO Precision Board App', () => {
  it('renders School Rank by default, aggregates ×3 repeat runs (Best Run default), expands sibling variants, and opens per-problem penalty popover', async () => {
    const user = userEvent.setup();
    const { official, sample, meta } = loadFixtures();

    render(<App initialOfficialResults={official} initialDatasetMeta={meta} initialSampleResults={sample} />);

    // Default School Rank renders topbar + XCPC board + Σ footer
    expect(screen.getByText('ContestReplay 公开榜单')).toBeInTheDocument();
    expect(screen.getByTestId('xcpc-summary-footer')).toBeInTheDocument();

    const topRow = screen.getByTestId('standings-row-codex-gpt53-high-fast');
    expect(topRow).toBeInTheDocument();
    expect(within(topRow).getByText('9')).toBeInTheDocument();
    expect(within(topRow).getByText('1082')).toBeInTheDocument();

    // Layer-1 repeat aggregation: ×3 badge switches displayed run in row!
    const runsBadge = screen.getByTestId('runs-badge-codex-gpt53-high-fast');
    expect(runsBadge).toHaveTextContent('×3');
    await user.click(runsBadge);
    expect(screen.getByTestId('entrant-runs-popover-codex-gpt53-high-fast'))
      .toHaveTextContent('docker / linux-x86_64-oci-legacy / container_1to1');
    await user.click(screen.getByTestId('select-repeat-run-codex-gpt53-high-fast-3'));
    expect(within(topRow).getByText('8')).toBeInTheDocument();
    expect(within(topRow).getByText('930')).toBeInTheDocument();

    // Switch back to Run #1 Best Run
    await user.click(screen.getByTestId('select-repeat-run-codex-gpt53-high-fast-1'));
    expect(within(topRow).getByText('1082')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Click Problem C cell -> opens submission & penalty formula breakdown popover (42 min + 1 × 20 min = 62 min)
    await user.click(screen.getByTestId('pcell-codex-gpt53-high-fast-C'));
    const popover = screen.getByTestId('problem-breakdown-popover');
    expect(within(popover).getByText(/42 min \+ 1 × 20 min/)).toBeInTheDocument();
    expect(within(popover).getByText('= 62 min')).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Expand gpt-5.3-codex sibling variants inline (* rows)
    const expandBtn = screen.getByTestId('expand-variants-gpt-5.3-codex');
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(expandBtn);
    expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
    const siblingStd = screen.getByTestId('variant-row-codex-gpt53-high-std');
    expect(siblingStd).toBeInTheDocument();
    expect(within(siblingStd).getByText('*')).toBeInTheDocument();
    expect(screen.getByTestId('variant-row-codex-gpt53-med-ultrafast')).toBeInTheDocument();

    // Switch to 仅 Standard -> re-selects Standard config as model representative
    await user.click(screen.getByRole('tab', { name: '仅 Standard' }));
    expect(screen.queryByTestId('standings-row-codex-gpt53-high-fast')).not.toBeInTheDocument();
    expect(screen.getByTestId('standings-row-codex-gpt53-high-std')).toBeInTheDocument();

    // Switch to Team Rank (全部配置（队排）) -> all distinct configs ranked independently
    await user.click(screen.getByRole('tab', { name: '全部配置（队排）' }));
    expect(screen.getByTestId('standings-row-codex-gpt53-low-std')).toBeInTheDocument();
  });

  it('reports oversized, malformed and empty imports and recovers on a valid file', async () => {
    const user = userEvent.setup();
    const { official, meta, sampleRaw } = loadFixtures();
    render(<App initialOfficialResults={official} initialDatasetMeta={meta} />);
    await user.click(screen.getByRole('button', { name: /导入自跑 results\.json/ }));
    const input = screen.getByTestId('results-file-input');
    const upload = (data: BlobPart) => user.upload(input, new File([data], 'results.json', { type: 'application/json' }));
    await upload(new Uint8Array(MAX_IMPORT_BYTES + 1));
    expect(await screen.findByRole('alert')).toHaveTextContent('文件超过 16 MB');
    await upload('{');
    expect(await screen.findByRole('alert')).toHaveTextContent('无法解析 JSON');
    await upload(JSON.stringify({ schema_version: 4, results: [] }));
    expect(await screen.findByRole('alert')).toHaveTextContent('results 为空数组');
    expect(screen.queryByTestId('import-audit-report')).toBeNull();
    await upload(sampleRaw);
    expect(await screen.findByTestId('import-audit-report')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('previews v4 environment mismatches without ranking and shows unknown contests as read-only', async () => {
    const user = userEvent.setup();
    const { official, meta, sampleRaw } = loadFixtures();
    const [run, other] = JSON.parse(sampleRaw).results;
    const results = [
      { ...run, environment_fingerprint: makeVmFingerprint(run.protocol_sha256) },
      { ...other, contest_id: 'missing-contest' },
    ];
    render(<App initialOfficialResults={official} initialDatasetMeta={meta} />);
    await user.click(screen.getByRole('button', { name: /评测口径、协议摘要与数据基线/ }));
    expect(screen.getByText('docker / linux-x86_64-oci-legacy / container_1to1')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /导入自跑 results\.json/ }));
    const file = new File([JSON.stringify({ schema_version: 4, results })], 'results.json', { type: 'application/json' });
    await user.upload(screen.getByTestId('results-file-input'), file);
    const report = await screen.findByTestId('import-audit-report');
    expect(report).toHaveTextContent('执行环境指纹不一致');
    await user.click(screen.getByRole('button', { name: '返回榜单查看对比' }));
    expect(screen.getByText(/未知场次 missing-contest/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /切换至 missing-contest/ })).toBeNull();
    const panel = screen.getByTestId('mismatch-isolation-panel');
    expect(panel).toHaveTextContent('执行环境指纹不一致');
    const rowId = 'standings-row-local-codex-tuned';
    expect(screen.queryByTestId(rowId)).toBeNull();
    const preview = within(panel).getByRole('checkbox');
    await user.click(preview);
    const row = screen.getByTestId(rowId);
    expect(within(row).getAllByRole('cell')[0]).toHaveTextContent('—');
    expect(within(row).getByRole('checkbox')).toBeDisabled();
    await user.click(preview);
    expect(screen.queryByTestId(rowId)).toBeNull();
  });

  it('imports local results.json with consistent + mismatched runs, reports duplicate run_id conflicts, and launches Ghost Racing', async () => {
    const user = userEvent.setup();
    const { official, sample, meta } = loadFixtures();

    // Inject a colliding official run_id with modified score into the sample bundle to verify conflict reporting
    const collidingConflict: NormalizedResult = {
      ...official[0]!,
      source: 'imported',
      agent_name: '冲突重号测试 Run',
      score: 10,
    };
    const sampleWithConflict = [...sample, collidingConflict];

    render(
      <App
        initialOfficialResults={official}
        initialDatasetMeta={meta}
        initialSampleResults={sampleWithConflict}
      />,
    );

    await user.click(screen.getByRole('button', { name: /导入自跑 results\.json/ }));
    await user.click(screen.getByRole('button', { name: '加载示例自跑包' }));

    // Duplicate conflict explicitly reported in import dialog
    const conflictBox = screen.getByTestId('import-duplicate-conflicts');
    expect(within(conflictBox).getByText('内容冲突')).toBeInTheDocument();

    // Audit report shows consistent + mismatched runs
    const report = screen.getByTestId('import-audit-report');
    expect(within(report).getByText('我的本机调优 Codex · High')).toBeInTheDocument();
    expect(within(report).getByText('协议与数据版本一致')).toBeInTheDocument();
    expect(within(report).getByText('旧协议自跑 Run (v1)')).toBeInTheDocument();
    expect(within(report).getByText('不一致（已隔离）')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '返回榜单查看对比' }));

    // Consistent self-run highlighted in XCPC board; mismatch isolated
    const selfRow = screen.getByTestId('standings-row-local-codex-tuned');
    expect(selfRow).toHaveAttribute('data-source', 'imported');
    expect(within(selfRow).getByText(/自跑/)).toBeInTheDocument();
    expect(screen.getByTestId('mismatch-isolation-panel')).toBeInTheDocument();
    expect(screen.getByTestId('duplicate-run-conflict-banner')).toBeInTheDocument();

    // Select official top run + consistent self-run for Ghost Racing
    await user.click(screen.getByRole('checkbox', { name: /加入竞速 GPT-5\.3 Codex · High \(Fast\)/ }));
    await user.click(screen.getByRole('checkbox', { name: /加入竞速 我的本机调优 Codex · High/ }));
    await user.click(screen.getByTestId('toggle-ghost-race'));

    expect(screen.getByTestId('ghost-race-view')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-curve-codex-gpt53-high-fast')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-curve-local-codex-tuned')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-standing-local-codex-tuned')).toBeInTheDocument();
  });
});
