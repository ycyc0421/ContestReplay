import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import type { BatchesResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import {
  getBatchesPollInterval,
  IDLE_POLL_INTERVAL_MS,
  LIVE_POLL_INTERVAL_MS,
  LiveRunCapsule,
  summarizeLiveRuns,
} from './live-run-capsule';

const digest = 'a'.repeat(64);
const batchA = '8bd084e4-96b2-4b4b-8d8d-985c17b84c46';
const runActive1 = '11111111-1111-4111-8111-111111111111';
const runActive2 = '22222222-2222-4222-8222-222222222222';
const runDone = '33333333-3333-4333-8333-333333333333';
const fixedNow = Date.parse('2026-06-01T10:30:00.000Z');

const runningPayload: BatchesResponse = {
  busy: true,
  error: null,
  batches: [
    {
      id: batchA,
      created_at: '2026-06-01T10:12:00.000Z',
      concurrency: 2,
      jobs: [
        {
          status: 'running',
          run_id: runActive1,
          agent_id: 'gpt-5-3-codex',
          agent_name: 'GPT-5.3',
          agent_revision: digest,
          contest_id: 'icpc-spring',
          contest_title: '2026 春季模拟赛',
          data_version: 1,
          harness: 'codex',
          live_summary: {
            solved_count: 2,
            problem_count: 3,
            score: 400,
            max_score: 600,
            remaining_ms: 1_305_000,
            last_submission: { problem_id: 'B', verdict: 'AC', elapsed_ms: 495_000 },
            active: true,
          },
        },
        {
          status: 'running',
          run_id: runActive2,
          agent_id: 'claude-sonnet',
          agent_name: 'Claude Sonnet',
          agent_revision: digest,
          contest_id: 'icpc-spring',
          contest_title: '2026 春季模拟赛',
          data_version: 1,
          harness: 'builtin-responses',
          live_summary: {
            solved_count: 1,
            problem_count: 3,
            score: 200,
            max_score: 600,
            remaining_ms: 1_500_000,
            active: true,
          },
        },
        {
          status: 'completed',
          run_id: runDone,
          agent_id: 'gemini-pro',
          agent_name: 'Gemini Pro',
          agent_revision: digest,
          contest_id: 'icpc-spring',
          contest_title: '2026 春季模拟赛',
          data_version: 1,
          harness: 'builtin-responses',
          final_summary: {
            solved_count: 3,
            total_problems: 3,
            raw_score: 600,
            raw_max_score: 600,
            scoring_mode: 'icpc',
            mode_primary: 3,
            elapsed_ms: 960_000,
            duration_ms: 960_000,
          },
        },
      ],
    },
  ],
};

function renderCapsule(now?: number) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRootRoute();
  const indexRoute = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => <LiveRunCapsule {...(now !== undefined ? { now } : {})} />,
  });
  const runRoute = createRoute({
    getParentRoute: () => root,
    path: '/runs/$runId',
    component: () => <div>Run Detail Page</div>,
  });
  const resultsRoute = createRoute({
    getParentRoute: () => root,
    path: '/results',
    component: () => <div>Results Page</div>,
  });
  const router = createRouter({
    routeTree: root.addChildren([indexRoute, runRoute, resultsRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('LiveRunCapsule helpers', () => {
  it('computes smart polling intervals (5s active vs 30s idle and 30s error backoff)', () => {
    expect(getBatchesPollInterval(undefined)).toBe(IDLE_POLL_INTERVAL_MS);
    expect(getBatchesPollInterval({ busy: false, error: null, batches: [] })).toBe(IDLE_POLL_INTERVAL_MS);
    expect(getBatchesPollInterval(runningPayload)).toBe(LIVE_POLL_INTERVAL_MS);
    expect(getBatchesPollInterval(runningPayload, 'success')).toBe(LIVE_POLL_INTERVAL_MS);
    // Error-state backoff overrides stale busy: true / running jobs
    expect(getBatchesPollInterval(runningPayload, 'error')).toBe(IDLE_POLL_INTERVAL_MS);
  });

  it('prefers real job.finished_at over batch.created_at + duration estimate', () => {
    // Batch created 3 hours ago, short 5m run, but real finished_at was 8 minutes ago -> recent!
    const delayedBatchPayload: BatchesResponse = {
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(fixedNow - 180 * 60_000).toISOString(),
        jobs: [{
          ...runningPayload.batches[0]!.jobs[2]!,
          finished_at: new Date(fixedNow - 8 * 60_000).toISOString(),
          final_summary: {
            ...runningPayload.batches[0]!.jobs[2]!.final_summary!,
            elapsed_ms: 5 * 60_000,
            duration_ms: 5 * 60_000,
          },
        }],
      }],
    };
    const recent = summarizeLiveRuns(delayedBatchPayload, fixedNow);
    expect(recent.mode).toBe('recent_completed');
    expect(recent.recentCompleted).toHaveLength(1);
    expect(recent.recentCompleted[0]!.finishedAtMs).toBe(fixedNow - 8 * 60_000);

    // Conversely, if real finished_at is 31 minutes ago, it must be expired even if batch.created_at + avgWall looks newer
    const expiredRealPayload: BatchesResponse = {
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(fixedNow - 40 * 60_000).toISOString(),
        jobs: [{
          ...runningPayload.batches[0]!.jobs[2]!,
          finished_at: new Date(fixedNow - 31 * 60_000).toISOString(),
          final_summary: {
            ...runningPayload.batches[0]!.jobs[2]!.final_summary!,
            elapsed_ms: 25 * 60_000,
            duration_ms: 25 * 60_000,
          },
        }],
      }],
    };
    expect(summarizeLiveRuns(expiredRealPayload, fixedNow).mode).toBe('idle');
  });

  it('prioritizes running jobs with latest submission and detects 30-min recent completions', () => {
    const running = summarizeLiveRuns(runningPayload, fixedNow);
    expect(running.mode).toBe('running');
    expect(running.activeRuns).toHaveLength(2);
    expect(running.recentCompleted).toHaveLength(1);
    expect(running.primaryCue).toBe('GPT-5.3 · 2/3 AC · B AC 08:15');

    // A 25-minute run started 40 minutes ago finished 15 minutes ago -> still within 30-min recent window!
    const recentPayload: BatchesResponse = {
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(fixedNow - 40 * 60_000).toISOString(),
        jobs: [{
          status: 'completed',
          run_id: runDone,
          agent_id: 'gemini-pro',
          agent_name: 'Gemini Pro',
          agent_revision: digest,
          contest_id: 'icpc-spring',
          contest_title: '2026 春季模拟赛',
          data_version: 1,
          harness: 'builtin-responses',
          final_summary: {
            solved_count: 3,
            total_problems: 3,
            raw_score: 600,
            raw_max_score: 600,
            scoring_mode: 'icpc',
            mode_primary: 3,
            elapsed_ms: 25 * 60_000,
            duration_ms: 25 * 60_000,
          },
        }],
      }],
    };
    const recent = summarizeLiveRuns(recentPayload, fixedNow);
    expect(recent.mode).toBe('recent_completed');
    expect(recent.primaryCue).toBe('3/3 AC · Gemini Pro');

    // A run finished 45 minutes ago is outside the 30-minute window -> whisper-quiet idle
    const stalePayload: BatchesResponse = {
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(fixedNow - 60 * 60_000).toISOString(),
        jobs: [{
          ...recentPayload.batches[0]!.jobs[0]!,
          final_summary: {
            ...recentPayload.batches[0]!.jobs[0]!.final_summary!,
            elapsed_ms: 10 * 60_000,
            duration_ms: 10 * 60_000,
          },
        }],
      }],
    };
    expect(summarizeLiveRuns(stalePayload, fixedNow).mode).toBe('idle');
  });
});

describe('LiveRunCapsule component', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stays whisper-quiet when empty or idle', async () => {
    vi.spyOn(studioApi, 'batches').mockResolvedValue({ busy: false, error: null, batches: [] });
    renderCapsule(fixedNow);
    expect(await screen.findByTestId('live-run-capsule-idle')).toHaveTextContent('队列空闲');
    expect(screen.queryByTestId('live-run-capsule-trigger')).not.toBeInTheDocument();
  });

  it('shows active runs capsule, opens popover with 1-click run links, and closes on Escape', async () => {
    vi.spyOn(studioApi, 'batches').mockResolvedValue(runningPayload);
    const user = userEvent.setup();
    renderCapsule(fixedNow);

    const trigger = await screen.findByTestId('live-run-capsule-trigger');
    expect(trigger).toHaveAttribute('data-capsule-mode', 'running');
    expect(trigger).toHaveTextContent('2 场运行中');
    expect(trigger).toHaveTextContent('GPT-5.3 · 2/3 AC · B AC 08:15');

    await user.click(trigger);
    expect(await screen.findByText('实时评测动态')).toBeInTheDocument();
    const activeLink = screen.getByRole('link', { name: /GPT-5\.3/ });
    expect(activeLink).toHaveAttribute('href', `/runs/${runActive1}`);
    expect(screen.getByRole('link', { name: /Gemini Pro/ })).toHaveAttribute('href', `/runs/${runDone}`);

    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByText('实时评测动态')).not.toBeInTheDocument();
    });
  });

  it('shows recently completed pill and popover with direct links to run and results', async () => {
    vi.spyOn(studioApi, 'batches').mockResolvedValue({
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(fixedNow - 10 * 60_000).toISOString(),
        jobs: [runningPayload.batches[0]!.jobs[2]!],
      }],
    });
    const user = userEvent.setup();
    renderCapsule(fixedNow);

    const trigger = await screen.findByTestId('live-run-capsule-trigger');
    expect(trigger).toHaveAttribute('data-capsule-mode', 'recent_completed');
    expect(trigger).toHaveTextContent('刚完赛');
    expect(trigger).toHaveTextContent('3/3 AC · Gemini Pro');

    await user.click(trigger);
    expect(await screen.findByText('近期完赛动态')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Gemini Pro/ })).toHaveAttribute('href', `/runs/${runDone}`);
    expect(screen.getByRole('link', { name: /查看结果分析/ })).toHaveAttribute('href', '/results');
  });

  it('automatically expires the 30-min recent completion capsule via wall-clock tick even when query JSON is unchanged', async () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-06-01T10:30:00.000Z');
    vi.setSystemTime(startMs);
    const identicalPayload: BatchesResponse = {
      busy: false,
      error: null,
      batches: [{
        id: batchA,
        created_at: new Date(startMs - 35 * 60_000).toISOString(),
        jobs: [{
          ...runningPayload.batches[0]!.jobs[2]!,
          finished_at: new Date(startMs - 29 * 60_000).toISOString(),
        }],
      }],
    };
    vi.spyOn(studioApi, 'batches').mockImplementation(async () => JSON.parse(JSON.stringify(identicalPayload)));

    renderCapsule();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId('live-run-capsule-trigger')).toHaveAttribute('data-capsule-mode', 'recent_completed');

    // Advance wall clock past 30 minutes (2 minutes later -> 31 minutes since finished_at)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
    });
    expect(screen.getByTestId('live-run-capsule-idle')).toHaveTextContent('队列空闲');
    expect(screen.queryByTestId('live-run-capsule-trigger')).not.toBeInTheDocument();
  });

  it('shows a low-ink degraded state with 1-click retry and backs off to 30s polling on error', async () => {
    const batchesSpy = vi.spyOn(studioApi, 'batches')
      .mockRejectedValueOnce(new Error('Studio backend offline'))
      .mockResolvedValueOnce({ busy: false, error: null, batches: [] });
    const user = userEvent.setup();
    renderCapsule(fixedNow);

    const trigger = await screen.findByTestId('live-run-capsule-trigger');
    expect(trigger).toHaveAttribute('data-capsule-mode', 'degraded');
    expect(trigger).toHaveAttribute('data-degraded', 'true');
    expect(trigger).toHaveTextContent('状态同步中断');

    await user.click(trigger);
    const degradedBanner = await screen.findByTestId('live-run-capsule-degraded');
    expect(degradedBanner).toHaveTextContent('Studio backend offline');

    await user.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.getByTestId('live-run-capsule-idle')).toHaveTextContent('队列空闲');
    });
    expect(batchesSpy).toHaveBeenCalledTimes(2);
  });

  it('backs off polling to 30s on error even when stale cached data still has busy: true', async () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-06-01T10:30:00.000Z');
    vi.setSystemTime(startMs);
    let callCount = 0;
    vi.spyOn(studioApi, 'batches').mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) return runningPayload;
      throw new Error('temporary network drop');
    });

    renderCapsule();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(callCount).toBe(1);
    expect(screen.getByTestId('live-run-capsule-trigger')).toHaveAttribute('data-capsule-mode', 'running');

    // First active poll fires at 5s and fails -> switches to degraded & 30s backoff
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_POLL_INTERVAL_MS);
    });
    expect(callCount).toBe(2);
    expect(screen.getByTestId('live-run-capsule-trigger')).toHaveAttribute('data-degraded', 'true');

    // Over the next 20s (4x the old 5s interval), NO retry should fire because backoff is 30s!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(callCount).toBe(2);

    // At 30s total since the failure, backoff poll fires once
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(callCount).toBe(3);

    // Open popover while degraded with stale active data to verify degraded banner + retry button
    fireEvent.click(screen.getByTestId('live-run-capsule-trigger'));
    expect(screen.getByTestId('live-run-capsule-degraded')).toHaveTextContent('已降频至 30s');
  });
});
