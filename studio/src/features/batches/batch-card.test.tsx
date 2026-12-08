import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { BatchSummary } from '@studio-api';
import { BatchCard, computeBatchOverallStatus } from './batch-card';
import { TooltipProvider } from '@/components/ui/tooltip';

const baseBatch: BatchSummary = {
  id: '8bd084e4-96b2-4b4b-8d8d-985c17b84c46',
  created_at: '2025-01-01T08:00:00.000Z',
  jobs: [{
    status: 'completed',
    run_id: 'f2cb5714-c0f1-4bfa-8be3-7c4825750985',
    agent_id: 'codex-high',
    agent_name: 'Codex High',
    agent_revision: 'a'.repeat(64),
    contest_id: 'demo-final',
    contest_title: '2026 春季模拟赛',
    data_version: 1,
    harness: 'codex',
    final_summary: {
      solved_count: 2,
      total_problems: 3,
      raw_score: 400,
      raw_max_score: 600,
      scoring_mode: 'icpc',
      mode_primary: 2,
      elapsed_ms: 420_000,
      duration_ms: 420_000,
    },
  }],
};

function renderCard(batch: BatchSummary = baseBatch, defaultOpen = false) {
  const client = new QueryClient();
  const root = createRootRoute();
  const route = createRoute({ getParentRoute: () => root, path: '/', component: () => <BatchCard batch={batch} busy={false} defaultOpen={defaultOpen} /> });
  const router = createRouter({ routeTree: root.addChildren([route]), history: createMemoryHistory({ initialEntries: ['/'] }) });
  return render(<QueryClientProvider client={client}><TooltipProvider><RouterProvider router={router} /></TooltipProvider></QueryClientProvider>);
}

describe('BatchCard', () => {
  it('shows a concise batch summary', async () => {
    renderCard();
    expect(await screen.findByText('8bd084e4')).toBeInTheDocument();
    expect(screen.getByText((_, el) => el?.textContent === '1 / 1')).toBeInTheDocument();
    expect(screen.queryByText('Codex High')).not.toBeInTheDocument();
  });

  it('expands job details showing contest_title and final_summary instead of —', async () => {
    renderCard();
    await userEvent.click(await screen.findByRole('button', { expanded: false }));
    expect(screen.getByText('Codex High')).toBeInTheDocument();
    expect(screen.getByText('2026 春季模拟赛')).toBeInTheDocument();
    expect(screen.getByText(/2\/3 题通过 · 400\/600 分/)).toBeInTheDocument();
    expect(screen.getByText(/用时 07:00 · ICPC/)).toBeInTheDocument();
    expect(screen.getByLabelText('导出已完赛结果')).toHaveAttribute('href', `/api/batches/${baseBatch.id}/results`);
  });

  it('distinguishes partial_void from all-void batches', async () => {
    const partialBatch: BatchSummary = {
      ...baseBatch,
      jobs: [
        baseBatch.jobs[0]!,
        { ...baseBatch.jobs[0]!, run_id: '11111111-1111-4111-8111-111111111111', agent_id: 'codex-2' },
        { ...baseBatch.jobs[0]!, run_id: '22222222-2222-4222-8222-222222222222', agent_id: 'codex-3', status: 'void', final_summary: undefined, reason: 'runner_error' },
      ],
    };
    expect(computeBatchOverallStatus(partialBatch.jobs)).toBe('partial_void');
    expect(computeBatchOverallStatus([partialBatch.jobs[2]!])).toBe('void');
    expect(computeBatchOverallStatus([baseBatch.jobs[0]!])).toBe('completed');

    renderCard(partialBatch);
    expect(await screen.findByText('部分完赛（含作废）')).toBeInTheDocument();
    expect(screen.queryByText('已作废')).not.toBeInTheDocument();
  });
});
