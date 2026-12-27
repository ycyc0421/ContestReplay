import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Guest, helloAck, hex } from '../../test/vxcr-guest.js';
import { VxCrTransport } from '../../dist/executor/vexelos-transport.js';
import { VexelOsExecutor } from '../../dist/executor/vexelos-executor.js';
import { DockerExecutor } from '../../dist/executor/docker-executor.js';
import { exportBatch, exportRun } from '../../dist/results.js';
import { match } from '../../dist/match.js';
import { createContest } from '../../dist/contest.js';
import { readWorkspaceFileNoFollow } from '../../dist/contest-author.js';
import { FieldError } from '../../dist/agent-manifest.js';
import { resources } from '../../dist/docker.js';
import { makePlan } from '../../dist/plan.js';
import { dispatch, enqueue, getBatch } from '../../dist/queue.js';
import { Supervisor, recoverExecution } from '../../dist/executor/supervisor.js';
import { BrokerFrameDecoder, BrokerProtocolError } from '../../dist/executor/broker-fd.js';
import { resourceLimitsV1Schema, SandboxCleanupError, SharedVmBlastRadiusCoordinator } from '../../dist/executor/types.js';
import {
  decodeVxCrFrame, encodeVxCrFrameAckFrame, VxCrProtocolError, validateInputPath,
  VXCR_MSG_TYPE as M, VXCR_RECEIPT_SNAPSHOT_BYTES, RECEIPT_FLAG_ABORTED, RECEIPT_FLAG_OOM_HIT,
  projectVexelReceiptSnapshotToTelemetry,
} from '../../dist/executor/vexelos-codec.js';

class EnvironmentFailure extends Error {}

async function environment(prepare) {
  try {
    return await prepare();
  } catch (cause) {
    throw new EnvironmentFailure('Gate environment unavailable', { cause });
  }
}

async function isolated(check) {
  const root = await environment(async () => mkdtemp(join(await realpath(tmpdir()), 'cr-gate-')));
  try {
    await check(root);
  } finally {
    await environment(() => rm(root, { recursive: true, force: true }));
  }
}

async function queuePlan(vm) {
  await environment(async () => {
    const lock = spawnSync('flock', ['--version'], { stdio: 'ignore' });
    if (lock.error || lock.status !== 0) throw new Error('flock unavailable');
    for (const name of ['agent.json', 'contest.json', 'judge.json', 'problems.pdf', 'responses.toml']) {
      await access(join(demo, name));
    }
  });
  return makePlan({
    schema_version: 1, ...(vm ? { execution } : {}), agents: ['agent.json'], contests: ['contest.json'],
  }, demo, async () => 'sha256:' + digest);
}

function frames() {
  const frame = encodeVxCrFrameAckFrame({ boot_id: 1n, seq: 2n, ack_seq: 1n });
  assert.equal(decodeVxCrFrame(frame).frameLength, frame.length);
  assert.throws(() => decodeVxCrFrame(frame.subarray(0, -1)), VxCrProtocolError);
  frame[frame.length - 1] ^= 1;
  assert.throws(() => decodeVxCrFrame(frame), VxCrProtocolError);
  const decoder = new BrokerFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.alloc(2)), []);
  assert.throws(() => decoder.push(Buffer.alloc(2)), BrokerProtocolError);
  assert.throws(() => decoder.push(Buffer.alloc(0)), /fail-closed/);
}

async function paths(root) {
  validateInputPath('input/sample');
  for (const path of ['../sample', '/sample', 'input/../sample', 'input\0sample']) {
    assert.throws(() => validateInputPath(path), VxCrProtocolError);
  }
  const sample = join(root, 'sample');
  await environment(async () => {
    await access('/proc/self/fd');
    await writeFile(sample, 'fixture');
  });
  assert.equal((await readWorkspaceFileNoFollow(sample)).toString(), 'fixture');
  await assert.rejects(readWorkspaceFileNoFollow(sample, 1), FieldError);
  await assert.rejects(readWorkspaceFileNoFollow(join(sample, 'nested')), FieldError);
}

async function quota() {
  assert.equal(resourceLimitsV1Schema.parse(resources).pids, 64);
  assert.equal(resourceLimitsV1Schema.safeParse({ ...resources, pids: 0 }).success, false);
  const executor = new VexelOsExecutor(execution);
  executor.connect = async () => assert.fail('unexpected connection during quota validation');
  for (const limits of [
    { session_memory: '256m' },
    { session_memory: '64m', tool_subdomain_memory: '128m' },
  ]) {
    await assert.rejects(executor.prepare({
      run_id: runId, harness: 'broker-fd', harness_version: execution.harness_version,
      image_or_rootfs: execution.rootfs_sha, pdf_path: join(demo, 'problems.pdf'),
      resource_limits: { ...resources, ...limits },
    }, new AbortController().signal), /VexelOS quota exceeds parent/);
  }
  await receipt(99, 'unknown', 0);
}

function contestLimits() {
  let now = 0;
  const events = [];
  const contest = createContest({ problems: [{ id: 'one', accepted_answers: ['1'], max_points: 1 }] },
    event => events.push(event), { timeLimitMs: 10, maxSubmissions: 1 }, () => now);
  now = 9;
  const accepted = contest.submit('one', '1');
  assert.deepEqual(accepted, { submission_id: 's1', verdict: 'accepted' });
  assert.deepEqual(contest.status('s1'), accepted);
  assert.equal(contest.submit('one', '2').verdict, 'submission_limit');
  now = 10;
  assert.equal(contest.submit('one', '2').verdict, 'contest_closed');
  assert.deepEqual(events, [
    { type: 'submission_received', elapsed_ms: 9, submission_id: 's1', problem_id: 'one', answer: '1' },
    { type: 'submission_judged', submission_id: 's1', verdict: 'accepted', points_awarded: 1 },
  ]);
  assert.deepEqual(contest.status(), { remaining_ms: 0, accepted: ['one'], pending: [] });
  assert.equal(contest.score(), 1);
}

const timestamp = '2026-01-01T00:00:00.000Z';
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
  session_domain_id: domain, prepared_at: timestamp,
});
const usage = { input_tokens: 11, output_tokens: 7 };
const turn = [
  { type: 'model_request', turn: 1 },
  { type: 'model_response', turn: 1, usage },
  { type: 'model_usage', turn: 1, usage },
];
async function seedRun(root, runId, events) {
  const directory = join(root, runId);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'run.json'), JSON.stringify({
    run_id: runId, contest_id: 'demo', data_version: 1, input_sha256: { contest: digest },
    protocol_id: 'mock', protocol_version: 1, protocol_sha256: digest,
    agent_id: 'demo', agent_revision: digest, harness: { kind: 'mock', version: '1' },
    model: { model: 'mock' },
  }));
  const lines = events.map((event, i) => JSON.stringify({ schema_version: 1, seq: i + 1, ...event }));
  await writeFile(join(directory, 'events.jsonl'), lines.join('\n'));
}

const demo = fileURLToPath(new URL('../../examples/demo/', import.meta.url));
const loadLease = async directory => JSON.parse(await readFile(join(directory, 'execution-lease.json'), 'utf8'));

async function checkpointLease(owner, id, checkpoint, events) {
  if (checkpoint === 'before_prepare') return;
  owner.transition('preparing');
  if (checkpoint === 'before_allocation' || checkpoint === 'unknown_allocation') return;

  const allocated = handle(id, hex, '9');
  owner.transition('preparing', allocated);
  assert.throws(() => owner.cancel({ ...allocated, session_domain_id: '10' }, 'stop'), /identity mismatch/);
  if (checkpoint === 'upload') return allocated;

  owner.transition('running');
  events.push({ type: 'run_started' }, ...turn);
  if (checkpoint === 'after_submission') {
    await submittedMatch(events, false);
    return allocated;
  }

  const contest = createContest({ problems: [{ id: 'one', accepted_answers: ['1'], max_points: 1 }] },
    event => events.push(event), { timeLimitMs: 10, maxSubmissions: 1 }, () => 0);
  contest.submit('one', '1');
  owner.transition('settling');
  if (checkpoint === 'cleanup_pending') {
    await Promise.all([owner.cancel(allocated, 'stop'), owner.cancel(allocated, 'stop')]);
    owner.transition('cleanup_pending');
  }
  return allocated;
}

// Keep VexelOsExecutor.reconcile and its domain cleanup checks in the path.
function recoveryVm(confirmed) {
  const executor = new VexelOsExecutor(execution);
  const domains = [];
  executor.connect = async () => ({
    hello: { boot_id: hex },
    transport: {
      usable: true,
      setReferenced() {},
      async querySession(id) {
        domains.push(['query', id]);
        return { state: 'alive', session_domain_id: Number(id), boot_id: hex };
      },
      async destroySession(id) {
        domains.push(['destroy', id]);
        return { confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: confirmed() ? 0 : 1 };
      },
    },
  });
  return { executor, domains };
}

async function assertUnpublished(root, batch, id) {
  await assert.rejects(exportRun(root, id), /did not complete/);
  assert.deepEqual((await exportBatch(root, batch.id)).results, []);
}

async function restart(root, checkpoint) {
  const vm = checkpoint !== 'before_allocation';
  const plan = await queuePlan(vm);
  const stale = await enqueue(root, plan);
  const next = await enqueue(root, plan);
  const signal = new AbortController().signal;
  const attempts = [];
  const requests = [];
  const cancellations = [];
  const removed = [];
  const events = [];
  let confirmed = false;
  let allocated;
  const recovery = vm ? recoveryVm(() => confirmed) : undefined;
  const executor = recovery?.executor ?? new DockerExecutor({
    removeContainer: async name => {
      removed.push(name);
      if (!confirmed) throw new Error('cleanup unconfirmed');
    },
  });
  const sweep = executor.reconcile.bind(executor);
  const replies = [];
  executor.reconcile = async (spec, signal) => {
    requests.push(spec);
    const reply = await sweep(spec, signal);
    replies.push(reply.results);
    return reply;
  };
  executor.cancel = async (...args) => { cancellations.push(args); };

  const resume = batch => dispatch(root, batch.id, signal, {
    executor, preflight: async () => {},
    execute: async (_plan, job, { runId }) => {
      attempts.push(runId);
      const directory = join(root, runId);
      if (confirmed) return { runId, directory, status: 'completed', reason: 'finish' };
      await mkdir(directory, { recursive: true });
      const owner = new Supervisor(directory, runId, job.execution, executor);
      allocated = await checkpointLease(owner, runId, checkpoint, events);
      await seedRun(root, runId, events);
      return { runId, directory, status: 'void', reason: 'sandbox_cleanup_failed' };
    },
  });
  await assert.rejects(resume(stale), /Could not confirm cleanup/);
  const [old] = (await getBatch(root, stale.id)).jobs;
  assert.equal(old.status, 'running');
  assert.equal(old.reason, 'sandbox_cleanup_failed');
  assert.deepEqual(attempts, [old.run_id]);
  const directory = join(root, old.run_id);
  const log = join(directory, 'events.jsonl');
  const originalLog = await readFile(log, 'utf8');
  const expectedPhase = {
    before_allocation: 'preparing', unknown_allocation: 'preparing', upload: 'preparing',
    after_submission: 'running', before_destroy: 'settling', cleanup_pending: 'cleanup_pending',
  }[checkpoint];
  if (checkpoint === 'after_submission') {
    assert.deepEqual(events.slice(-2).map(event => event.type), ['submission_received', 'submission_delivered']);
  }
  const judged = ['settling', 'cleanup_pending'].includes(expectedPhase);
  assert.deepEqual(events.filter(e => e.type === 'submission_judged').map(e => e.verdict), judged ? ['accepted'] : []);
  assert.deepEqual(cancellations, checkpoint === 'cleanup_pending' ? [[allocated, 'stop', 2000]] : []);
  await assertUnpublished(root, stale, old.run_id);
  if (checkpoint === 'before_prepare') {
    await assert.rejects(loadLease(directory), { code: 'ENOENT' });
  } else {
    const original = await loadLease(directory);
    assert.equal(original.run_id, old.run_id);
    assert.equal(original.state, expectedPhase);
    assert.deepEqual(original.handle, allocated);
    assert.equal(Boolean(allocated), ['upload', 'after_submission', 'before_destroy', 'cleanup_pending'].includes(checkpoint));
    await assert.rejects(resume(next), error => {
      assert.ok(error instanceof SandboxCleanupError);
      if (checkpoint === 'unknown_allocation') {
        assert.equal(error.cause?.message, 'Unknown VexelOS allocation');
      } else if (vm) {
        assert.equal(error.cause?.message, 'Unconfirmed cleanup for ' + old.run_id);
      }
      return true;
    });
    await assertUnpublished(root, stale, old.run_id);
    assert.deepEqual(await loadLease(directory), original);
    assert.equal((await getBatch(root, stale.id)).jobs[0].status, 'running');
    assert.equal((await getBatch(root, next.id)).jobs[0].status, 'queued');
    assert.deepEqual(attempts, [old.run_id]);
    if (checkpoint === 'unknown_allocation') {
      assert.deepEqual(requests, []);
      assert.deepEqual(recovery.domains, []);
      return;
    }
  }

  confirmed = true;
  const [fresh] = (await resume(next)).jobs;
  assert.equal(fresh.status, 'completed');
  assert.notEqual(fresh.run_id, old.run_id);
  const [job] = (await resume(stale)).jobs;
  assert.equal(job.run_id, old.run_id);
  assert.equal(job.status, 'interrupted');
  assert.equal(job.reason, 'executor_lost');
  assert.deepEqual(attempts, [old.run_id, fresh.run_id]);
  assert.equal(await readFile(log, 'utf8'), originalLog);
  await assertUnpublished(root, stale, old.run_id);
  if (expectedPhase) assert.equal((await loadLease(directory)).state, 'terminal');
  await recoverExecution(root, old.run_id, plan.jobs[0].execution, signal, executor);
  const request = {
    mode: 'workspace', workspace_root: root, run_ids: [old.run_id],
    ...(allocated ? { handles: [allocated] } : {}),
  };
  assert.deepEqual(requests, expectedPhase ? [request, request] : []);
  if (vm) {
    const cleanup = [['query', 9n], ['destroy', 9n]];
    assert.deepEqual(recovery.domains, allocated ? [...cleanup, ...cleanup] : []);
    assert.deepEqual(replies, allocated ? [
      [{ run_id: old.run_id, handle: allocated, status: 'uncertain' }],
      [{ run_id: old.run_id, handle: allocated, status: 'stopped', cleaned: true }],
    ] : []);
  } else {
    assert.deepEqual(removed, ['render-' + old.run_id, 'render-' + old.run_id, old.run_id]);
    assert.deepEqual(replies, [[{ run_id: old.run_id, status: 'stopped', cleaned: true }]]);
  }
}

async function legacyLease(root) {
  const directory = join(root, runId);
  await mkdir(directory);
  const { executor, domains } = recoveryVm(() => true);
  const allocated = handle(runId, hex, '3');
  const lease = {
    schema_version: 1, run_id: runId, state: 'cleanup_pending', updated_at: timestamp,
    execution: executor.config, handle: allocated,
  };
  await writeFile(join(directory, 'execution-lease.json'), JSON.stringify(lease));
  // A pre-SQLite workspace has only a batch JSON and a v1 lease, with no database rows.
  const plan = await queuePlan(true);
  const id = '22222222-2222-4222-8222-222222222222';
  await mkdir(join(root, '.batches'));
  await writeFile(join(root, '.batches', id + '.json'), JSON.stringify({
    schema_version: 1, id, created_at: timestamp, plan, jobs: [{ status: 'running', run_id: runId }],
  }));
  const recover = () => dispatch(root, id, new AbortController().signal, {
    executor, preflight: async () => {}, execute: async () => assert.fail('unexpected legacy replay'),
  });
  const [job] = (await recover()).jobs;
  assert.equal(job.status, 'interrupted');
  assert.equal(job.reason, 'executor_lost');
  const terminal = await loadLease(directory);
  assert.deepEqual({ ...terminal, updated_at: timestamp }, { ...lease, state: 'terminal' });
  assert.deepEqual((await recover()).jobs, [job]);
  await recoverExecution(root, runId, execution, new AbortController().signal, executor);
  assert.deepEqual(domains, [['query', 3n], ['destroy', 3n]]);
}

async function usageControl(root) {
  await seedRun(root, runId, [...turn, ...turn.map(event => ({ ...event, turn: 2 })),
    { type: 'run_ended', status: 'completed', score: 0, max_score: 1 }]);
  const { telemetry } = await exportRun(root, runId);
  assert.equal(telemetry.model_turns, 2);
  assert.equal(telemetry.total_input_tokens, 22);
  assert.equal(telemetry.total_output_tokens, 14);
}

async function submittedMatch(events, settle) {
  const deliveries = [];
  const polls = [];
  const faults = [];
  const session = match({
    contest: {
      rules: { time_limit_ms: 10000, max_submissions: 2 },
      problems: [{ id: 'A', max_points: 1 }],
      judge: { kind: 'codeforces', languages: { cpp: 1 } },
    },
    judge: { problems: [] },
  }, event => {
    events.push(event);
  }, {
    async submit(problem) { deliveries.push(problem); return 42; },
    async verdicts(ids) { polls.push(ids); return new Map([[42, 'CRASHED']]); },
  }, () => 0, 60_000, { onFault: error => faults.push(error) });
  try {
    const input = { problem_id: 'A', language: 'cpp', source: 'fixture' };
    const row = session.submit(input);
    assert.equal(row.verdict, 'pending');
    // Flush the mock upload before settle's first poll. No periodic tick or elapsed budget is needed.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(deliveries, ['A']);
    assert.deepEqual(session.status().pending, [row.submission_id]);
    assert.deepEqual(events.at(-1), {
      type: 'submission_delivered', submission_id: row.submission_id, remote_submission_id: 42,
    });
    if (!settle) {
      assert.equal(session.hasPending(), true);
      assert.deepEqual(polls, []);
      return;
    }
    await assert.rejects(session.settle(new AbortController().signal), /Judge did not settle/);
    assert.equal(session.failed(), true);
    assert.equal(session.status(row.submission_id).verdict, 'judge_error');
    assert.equal(session.submit(input).verdict, 'judge_unavailable');
    assert.deepEqual(deliveries, ['A']);
    assert.deepEqual(polls, [[42]]);
    assert.equal(faults.length, 1);
    assert.deepEqual(events.map(event => event.type), ['submission_received', 'submission_delivered', 'judge_error']);
  } finally {
    await session.dispose();
  }
}

async function sharedFault(root, reason) {
  const coordinator = new SharedVmBlastRadiusCoordinator();
  const residents = [handle(runId, 'vm1', '1'), handle('second', 'vm1', '2')];
  const sibling = handle('third', 'vm2', '1');
  const faults = [];
  const confirmations = [];
  const teardowns = [];
  for (const session of [...residents, sibling]) {
    coordinator.register({
      handle: session,
      onFault: event => faults.push({ session, event }),
      onTeardown: promise => confirmations.push({ session, promise }),
    });
  }
  const disconnect = confirmed => coordinator.propagateFatalBackendFault('vm1', reason, async id => {
    teardowns.push(id);
    return confirmed;
  });
  const first = disconnect(false);
  await Promise.all([first, disconnect(false)].map(result => assert.rejects(result, SandboxCleanupError)));
  assert.deepEqual(coordinator.listCoResident('vm1'), residents);
  assert.deepEqual(faults, residents.map(session => ({
    session,
    event: {
      handle: session, status: 'void', reason: 'sandbox_exited', backend_fault_reason: reason,
      telemetry_status: 'unavailable_crash',
    },
  })));
  const { handle: failed, status, reason: terminalReason } = faults[0].event;
  await seedRun(root, failed.run_id, [...turn, {
    type: 'run_ended', status, reason: terminalReason, score: 1, max_score: 1,
  }]);
  await assert.rejects(exportRun(root, failed.run_id), /did not complete/);
  assert.deepEqual(confirmations.map(c => c.session), residents);
  assert.ok(confirmations[0].promise instanceof Promise);
  assert.equal(confirmations[0].promise, confirmations[1].promise);
  await assert.rejects(confirmations[0].promise, SandboxCleanupError);
  const done = await disconnect(true);
  assert.deepEqual(done, {
    sandbox_instance_id: 'vm1', affected_run_ids: [runId, 'second'],
    affected_session_domain_ids: ['1', '2'], vm_destroyed: true,
  });
  assert.deepEqual(confirmations.map(c => c.session), [...residents, ...residents]);
  assert.ok(confirmations[2].promise instanceof Promise);
  assert.notEqual(confirmations[0].promise, confirmations[2].promise);
  assert.equal(confirmations[2].promise, confirmations[3].promise);
  await confirmations[2].promise;
  assert.deepEqual(teardowns, ['vm1', 'vm1']);
  assert.equal(faults.length, residents.length);
  assert.deepEqual(coordinator.listCoResident('vm1'), []);
  assert.deepEqual(coordinator.listCoResident('vm2'), [sibling]);
}

async function receipt(code, scope, denies, mismatched = false) {
  const [stream, peer] = duplexPair();
  const host = new VxCrTransport(stream);
  const guest = new Guest(peer);
  try {
    const hello = host.hello();
    await guest.read(M.HELLO_REQ, 0n);
    guest.send(M.HELLO_ACK, 0n, helloAck);
    assert.equal((await hello).boot_id, hex);
    const bridge = host.openSessionBridge(9n);
    const sibling = host.openSessionBridge(10n);
    const snapshot = Buffer.alloc(VXCR_RECEIPT_SNAPSHOT_BYTES);
    snapshot.writeBigUInt64LE(mismatched ? 10n : 9n);
    snapshot.writeBigInt64LE(-1n, 16);
    snapshot.writeUInt32LE(RECEIPT_FLAG_ABORTED | (code ? RECEIPT_FLAG_OOM_HIT : 0), 24);
    snapshot.writeUInt32LE(denies, 56);
    snapshot.writeUInt32LE(1, 72);
    snapshot.writeUInt32LE(1, 128);
    snapshot.writeUInt32LE(code, 132);
    snapshot.writeUInt32LE(1000, 192);
    guest.send(M.RECEIPT_SNAPSHOT, 9n, snapshot);
    if (mismatched) {
      await assert.rejects(bridge.completion, /Receipt domain mismatch/);
      assert.equal(bridge.receiptSnapshot, undefined);
    } else {
      assert.equal((await bridge.completion).aborted, true);
      const result = projectVexelReceiptSnapshotToTelemetry({
        run_id: runId, sandbox_instance_id: hex, topology, snapshot: bridge.receiptSnapshot,
      });
      assert.deepEqual(result.identity, {
        run_id: runId, backend: execution.backend, sandbox_instance_id: hex, session_id: '9', domain_id: '9',
      });
      assert.equal(result.receipt.present, true);
      assert.equal(result.resources.oom_killed.value, Boolean(code));
      assert.equal(result.resources.oom_scope.value, scope);
      assert.equal(result.security.security_deny_count.value, denies);
    }
    assert.equal(sibling.receiptSnapshot, undefined);
  } finally {
    host.close();
    peer.destroy();
  }
}

const checks = {
  malformed_frames: frames,
  session_paths: () => isolated(paths),
  pid_policy_and_oom_scope: quota,
  submission_quota_and_deadline: contestLimits,
  ...Object.fromEntries(['before_allocation', 'upload', 'after_submission', 'before_destroy',
    'before_prepare', 'unknown_allocation', 'cleanup_pending'].map(checkpoint =>
    [`restart_${checkpoint}`, () => isolated(root => restart(root, checkpoint))])),
  legacy_lease: () => isolated(legacyLease),
  usage_dedup: () => isolated(usageControl),
  judge_failure: () => submittedMatch([], true),
  tool_oom: () => receipt(1, 'tool_subdomain', 0),
  session_oom: () => receipt(2, 'session', 0),
  permission_denied: () => receipt(0, 'none', 3),
  receipt_domain_mismatch: () => receipt(0, 'none', 0, true),
  shared_vm_crash: () => isolated(root => sharedFault(root, 'kernel_panic')),
  shared_vm_disconnect: () => isolated(root => sharedFault(root, 'transport_lost')),
};

export async function runGate() {
  const cases = [];
  for (const [id, check] of Object.entries(checks)) {
    try {
      await check();
      cases.push({ id, status: 'pass' });
    } catch (error) {
      cases.push({ id, status: 'fail', category: error instanceof EnvironmentFailure ? 'infrastructure' : 'invariant' });
    }
  }
  const failed = cases.filter(entry => entry.status === 'fail').length;
  return { schema_version: 1, kind: 'chaos-regression', mode: 'simulated', passed: failed === 0, failed, cases };
}

if (import.meta.main) {
  const report = await runGate();
  console.log(JSON.stringify(report));
  if (!report.passed) process.exitCode = 1;
}
