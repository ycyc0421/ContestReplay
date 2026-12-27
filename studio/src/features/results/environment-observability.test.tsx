import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { toast } from 'sonner';
import { buildCrashTelemetryProjection, metricOk } from '../../../../runner/executor/telemetry';
import { RunTelemetryPanel } from '../runs/run-telemetry-panel';
import { ResultsPage } from './results-page';

vi.mock('@tanstack/react-router', () => ({ Link: 'a', useSearch: () => ({}), useNavigate: () => vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: standings }) }));

const environment = { backend: 'vexelos-vm', abi_profile: 'vx', topology: 'vm_1to1', kernel_sha: 'kernel-a' };
function group(id: string, fingerprint?: typeof environment & { workspace_exec?: boolean }) {
  return [{
    result: {
      run_id: id, agent_id: id, agent_revision: id, model: { requested: 'fixture' },
      contest_id: 'demo', data_version: 1, protocol_sha256: 'a'.repeat(64), environment_fingerprint: fingerprint,
      score: 1, max_score: 1, total_problems: 1,
    },
    scoring: { mode: 'icpc', solved: 1, secondary: 0 }, finish_ms: 100,
  }];
}
const standings = {
  groups: [group('legacy'), group('baseline', environment), group('same', environment),
    group('exec', { ...environment, workspace_exec: true }), group('kernel', { ...environment, kernel_sha: 'kernel-b' }),
    group('abi', { ...environment, abi_profile: 'other' }), group('shared', { ...environment, topology: 'shared_vm_multi_domain' })],
  omitted_runs: [],
};

test('standings show environment badges and block incompatible race selections', () => {
  render(<ResultsPage />);
  expect(screen.getByText('Docker')).toBeVisible();
  expect(screen.getByText('VexelOS · vm_1to1 · workspace_exec')).toBeVisible();
  expect(screen.getByText('VexelOS · shared_vm_multi_domain')).toBeVisible();
  const select = (id: string) => fireEvent.click(screen.getByRole('checkbox', { name: `加入竞速 ${id}` }));
  select('baseline');
  select('same');
  expect(toast.error).not.toHaveBeenCalled();
  for (const id of ['legacy', 'exec', 'kernel', 'abi', 'shared']) select(id);
  expect(toast.error).toHaveBeenCalledTimes(5);
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
});

test('telemetry distinguishes unavailable samples from zero and displays the typed receipt digest', () => {
  const { rerender } = render(<RunTelemetryPanel />);
  expect(screen.getByText(/暂无执行域遥测/)).toBeVisible();
  const telemetry = buildCrashTelemetryProjection({
    run_id: 'run', backend: 'vexelos-vm', sandbox_instance_id: 'vm', session_id: 'session', domain_id: 'domain',
  });
  rerender(<RunTelemetryPanel telemetry={telemetry} />);
  expect(screen.getByText('vexelos-vm · 无回执')).toBeVisible();
  expect(screen.getByText('domain_run_ns').parentElement).toHaveTextContent('崩溃不可用');
  expect(screen.queryByText(/^0 ms$/)).toBeNull();
  const digest = 'a'.repeat(64);
  rerender(<RunTelemetryPanel telemetry={{
    ...telemetry, cpu: { ...telemetry.cpu, host_user_ms: metricOk(0, 'ms', 'host_measured') },
    receipt: { present: true, receipt_version: metricOk(1, 'version', 'kernel_receipt'),
      receipt_sha256: metricOk(digest, 'sha256', 'kernel_receipt') },
  }} />);
  expect(screen.getByText('vexelos-vm · 有回执')).toBeVisible();
  expect(screen.getByText('0 ms').closest('section')).toHaveTextContent('host_measured');
  expect(screen.getByText(`${digest} sha256`).closest('section')).toHaveTextContent('kernel_receipt');
});
