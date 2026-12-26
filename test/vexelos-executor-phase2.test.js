import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dispatch, enqueue } from '../dist/queue.js';
import { runBench } from '../dist/run.js';
import { makePlan, verifyJob } from '../dist/plan.js';
import { exportRun, rankResults, resultBundle } from '../dist/results.js';
import {
  VXCR_MSG_TYPE as M, DockerExecutor, Supervisor, recoverExecution, VexelOsExecutor, decodeInputFilePutPayload, encodeVxCrFrameAck,
} from '../dist/executor/index.js';
import { Guest, helloAck, boot, hex, json } from './vxcr-guest.js';

const image = 'sha256:' + 'a'.repeat(64);
const spec = {
  run_id: 'run-a', harness: 'broker-fd', harness_version: '1', image_or_rootfs: image,
  pdf_path: 'examples/demo/problems.pdf', protocol_fingerprint: 'c'.repeat(64),
  resource_limits: { memory: '256m', cpus: '1', pids: 64, workspace: '32m' },
};
const destroyed = { confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: 0 };

async function setup(t, overrides = {}) {
  const out = await mkdtemp('/tmp/cr-vx-');
  const socket_path = join(out, 'mux.sock');
  const server = createServer();
  const peers = new Set();
  server.on('connection', socket => peers.add(socket));
  server.listen(socket_path);
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of peers) socket.destroy();
    server.close();
    await rm(out, { recursive: true, force: true });
  });
  const config = {
    backend: 'vexelos-vm', socket_path, kernel_sha: 'sha256:' + 'b'.repeat(64), rootfs_sha: image,
    backend_version: 'M1', harness_version: '1', bin_path: '/bin/agent', rpc_timeout_ms: 1500, ...overrides,
  };
  async function connect() {
    const [socket] = await once(server, 'connection');
    const guest = new Guest(socket);
    await guest.read(M.HELLO_REQ, 0n);
    guest.send(M.HELLO_ACK, 0n, helloAck);
    return guest;
  }
  return { out, config, connect, executor: new VexelOsExecutor(config) };
}

async function prepare(guest, id = 1n) {
  const req = JSON.parse(await guest.read(M.SESSION_PREPARE, 0n));
  assert.deepEqual(req.env, ['CR_BROKER_FD=3']);
  assert.equal(req.session_quota_pages, 65536);
  guest.send(M.SESSION_PREPARE, id, json({ ok: true, session_domain_id: Number(id), wt_id: 1 }));
  const file = decodeInputFilePutPayload(await guest.read(M.INPUT_FILE_PUT, id));
  assert.deepEqual(file.data, await readFile(spec.pdf_path));
  guest.send(M.INPUT_FILE_PUT_ACK, id, json({ ok: true, bytes: file.data.length }));
}
async function start(guest, id = 1n) {
  await guest.read(M.SESSION_START, id);
  guest.send(M.SESSION_STARTED, id, json({ ok: true, session_domain_id: Number(id), pid: 4 }));
}
async function destroy(guest, id = 1n) {
  await guest.read(M.SESSION_DESTROY, id);
  guest.send(M.DESTROY_CONFIRMED, id, json(destroyed));
}
const bind_broker = stream => stream.resume();

test('UDS lifecycle, isolated streams, receipt, idempotent cancellation and cleanup', async t => {
  const { executor, connect } = await setup(t);
  await Promise.all([connect(), executor.describe(t.signal).then(d => assert.equal(d.capabilities.broker_fd_v1, true))]);
  const peer = connect();
  const pending = executor.prepare(spec, t.signal);
  const guest = await peer;
  await prepare(guest);
  const { handle, fingerprint } = await pending;
  assert.equal(handle.sandbox_instance_id, hex);
  assert.equal(fingerprint.topology, 'vm_1to1');
  const events = Array.fromAsync(executor.events(handle));
  const [started] = await Promise.all([executor.start(handle, { bind_broker }, t.signal), start(guest)]);
  guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('out'));
  guest.send(M.STDERR_CHUNK, 1n, Buffer.from('err'));
  const cancel = Promise.all([executor.cancel(handle, 'user_cancel'), executor.cancel(handle, 'user_cancel')]);
  await guest.read(M.SESSION_CANCEL, 1n);
  guest.receipt(1n, true);
  await cancel;
  assert.equal(await started.exited, -1);
  const query = executor.reconcile({ mode: 'handle', handle }, t.signal);
  await guest.read(M.SESSION_QUERY, 1n);
  guest.send(M.QUERY_ACK, 1n, json({ state: 'stopped', session_domain_id: 1, boot_id: hex }));
  assert.equal((await query).results[0].status, 'stopped');
  const { telemetry } = await executor.collect(handle, t.signal);
  assert.equal(telemetry.cpu.host_user_ms.status, 'unknown');
  assert.equal(telemetry.cpu.guest_oncpu_cycles.value, 4000);
  assert.equal(telemetry.receipt.present, true);
  await Promise.all([executor.destroy(handle), destroy(guest)]);
  await executor.destroy(handle);
  const log = await events;
  assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i + 1));
  assert.deepEqual(log.filter(e => e.chunk).map(e => [e.type, e.chunk.toString()]), [['stdout', 'out'], ['stderr', 'err']]);
});

for (const fault of ['CRC', 'seq', 'FRAME_ACK', 'disconnect', 'timeout']) {
  test('UDS fails closed on ' + fault, async t => {
    const { executor, connect } = await setup(t, fault === 'timeout' ? { rpc_timeout_ms: 100 } : {});
    const peer = connect();
    const pending = executor.prepare(spec, t.signal);
    const guest = await peer;
    await prepare(guest);
    const { handle } = await pending;
    const starting = executor.start(handle, { bind_broker }, t.signal);
    await guest.read(M.SESSION_START, 1n);
    if (fault === 'disconnect') guest.stream.destroy();
    else if (fault === 'FRAME_ACK') guest.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq: 999n }));
    else if (fault !== 'timeout') {
      if (fault === 'seq') guest.seq++;
      const frame = guest.frame(M.SESSION_STARTED, 1n, json({ ok: true, session_domain_id: 1, pid: 1 }));
      if (fault === 'CRC') frame[40] ^= 1;
      guest.stream.write(frame);
    }
    await assert.rejects(starting);
    const collected = await executor.collect(handle, t.signal);
    assert.equal(collected.telemetry.cpu.guest_oncpu_cycles.status, 'unavailable_crash');
    const expected = { timeout: 'sandbox_timeout', disconnect: 'sandbox_exited' };
    assert.equal(collected.fault_reason, expected[fault] ?? 'sandbox_protocol_error');
    await assert.rejects(executor.destroy(handle));
  });
}

async function planned(config) {
  const plan = await makePlan({
    schema_version: 1, execution: config, agents: ['agent.json'], contests: ['contest.json'],
  }, 'examples/demo', () => assert.fail('unexpected Docker inspection'));
  const job = plan.jobs[0];
  const inputs = await verifyJob(plan, job);
  await assert.rejects(verifyJob(plan, { ...job, execution: { ...job.execution, bin_path: '/bin/other' } }));
  return { inputs, execution: job.execution, plan };
}

test('locked plan through runBench and FD 3 scores identically to Docker and ranks separately', async t => {
  const { config, out, connect } = await setup(t);
  const { inputs, execution } = await planned(config);
  const peer = connect();
  const running = runBench(inputs, {
    out, image, execution, signal: t.signal, key: 'private-host-secret',
    brokerInfer: async () => ({ model: inputs.profile.model, text: '3', finish_reason: 'stop' }),
  });
  const guest = await peer;
  await prepare(guest);
  await start(guest);
  let seq = 0;
  async function request(op, params) {
    seq++;
    await guest.ipc(1n, { v: 1, kind: 'req', req_id: String(seq), seq, op, params });
    const response = await guest.response(1n);
    assert.equal(response.ok, true);
    return response.result;
  }
  const { run_id } = await request('session.init', { agent_name: 'test', agent_version: '1' });
  const read = async name => readFile(join(out, run_id, name), 'utf8');
  const lease = JSON.parse(await read('execution-lease.json'));
  assert.equal(lease.state, 'running');
  assert.equal(lease.handle.session_domain_id, '1');
  guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('private-host-secret'));
  guest.send(M.STDERR_CHUNK, 1n, Buffer.from('diagnostic'));
  await request('model.infer', { messages: [{ role: 'user', content: 'solve' }] });
  const answers = ['2', '3'];
  for (const answer of answers) await request('judge.submit', { problem_id: '1', answer, idempotency_key: answer });
  await request('contest.finish', {});
  guest.receipt(1n);
  await destroy(guest);
  const result = await running;
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(JSON.parse(await read('execution-lease.json')).state, 'terminal');
  assert.doesNotMatch(await read('agent.stdout.log'), /private-host-secret/);
  assert.equal(await read('agent.stderr.log'), 'diagnostic');
  const vm = await exportRun(out, run_id);
  assert.equal(vm.environment_fingerprint.backend, 'vexelos-vm');
  assert.equal(vm.execution_telemetry.receipt.present, true);
  assert.equal(vm.score, 3);
  const executor = new DockerExecutor({
    dockerServerVersion: async () => '1', createContainer: async () => 'container',
    removeContainer: async () => {}, inspectContainerState: async () => ({ kind: 'not_found' }),
    attachContainer: () => ({
      input: new PassThrough(), exited: Promise.resolve(0),
      frames: (async function* () {
        yield { op: 'ready' };
        for (let i = 0; i < 3; i++) {
          yield { op: 'next' };
          yield { op: 'tool', index: 0 };
        }
      })(),
    }),
  });
  let turn = 0;
  const dockerRun = await runBench(inputs, {
    out, image, executor, signal: t.signal, infer: async () => {
      const answer = answers[turn++];
      return { model: inputs.profile.model, output: [{
        type: 'function_call', call_id: String(turn), name: answer ? 'submit' : 'finish',
        arguments: JSON.stringify(answer ? { problem_id: '1', answer } : {}),
      }] };
    },
  });
  const docker = await exportRun(out, dockerRun.runId);
  assert.equal(docker.score, vm.score);
  const verdicts = run => run.submissions.map(({ problem_id, verdict, score }) => ({ problem_id, verdict, score }));
  assert.deepEqual(verdicts(docker), verdicts(vm));
  assert.equal(rankResults(resultBundle([docker, vm])).length, 2);
});

test('restart reconciles the leased boot and domain exactly once before admission', async t => {
  const { config, out, connect } = await setup(t);
  const runId = randomUUID();
  const directory = join(out, runId);
  await mkdir(directory);
  const supervisor = new Supervisor(directory, runId, config);
  supervisor.transition('preparing');
  await assert.rejects(recoverExecution(out, runId, supervisor.execution, t.signal));
  const handle = {
    backend: 'vexelos-vm', topology: 'vm_1to1', run_id: runId, sandbox_instance_id: hex,
    session_domain_id: '9', prepared_at: new Date().toISOString(),
  };
  supervisor.transition('running', handle);
  supervisor.transition('running', handle);
  assert.throws(() => supervisor.transition('preparing'));
  const other = connect();
  const stale = supervisor.executor.reconcile({ mode: 'handle', handle: { ...handle, sandbox_instance_id: '0000000000000010' } }, t.signal);
  await other;
  assert.equal((await stale).results[0].status, 'uncertain');
  const peer = connect();
  const recovery = recoverExecution(out, runId, supervisor.execution, t.signal);
  const guest = await peer;
  await guest.read(M.SESSION_QUERY, 9n);
  guest.send(M.QUERY_ACK, 9n, json({ state: 'alive', session_domain_id: 9, boot_id: hex }));
  await destroy(guest, 9n);
  await recovery;
  await recoverExecution(out, runId, supervisor.execution, t.signal);
  assert.equal(JSON.parse(await readFile(join(directory, 'execution-lease.json'))).state, 'terminal');
});

test('SIGKILL during a queued run leaves a recoverable lease and no completed score', { timeout: 15000 }, async t => {
  const { config, out, connect } = await setup(t);
  const { plan, inputs } = await planned(config);
  const batch = await enqueue(out, plan);
  const peer = connect();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { dispatch } from './dist/queue.js';
    await dispatch(process.argv[1], process.argv[2], new AbortController().signal);
  `, out, batch.id], {
    env: { PATH: process.env.PATH, [inputs.profile.api_key_env]: 'offline-test' },
    stdio: 'inherit',
  });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  const guest = await Promise.race([peer, exited.then(() => assert.fail('dispatch exited before HELLO'))]);
  await prepare(guest);
  await start(guest);
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');
  const next = connect();
  const resumed = dispatch(out, batch.id, t.signal);
  const recovery = await next;
  await recovery.read(M.SESSION_QUERY, 1n);
  recovery.send(M.QUERY_ACK, 1n, json({ state: 'alive', session_domain_id: 1, boot_id: hex }));
  await destroy(recovery);
  const [job] = (await resumed).jobs;
  assert.equal(job.status, 'interrupted');
  await assert.rejects(exportRun(out, job.run_id));
});

test('shared VM domains isolate output and refuse mismatched handles', async t => {
  const { executor, connect } = await setup(t, { topology: 'shared_vm_multi_domain' });
  const peer = connect();
  const first = executor.prepare(spec, t.signal);
  const guest = await peer;
  await prepare(guest);
  const a = (await first).handle;
  const second = executor.prepare({ ...spec, run_id: 'run-b' }, t.signal);
  await prepare(guest, 2n);
  const b = (await second).handle;
  await assert.rejects(executor.cancel({ ...b, session_domain_id: a.session_domain_id }, 'user_cancel'));
  const output = [];
  const [one] = await Promise.all([executor.start(a, { bind_broker, on_stdout: buf => output.push(String(buf)) }, t.signal), start(guest)]);
  const [two] = await Promise.all([executor.start(b, { bind_broker }, t.signal), start(guest, 2n)]);
  guest.send(M.STDOUT_CHUNK, 2n, Buffer.from('two'));
  guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('one'));
  guest.receipt(2n);
  guest.receipt(1n);
  await Promise.all([one.exited, two.exited]);
  assert.deepEqual(output, ['one']);
  assert.equal((await executor.collect(b, t.signal)).telemetry.identity.domain_id, '2');
  await Promise.all([executor.destroy(a), destroy(guest)]);
  await Promise.all([executor.destroy(b), destroy(guest, 2n)]);
});

for (const mode of ['interrupt', 'deadline', 'disconnect-after-finish']) {
  test('supervised broker ' + mode, { timeout: 10000 }, async t => {
    const { config, out, connect } = await setup(t);
    const { inputs, execution } = await planned(config);
    const controller = new AbortController();
    if (mode === 'deadline') inputs.contest.rules.time_limit_ms = 250;
    const peer = connect();
    const running = runBench(inputs, {
      out, image, execution, signal: controller.signal, brokerInfer: async () => assert.fail('unexpected inference'),
    });
    const guest = await peer;
    await prepare(guest);
    await start(guest);
    await guest.ipc(1n, { v: 1, kind: 'req', seq: 1, req_id: '1', op: 'session.init',
      params: { agent_name: 'test', agent_version: '1' } });
    await guest.response(1n);
    if (mode === 'disconnect-after-finish') {
      await guest.ipc(1n, { v: 1, kind: 'req', seq: 2, req_id: '2', op: 'contest.finish', params: {} });
      await guest.response(1n);
      guest.stream.destroy();
    } else {
      if (mode === 'interrupt') controller.abort();
      await guest.read(M.SESSION_CANCEL, 1n);
      guest.receipt(1n, true);
      await destroy(guest);
    }
    const result = await running;
    const lease = JSON.parse(await readFile(join(result.directory, 'execution-lease.json')));
    const terminal = JSON.parse((await readFile(join(result.directory, 'events.jsonl'), 'utf8')).trim().split('\n').at(-1));
    assert.equal(result.status, mode === 'deadline' ? 'completed' : 'void');
    if (mode === 'disconnect-after-finish') {
      assert.equal(lease.state, 'cleanup_pending');
      assert.equal(terminal.backend_fault_reason, 'sandbox_exited');
    } else {
      assert.equal(result.reason, mode === 'interrupt' ? 'interrupted' : 'time_limit');
      assert.equal(lease.state, 'terminal');
    }
  });
}
