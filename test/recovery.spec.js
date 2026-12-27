import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { makePlan } from '../runner/plan.js';
import { dispatch, enqueue, getBatch } from '../runner/queue.js';
import { exportRun } from '../runner/results.js';
import { match } from '../runner/match.js';
import { Supervisor, recoverExecution } from '../runner/executor/supervisor.js';
import { SandboxCleanupError, SharedVmBlastRadiusCoordinator } from '../runner/executor/types.js';
import { VexelOsExecutor } from '../runner/executor/vexelos-executor.js';
import {
  projectVexelReceiptSnapshotToTelemetry, RECEIPT_FLAG_OOM_HIT, VXCR_RECEIPT_SNAPSHOT_BYTES,
} from '../runner/executor/vexelos-codec.js';

const runId = '11111111-1111-4111-8111-111111111111';
const digest = 'a'.repeat(64);
const topology = 'shared_vm_multi_domain';
const execution = {
  backend: 'vexelos-vm', topology, socket_path: '/mock/unused.sock',
  kernel_sha: 'sha256:' + digest, rootfs_sha: 'sha256:' + digest,
  backend_version: 'M1', harness_version: '1', bin_path: '/bin/agent',
};
const handle = (run_id, vm, domain) => ({
  backend: execution.backend, topology, run_id, sandbox_instance_id: vm,
  session_domain_id: domain, prepared_at: new Date().toISOString(),
});
let root;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1700000000000 });
  root = await mkdtemp(resolve('.recovery-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

const usage = { input_tokens: 11, output_tokens: 7 };
const turn = [
  { type: 'model_request', turn: 1 },
  { type: 'model_response', turn: 1, usage },
  { type: 'model_usage', turn: 1, usage },
];
async function seedRun(events) {
  const directory = join(root, runId);
  await mkdir(directory);
  await writeFile(join(directory, 'run.json'), JSON.stringify({
    run_id: runId, contest_id: 'demo', data_version: 1, input_sha256: { contest: digest },
    protocol_id: 'mock', protocol_version: 1, protocol_sha256: digest,
    agent_id: 'demo', agent_revision: digest, harness: { kind: 'mock', version: '1' },
    model: { model: 'mock' },
  }));
  const lines = events.map((event, i) => JSON.stringify({ schema_version: 1, seq: i + 1, ...event }));
  await writeFile(join(directory, 'events.jsonl'), lines.join('\n'));
  return directory;
}

async function seedInterruptedBatch() {
  const plan = await makePlan({
    schema_version: 1, execution, agents: ['agent.json'], contests: ['contest.json'],
  }, 'examples/demo', () => assert.fail('unexpected image lookup'));
  const stale = await enqueue(root, plan);
  stale.jobs[0] = { status: 'running', run_id: runId };
  await writeFile(join(root, '.batches', stale.id + '.json'), JSON.stringify(stale));
  return { stale, plan };
}

const received = { type: 'submission_received', submission_id: 's1', problem_id: 'A', elapsed_ms: 10 };
for (const [point, states, events] of [
  ['before allocation', ['preparing'], []],
  ['during upload', ['preparing'], []],
  ['after submission', ['preparing', 'running'], [{ type: 'run_started' }, ...turn, received, { type: 'submission_delivered', submission_id: 's1', remote_submission_id: 42 }]],
  ['before destroy', ['preparing', 'running', 'settling'], [{ type: 'run_started' }, ...turn]],
]) {
  test('restart ' + point, async ({ signal }) => {
    const { stale, plan } = await seedInterruptedBatch();
    const next = await enqueue(root, plan);
    const directory = await seedRun(events);
    const lease = async () => JSON.parse(await readFile(join(directory, 'execution-lease.json')));
    const executor = new VexelOsExecutor(execution);
    const owner = new Supervisor(directory, runId, execution, executor);
    const allocated = handle(runId, '0000000000000001', '9');
    owner.transition('preparing');
    const unknown = point === 'before allocation';
    if (!unknown) {
      for (const state of states) owner.transition(state, allocated);
    }
    const original = await lease();
    assert.equal(original.state, states.at(-1));
    assert.deepEqual(original.handle, unknown ? undefined : allocated);

    let confirmed = false;
    const reconcile = vi.spyOn(executor, 'reconcile').mockImplementation(async request => {
      assert.deepEqual(request.run_ids, [runId]);
      assert.deepEqual(request.handles, [allocated]);
      return { results: [{ run_id: runId, status: confirmed ? 'alive' : 'uncertain', cleaned: confirmed }] };
    });
    const execute = vi.fn(async (_plan, _job, opts) => ({
      runId: opts.runId, directory: join(root, opts.runId), status: 'completed', reason: 'finish',
    }));
    const resume = id => dispatch(root, id, signal, { executor, preflight: async () => {}, execute });
    await assert.rejects(resume(next.id), SandboxCleanupError);
    assert.deepEqual(await lease(), original);
    assert.equal((await getBatch(root, stale.id)).jobs[0].status, 'running');
    assert.equal((await getBatch(root, next.id)).jobs[0].status, 'queued');
    assert.equal(execute.mock.calls.length, 0);
    await assert.rejects(exportRun(root, runId), /did not complete/);
    if (unknown) {
      assert.equal(reconcile.mock.calls.length, 0);
      return;
    }
    confirmed = true;
    const resumed = await resume(next.id);
    assert.equal(resumed.jobs[0].status, 'completed');
    assert.notEqual(resumed.jobs[0].run_id, runId);
    assert.equal((await lease()).state, 'terminal');
    const [job] = (await resume(stale.id)).jobs;
    assert.equal(job.run_id, runId);
    assert.equal(job.status, 'interrupted');
    assert.equal(job.reason, 'executor_lost');
    await recoverExecution(root, runId, execution, signal, executor);
    assert.equal(reconcile.mock.calls.length, 2);
    assert.equal(execute.mock.calls.length, 1);
    assert.equal(execute.mock.calls[0][2].runId, resumed.jobs[0].run_id);
    await assert.rejects(exportRun(root, runId), /did not complete/);
  });
}

test('completed control counts repeated usage once per turn', async () => {
  await seedRun([...turn, ...turn.map(event => ({ ...event, turn: 2 })),
    { type: 'run_ended', status: 'completed', score: 0, max_score: 1 }]);
  const { telemetry } = await exportRun(root, runId);
  assert.equal(telemetry.model_turns, 2);
  assert.equal(telemetry.total_input_tokens, 22);
  assert.equal(telemetry.total_output_tokens, 14);
});

test('disconnect voids only co-residents and retains ownership until teardown', async () => {
  const coordinator = new SharedVmBlastRadiusCoordinator();
  const residents = [handle(runId, 'vm1', '1'), handle('second', 'vm1', '2')];
  const sibling = handle('third', 'vm2', '1');
  const faults = [];
  for (const session of [...residents, sibling]) {
    coordinator.register({ handle: session, onFault: event => faults.push(event) });
  }
  const disconnect = confirmed => coordinator.propagateFatalBackendFault('vm1', 'disconnect', async () => confirmed);
  await assert.rejects(disconnect(false), SandboxCleanupError);
  assert.deepEqual(faults, residents.map(handle => ({
    handle, status: 'void', reason: 'sandbox_exited', backend_fault_reason: 'disconnect',
    telemetry_status: 'unavailable_crash',
  })));
  assert.deepEqual(coordinator.listCoResident('vm1'), residents);
  assert.equal((await disconnect(true)).vm_destroyed, true);
  assert.deepEqual(coordinator.listCoResident('vm1'), []);
  assert.deepEqual(coordinator.listCoResident('vm2'), [sibling]);
  assert.ok(faults.every(event => event.handle !== sibling));
});

for (const [code, scope, denies] of [[1, 'tool_subdomain', 0], [2, 'session', 0], [0, 'none', 3]]) {
  test('receipt ' + (denies ? 'permission denied' : scope), () => {
    // Synthetic v1 wire snapshot: receipt, CPU stats, quota snapshot, clock.
    const snapshot = Buffer.alloc(VXCR_RECEIPT_SNAPSHOT_BYTES);
    snapshot.writeBigUInt64LE(9n, 0);
    snapshot.writeUInt32LE(code ? RECEIPT_FLAG_OOM_HIT : 0, 24);
    snapshot.writeUInt32LE(denies, 56);
    snapshot.writeUInt32LE(1, 72);
    snapshot.writeUInt32LE(1, 128);
    snapshot.writeUInt32LE(code, 132);
    snapshot.writeUInt32LE(1000, 192);
    const result = projectVexelReceiptSnapshotToTelemetry({
      run_id: runId, sandbox_instance_id: 'vm1', topology, snapshot,
    });
    assert.deepEqual(result.identity, {
      run_id: runId, backend: execution.backend, sandbox_instance_id: 'vm1', session_id: '9', domain_id: '9',
    });
    assert.equal(result.receipt.present, true);
    assert.equal(result.resources.oom_killed.value, Boolean(code));
    assert.equal(result.resources.oom_scope.value, scope);
    assert.equal(result.security.security_deny_count.value, denies);
  });
}

test('interruption before Prepare needs no reconciliation', async ({ signal }) => {
  const { stale } = await seedInterruptedBatch();
  const executor = new VexelOsExecutor(execution);
  const reconcile = vi.spyOn(executor, 'reconcile').mockRejectedValue(new Error('unexpected reconciliation'));
  const { jobs } = await dispatch(root, stale.id, signal, {
    executor, preflight: async () => {}, execute: async () => assert.fail('unexpected restart'),
  });
  assert.equal(jobs[0].status, 'interrupted');
  assert.equal(jobs[0].reason, 'executor_lost');
  assert.equal(reconcile.mock.calls.length, 0);
});

test('judge failure after delivery stops settlement without WA or resubmission', async ({ signal }) => {
  vi.useFakeTimers();
  const events = [];
  const submit = vi.fn(async () => 42);
  const session = match({
    contest: {
      rules: { time_limit_ms: 10000, max_submissions: 2 },
      problems: [{ id: 'A', max_points: 1 }],
      judge: { kind: 'codeforces', languages: { cpp: 1 } },
    },
    judge: { problems: [] },
  }, event => events.push(event), {
    submit, verdicts: async () => new Map([[42, 'CRASHED']]),
  }, Date.now, 10);
  try {
    const row = session.submit({ problem_id: 'A', language: 'cpp', source: 'fixture' });
    assert.equal(row.verdict, 'pending');
    const settling = assert.rejects(session.settle(signal), /Judge did not settle/);
    await vi.advanceTimersByTimeAsync(50);
    await settling;
    assert.equal(session.failed(), true);
    assert.equal(session.status(row.submission_id).verdict, 'judge_error');
    assert.equal(submit.mock.calls.length, 1);
    assert.deepEqual(events.map(event => event.type), ['submission_received', 'submission_delivered', 'judge_error']);
  } finally {
    await session.dispose();
  }
});
