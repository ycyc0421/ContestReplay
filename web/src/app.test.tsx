import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { datasetMetaSchema, parseResultsBundleText } from './lib/results-schema';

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

describe('Public Static Leaderboard App', () => {
  it('renders official fixture in Policy C grouped mode, expands variants inline, and switches to Policy A and Standard track', async () => {
    const user = userEvent.setup();
    const { official, sample, meta } = loadFixtures();

    render(<App initialOfficialResults={official} initialDatasetMeta={meta} initialSampleResults={sample} />);

    // Default ICPC contest grouped view shows 4 model families
    expect(screen.getByText('公开算法竞赛评测榜单')).toBeInTheDocument();
    expect(screen.getByTestId('standings-row-codex-gpt53-high-fast')).toBeInTheDocument();

    // Expand gpt-5.3-codex variants inline
    const expandBtn = screen.getByTestId('expand-variants-gpt-5.3-codex');
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(expandBtn);
    expect(expandBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('variant-row-codex-gpt53-high-std')).toBeInTheDocument();
    expect(screen.getByTestId('variant-row-codex-gpt53-med-ultrafast')).toBeInTheDocument();

    // Switch to 仅 Standard track -> fast/ultrafast variants disappear and high-std becomes representative
    await user.click(screen.getByRole('tab', { name: '仅 Standard' }));
    expect(screen.queryByTestId('standings-row-codex-gpt53-high-fast')).not.toBeInTheDocument();
    expect(screen.getByTestId('standings-row-codex-gpt53-high-std')).toBeInTheDocument();

    // Switch to 全部配置 (Policy A flat factual view)
    await user.click(screen.getByRole('tab', { name: '全部配置' }));
    expect(screen.getByText(/全部配置事实层/)).toBeInTheDocument();
    expect(screen.getByTestId('standings-row-codex-gpt53-low-std')).toBeInTheDocument();
  });

  it('imports local results.json with consistent + mismatched runs, isolates mismatch, and launches Ghost Racing', async () => {
    const user = userEvent.setup();
    const { official, sample, meta } = loadFixtures();

    render(<App initialOfficialResults={official} initialDatasetMeta={meta} initialSampleResults={sample} />);

    // Open import dialog and load sample self-run bundle (1 consistent + 1 mismatched)
    await user.click(screen.getByRole('button', { name: /导入自跑 results\.json/ }));
    await user.click(screen.getByRole('button', { name: '加载示例自跑包' }));

    const report = screen.getByTestId('import-audit-report');
    expect(within(report).getByText('我的本机调优 Codex · High')).toBeInTheDocument();
    expect(within(report).getByText('协议与数据版本一致')).toBeInTheDocument();
    expect(within(report).getByText('旧协议自跑 Run (v1)')).toBeInTheDocument();
    expect(within(report).getByText('不一致（已隔离）')).toBeInTheDocument();

    // Close dialog -> verify consistent run in standings & mismatched run isolated
    await user.click(screen.getByRole('button', { name: '返回榜单查看对比' }));

    const selfRow = screen.getByTestId('standings-row-local-codex-tuned');
    expect(selfRow).toHaveAttribute('data-source', 'imported');
    expect(within(selfRow).getByText('自跑导入')).toBeInTheDocument();

    const mismatchPanel = screen.getByTestId('mismatch-isolation-panel');
    expect(within(mismatchPanel).getByText('旧协议自跑 Run (v1)')).toBeInTheDocument();
    expect(within(mismatchPanel).getByText('评测协议摘要不一致')).toBeInTheDocument();
    expect(within(mismatchPanel).getByText('场次数据版本不一致')).toBeInTheDocument();

    // Select official top run + consistent self-run for Ghost Racing
    await user.click(screen.getByRole('checkbox', { name: /加入竞速 GPT-5\.3 Codex · High \(Fast\)/ }));
    await user.click(screen.getByRole('checkbox', { name: /加入竞速 我的本机调优 Codex · High/ }));
    await user.click(screen.getByRole('button', { name: /进入赛时竞速对比/ }));

    expect(screen.getByTestId('ghost-race-view')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-curve-codex-gpt53-high-fast')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-curve-local-codex-tuned')).toBeInTheDocument();
    expect(screen.getByTestId('ghost-standing-local-codex-tuned')).toBeInTheDocument();
  });
});
