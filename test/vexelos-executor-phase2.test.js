import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dispatch, enqueue, getBatch } from '../dist/queue.js';
import { commitLease, storedLease } from '../dist/queue-state.js';
import { runBench } from '../dist/run.js';
import { makePlan, verifyJob } from '../dist/plan.js';
import { exportRun, rankResults, resultBundle } from '../dist/results.js';
import {
  SandboxCleanupError, SharedVmBlastRadiusCoordinator, encodeBrokerFrame,
  VXCR_MSG_TYPE as M, DockerExecutor, Supervisor, recoverExecution, VexelOsExecutor, decodeInputFilePutPayload, encodeVxCrFrameAck,
} from '../dist/executor/index.js';
import { Guest, helloAck, boot, hex, json } from './vxcr-guest.js';

const image = 'sha256:' + 'a'.repeat(64);
const spec = {
  run_id: 'run-a', harness: 'broker-fd', harness_version: '1', image_or_rootfs: image,
  pdf_path: 'examples/demo/problems.pdf', protocol_fingerprint: 'c'.repeat(64),
  resource_limits: { memory: '128m', cpus: '1', pids: 64, workspace: '32m' },
};
const destroyed = { confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: 0 };

async function setup(t, overrides = {}, options = {}) {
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
  async function connect({ bootId = boot, calibrated = true, deferHello = false, sequence } = {}) {
    const [socket] = await once(server, 'connection');
    const guest = new Guest(socket, bootId, sequence);
    await guest.read(M.HELLO_REQ, 0n);
    const reply = helloAck.toString().replace(hex, bootId.toString(16)).replace(String(boot), String(bootId))
      .replace('"clock_calibrated":true', '"clock_calibrated":' + calibrated);
    if (!deferHello) guest.send(M.HELLO_ACK, 0n, Buffer.from(reply));
    return guest;
  }
  return { out, config, connect, peers, executor: new VexelOsExecutor(config, options) };
}

async function prepare(guest, id = 1n, { pages = 32768, env } = {}) {
  const req = JSON.parse(await guest.read(M.SESSION_PREPARE, 0n));
  const expectedEnv = [...(env ?? [])];
  if (!expectedEnv.some(value => value.startsWith('HOME='))) expectedEnv.push('HOME=/workspace');
  if (!expectedEnv.some(value => value.startsWith('TMPDIR='))) expectedEnv.push('TMPDIR=/workspace/.tmp');
  assert.deepEqual(req.env, expectedEnv);
  assert.equal(req.session_quota_pages, pages);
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

test('rejects malformed quotas, unsafe paths and oversized messages before connecting', async t => {
  const { executor, config } = await setup(t);
  const connect = t.mock.method(executor, 'connect', () => assert.fail('unexpected HELLO'));
  for (const size of ['0', '128m0', '65537', '16t']) {
    assert.throws(() => new VexelOsExecutor({ ...config, session_memory: size }), /session_memory/);
    for (const resource_limits of [
      { ...spec.resource_limits, memory: size },
      { ...spec.resource_limits, session_memory: size },
    ]) {
      await assert.rejects(executor.prepare({ ...spec, resource_limits }, t.signal), /session_memory/);
    }
  }
  for (const name of ['../escape', 'x'.repeat(65536)]) {
    await assert.rejects(executor.prepare({ ...spec, attachments: [{ name, bytes: Buffer.alloc(1) }] }, t.signal),
      /INPUT_FILE_PUT relative path/);
  }
  await assert.rejects(executor.prepare({
    ...spec, attachments: [{ name: 'x', bytes: Buffer.alloc(524292) }],
  }, t.signal), /logical message size/);
  assert.equal(connect.mock.callCount(), 0);
});

test('v1 defaults reject out-of-range quotas, counts and paths after HELLO but before allocation', async t => {
  const { executor, connect } = await setup(t, { session_memory: '4g' });
  const peer = connect();
  const pending = executor.describe();
  const guest = await peer;
  await pending;
  const helloBytes = guest.stream.bytesRead;
  for (const memory of ['60k', '134221824', '256m', '4g']) {
    await assert.rejects(executor.prepare({ ...spec, resource_limits: { ...spec.resource_limits, memory } }, t.signal),
      /session_quota_pages/);
  }
  const attachments = Array.from({ length: 16 }, (_, i) => ({ name: String(i), bytes: Buffer.alloc(1) }));
  await assert.rejects(executor.prepare({ ...spec, attachments }, t.signal), /max_input_files/);
  const name = '题'.repeat(26) + 'a';
  assert.equal(Buffer.byteLength('attachments/' + name), 91);
  await assert.rejects(executor.prepare({ ...spec, attachments: [{ name, bytes: Buffer.alloc(1) }] }, t.signal),
    /INPUT_FILE_PUT relative path/);
  const ended = once(guest.stream, 'end');
  executor.close();
  guest.stream.resume();
  await ended;
  assert.equal(guest.stream.bytesRead, helloBytes);
});

test('M1 accepts 16 pages, 16 inputs and a 90-byte relative path', async t => {
  const { executor, connect } = await setup(t, { session_memory: '64k' });
  const attachments = Array.from({ length: 15 }, (_, i) => ({
    name: i === 0 ? '题'.repeat(26) : String(i), bytes: Buffer.from([i]),
  }));
  const peer = connect();
  const pending = executor.prepare({
    ...spec, attachments, resource_limits: { ...spec.resource_limits, session_memory: '64k' },
  }, t.signal);
  const guest = await peer;
  await prepare(guest, 1n, { pages: 16 });
  for (const file of attachments) {
    const input = decodeInputFilePutPayload(await guest.read(M.INPUT_FILE_PUT, 1n));
    assert.equal(input.relPath, 'attachments/' + file.name);
    guest.send(M.INPUT_FILE_PUT_ACK, 1n, json({ ok: true, bytes: file.bytes.length }));
  }
  const { handle, fingerprint } = await pending;
  assert.equal(fingerprint.resource_limits.session_memory, '64k');
  await Promise.all([executor.destroy(handle), destroy(guest)]);
});

test('HELLO_ACK can lower the session quota ceiling before allocation', { timeout: 3000 }, async t => {
  const { executor, connect } = await setup(t);
  const peer = connect({ deferHello: true });
  const pending = executor.prepare(spec, t.signal);
  const guest = await peer;
  const helloBytes = guest.stream.bytesRead;
  const ended = once(guest.stream, 'end');
  guest.send(M.HELLO_ACK, 0n, Buffer.from(helloAck.toString().replace('{', '{"max_session_quota_pages":8192,')));
  await assert.rejects(pending, /max_session_quota_pages/);
  executor.close();
  guest.stream.resume();
  await ended;
  assert.equal(guest.stream.bytesRead, helloBytes, 'unexpected SESSION_PREPARE');
});

test('VM execution locks custom memory over the Codex preset and keeps only harness env', async t => {
  const { config, out, connect } = await setup(t, { session_memory: '32m' });
  const { inputs, execution, plan } = await planned(config);
  const job = plan.jobs[0];
  await assert.rejects(verifyJob(plan, { ...job, execution: { ...execution, session_memory: '64m' } }));
  const peer = connect();
  const running = runBench({
    ...inputs, profile: { ...inputs.profile, harness: 'codex' }, env: { LANG: 'C', LC_ALL: 'POSIX' },
  }, { out, image, execution, signal: t.signal, brokerInfer: async () => assert.fail() });
  const guest = await peer;
  await prepare(guest, 1n, { pages: 8192, env: ['LANG=C', 'LC_ALL=POSIX'] });
  await start(guest);
  await guest.ipc(1n, { v: 1, kind: 'req', seq: 1, req_id: '1', op: 'session.init',
    params: { agent_name: 'test', agent_version: '1' } });
  assert.equal((await guest.response(1n)).ok, true);
  guest.receipt(1n);
  await destroy(guest);
  const result = await running;
  assert.equal(result.status, 'completed', result.reason);
  const meta = JSON.parse(await readFile(join(result.directory, 'run.json')));
  assert.equal(meta.sandbox.resources.memory, '32m');
  assert.equal(meta.sandbox.resources.session_memory, '32m');
  assert.deepEqual(meta.environment_fingerprint.resource_limits, meta.sandbox.resources);
});

test('persistent COM2 keeps one HELLO and consecutive sequences across describe and two runs',
  { timeout: 6000 }, async t => {
    const { executor, connect, peers } = await setup(t);
    const sequence = { rx: 1n, tx: 1n };
    const [guest] = await Promise.all([connect({ sequence }), executor.describe(t.signal), executor.describe(t.signal)]);
    // Any replacement UDS client faces the same counters as the original client.
    const reconnect = connect({ sequence }).then(() => assert.fail('unexpected second HELLO'));
    const runs = async () => {
      for (const id of [1n, 2n]) {
        const pending = executor.prepare({ ...spec, run_id: 'serial-' + id }, t.signal);
        await prepare(guest, id);
        const { handle } = await pending;
        const [started] = await Promise.all([executor.start(handle, { bind_broker }, t.signal), start(guest, id)]);
        guest.receipt(id);
        assert.equal(await started.exited, 0);
        await Promise.all([executor.destroy(handle), destroy(guest, id)]);
        await executor.describe(t.signal);
      }
    };
    await Promise.race([runs(), reconnect]);
    assert.equal(peers.size, 1);
    assert.deepEqual(sequence, { rx: 10n, tx: 14n });
    const ended = once(guest.stream.resume(), 'end');
    executor.close();
    executor.close();
    await ended;
    await assert.rejects(executor.describe(), /closed/);
  });

test('UDS keeps a live session referenced and lets an idle executor exit', { timeout: 8000 }, async t => {
  const { config, connect } = await setup(t);
  const peer = connect();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { VexelOsExecutor } from './dist/executor/index.js';
    const executor = new VexelOsExecutor(JSON.parse(process.argv[1]));
    const signal = new AbortController().signal;
    await executor.describe(signal);
    const { handle } = await executor.prepare(JSON.parse(process.argv[2]), signal);
    const started = await executor.start(handle, { bind_broker: stream => stream.resume() }, signal);
    await started.exited;
    await executor.destroy(handle);
  `, JSON.stringify(config), JSON.stringify(spec)], { stdio: 'inherit' });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  const guest = await peer;
  await prepare(guest);
  await start(guest);
  // Let the child reach the receipt wait with no timers or other referenced handles.
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(child.exitCode, null);
  guest.receipt(1n);
  await destroy(guest);
  assert.deepEqual(await exited, [0, null]);
});

test('UDS lifecycle, isolated streams, receipt, idempotent cancellation and cleanup', async t => {
  const { executor, connect } = await setup(t);
  const [guest, description] = await Promise.all([connect(), executor.describe(t.signal)]);
  assert.equal(description.capabilities.broker_fd_v1, true);
  const pending = executor.prepare(spec, t.signal);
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
  await executor.destroy(JSON.parse(JSON.stringify(handle)));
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
  assert.equal(execution.session_memory, '128m');
  const limits = vm.environment_fingerprint.resource_limits;
  assert.equal(limits.memory, '128m');
  assert.equal(limits.session_memory, '128m');
  assert.deepEqual(JSON.parse(await read('run.json')).sandbox.resources, limits);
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
  const guest = await other;
  assert.equal((await stale).results[0].status, 'uncertain');
  const recovery = recoverExecution(out, runId, supervisor.execution, t.signal);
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
  // The new dispatch injects a Docker executor. Recovery must use the stale VM's own spec.
  const docker = await makePlan({ schema_version: 1, agents: ['agent.json'], contests: ['contest.json'] },
    'examples/demo', async () => image);
  const fresh = await enqueue(out, docker);
  const resumed = dispatch(out, fresh.id, t.signal, {
    executor: new DockerExecutor(), preflight: async () => {},
    execute: async () => ({ status: 'completed', reason: 'finish' }),
  });
  const recovery = await next;
  await recovery.read(M.SESSION_QUERY, 1n);
  recovery.send(M.QUERY_ACK, 1n, json({ state: 'alive', session_domain_id: 1, boot_id: hex }));
  await destroy(recovery);
  assert.equal((await resumed).jobs[0].status, 'completed');
  const [job] = (await getBatch(out, batch.id)).jobs;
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
      assert.equal(terminal.backend_fault_reason, undefined);
      assert.equal(lease.state, 'terminal');
    }
  });
}

const shared = { topology: 'shared_vm_multi_domain' };

async function liveDomains(t, vm, count, hello) {
  const peer = vm.connect(hello);
  const domains = [];
  for (let i = 1; i <= count; i++) {
    const id = BigInt(i);
    const pending = vm.executor.prepare({ ...spec, run_id: 'run-' + i }, t.signal);
    const guest = await peer;
    await prepare(guest, id);
    const { handle } = await pending;
    let stream;
    const [started] = await Promise.all([
      vm.executor.start(handle, { bind_broker: fd => { stream = fd; fd.resume(); } }, t.signal),
      start(guest, id),
    ]);
    domains.push({ id, handle, stream, exited: started.exited });
  }
  return { guest: await peer, domains };
}

test('malformed broker data and queued output fail only the offending domain', async t => {
  const vm = await setup(t, shared);
  const { guest, domains: [a, b] } = await liveDomains(t, vm, 2);
  guest.send(M.BROKER_IPC_MSG, a.id, Buffer.from([9, 0, 0, 0, 0]));
  guest.send(M.STDOUT_CHUNK, a.id, Buffer.from('queued'));
  await assert.rejects(a.exited, /BROKER_IPC_MSG/);
  const received = once(b.stream, 'data');
  const request = { v: 1, kind: 'req', seq: 1, req_id: '1', op: 'contest.finish', params: {} };
  await guest.ipc(b.id, request);
  assert.deepEqual((await received)[0], encodeBrokerFrame(request));
  guest.receipt(b.id);
  assert.equal(await b.exited, 0);
  assert.equal((await vm.executor.collect(b.handle, t.signal)).telemetry.receipt.present, true);
  for (const d of [a, b]) await Promise.all([vm.executor.destroy(d.handle), destroy(guest, d.id)]);
});

test('shared COM2 holds the TX window through the last ACK of each broker response', async t => {
  const vm = await setup(t, shared);
  const { guest, domains } = await liveDomains(t, vm, 2);
  const frames = domains.map(({ id, stream }) => {
    const bytes = encodeBrokerFrame({ v: 1, kind: 'res', seq: 1, req_id: '1', op: 'model.infer',
      ok: true, result: { text: String(id).repeat(90000) } });
    stream.write(bytes);
    return bytes;
  });
  for (const [index, { id }] of domains.entries()) {
    const head = await guest.read(M.BROKER_IPC_MSG, id, 3);
    guest.ack();
    const tail = await guest.read(M.BROKER_IPC_MSG, id, 7);
    assert.deepEqual(Buffer.concat([head, tail]), frames[index]);
    // Force a reverse ACK as a wire barrier before acknowledging the final fragment.
    const ack_seq = guest.expected - 1n;
    guest.send(M.STDOUT_CHUNK, id, Buffer.from('barrier'), 1);
    assert.equal((await guest.read(M.FRAME_ACK, 0n)).readBigUInt64LE(), guest.seq - 1n);
    guest.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq }));
  }
  for (const d of domains) {
    guest.receipt(d.id);
    assert.equal(await d.exited, 0);
    await Promise.all([vm.executor.destroy(d.handle), destroy(guest, d.id)]);
  }
});

for (const confirmed of [true, false]) {
  test('fatal disconnect confines teardown to one boot, confirmed=' + confirmed, async t => {
    const coordinator = new SharedVmBlastRadiusCoordinator();
    const calls = [];
    const options = { blastRadiusCoordinator: coordinator, teardownVm: async id => { calls.push(id); return confirmed; } };
    const vm = await setup(t, shared, options);
    const other = await setup(t, shared, options);
    const { guest, domains } = await liveDomains(t, vm, 2);
    const { guest: healthy, domains: [b] } = await liveDomains(t, other, 1, { bootId: boot + 1n });
    assert.equal(coordinator.listCoResident(hex).length, 2);
    guest.stream.destroy();
    for (const d of domains) {
      await assert.rejects(d.exited);
      const result = await vm.executor.collect(d.handle, t.signal);
      assert.equal(result.fault_reason, 'sandbox_exited');
      assert.equal(result.telemetry.cpu.guest_oncpu_cycles.status, 'unavailable_crash');
      assert.equal(result.telemetry.cpu.guest_oncpu_cycles.value, null);
      if (confirmed) assert.equal((await vm.executor.destroy(d.handle)).confirmed, true);
      else await assert.rejects(vm.executor.destroy(d.handle), SandboxCleanupError);
    }
    assert.deepEqual(calls, [hex]);
    assert.deepEqual(coordinator.listCoResident(hex), []);
    assert.deepEqual(coordinator.listCoResident(b.handle.sandbox_instance_id), [b.handle]);
    healthy.receipt(b.id);
    assert.equal(await b.exited, 0);
    await Promise.all([other.executor.destroy(b.handle), destroy(healthy)]);
    assert.deepEqual(coordinator.listCoResident(b.handle.sandbox_instance_id), []);
  });
}

test('uncalibrated clock and aborted:false preserve a natural exit without fabricated timing', async t => {
  const vm = await setup(t);
  const { guest, domains: [d] } = await liveDomains(t, vm, 1, { calibrated: false });
  const cancel = vm.executor.cancel(d.handle, 'finish');
  await guest.read(M.SESSION_CANCEL, d.id);
  guest.snapshot(d.id, false);
  guest.send(M.SESSION_CANCEL_ACK, d.id, json({ ok: true, aborted: false, session_domain_id: 1, orphans_reaped: 0 }));
  await cancel;
  assert.equal(await d.exited, 0);
  const result = await vm.executor.collect(d.handle, t.signal);
  assert.equal(result.cancelled, false);
  for (const metric of ['clock_khz', 'domain_run_ns', 'domain_ready_wait_ns']) {
    assert.equal(result.telemetry.cpu[metric].status, 'unknown');
    assert.equal(result.telemetry.cpu[metric].value, null);
  }
  await Promise.all([vm.executor.destroy(d.handle), destroy(guest)]);
});

test('cancelling the first waiter during HELLO leaves the shared handshake usable', { timeout: 5000 }, async t => {
  const { executor, connect } = await setup(t, shared);
  const controller = new AbortController();
  const peer = connect({ deferHello: true });
  const first = executor.prepare(spec, controller.signal);
  const guest = await peer;
  const second = executor.prepare({ ...spec, run_id: 'second' }, t.signal);
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  guest.send(M.HELLO_ACK, 0n, helloAck);
  await prepare(guest);
  const { handle } = await second;
  await Promise.all([executor.destroy(handle), destroy(guest)]);
});

test('faulted active session reconnects once and reuses the new transport for recovery', { timeout: 5000 }, async t => {
  const vm = await setup(t);
  const { guest, domains: [d] } = await liveDomains(t, vm, 1);
  guest.stream.destroy();
  await assert.rejects(d.exited);
  const [fresh] = await Promise.all([vm.connect(), vm.executor.describe(t.signal)]);
  const result = vm.executor.reconcile({ mode: 'workspace', run_ids: [d.handle.run_id], handles: [d.handle] }, t.signal);
  await fresh.read(M.SESSION_QUERY, d.id);
  fresh.send(M.QUERY_ACK, d.id, json({ state: 'alive', session_domain_id: 1, boot_id: hex }));
  await destroy(fresh);
  assert.equal((await result).results[0].cleaned, true);
  await vm.executor.destroy({ ...d.handle });
  const next = vm.executor.prepare({ ...spec, run_id: 'after-recovery' }, t.signal);
  await prepare(fresh, 2n);
  const { handle } = await next;
  await Promise.all([vm.executor.destroy(handle), destroy(fresh, 2n)]);
  assert.equal(vm.peers.size, 2);
  vm.executor.close();
  await once(fresh.stream.resume(), 'end');
});

for (const reply of [
  { ...destroyed, used_pages_after: 1 },
  { ...destroyed, confirmed: false, domain_destroyed: false, error: 'discard_failed' },
]) {
  test('unconfirmed cleanup halts queue admission: ' + JSON.stringify(reply), { timeout: 8000 }, async t => {
    const { config, executor, out, connect } = await setup(t);
    const plan = await makePlan({ schema_version: 2, execution: config,
      cells: [{ agent: 'agent.json', contest: 'contest.json', repeats: 2 }] }, 'examples/demo');
    const batch = await enqueue(out, plan);
    const cleanup = t.mock.method(executor, 'destroy');
    const peer = connect();
    const admission = assert.rejects(dispatch(out, batch.id, t.signal, {
      executor, preflight: async () => {},
      execute: async (plan, job, opts) => runBench(await verifyJob(plan, job), {
        ...opts, execution: job.execution, image, brokerInfer: async () => assert.fail(),
      }),
    }), /confirm cleanup/);
    const guest = await peer;
    await prepare(guest);
    await start(guest);
    guest.receipt(1n);
    await guest.read(M.SESSION_DESTROY, 1n);
    guest.send(M.DESTROY_CONFIRMED, 1n, json(reply));
    await admission;
    assert.equal(cleanup.mock.callCount(), 1);
    await assert.rejects(cleanup.mock.calls[0].result, SandboxCleanupError);
    const [first, next] = (await getBatch(out, batch.id)).jobs;
    assert.equal(first.status, 'running');
    assert.equal(first.reason, 'sandbox_cleanup_failed');
    assert.equal(next.status, 'queued');
    assert.equal(next.run_id, undefined);
    const lease = JSON.parse(await readFile(join(out, first.run_id, 'execution-lease.json')));
    assert.equal(lease.state, 'cleanup_pending');
    assert.equal(lease.handle.session_domain_id, '1');
  });
}

async function supervised(t, overrides = {}) {
  const { config, out, connect, executor } = await setup(t, overrides);
  const { inputs, execution } = await planned(config);
  inputs.contest.rules.max_submissions = 1;
  const controller = new AbortController();
  let calls = 0;
  const peer = connect();
  const running = runBench(inputs, {
    out, image, executor, execution, signal: controller.signal, brokerInfer: async () => {
      calls++;
      return { model: inputs.profile.model, text: '3', finish_reason: 'stop' };
    },
  });
  const guest = await peer;
  await prepare(guest);
  await start(guest);
  let seq = 0;
  async function request(op, params) {
    seq++;
    await guest.ipc(1n, { v: 1, kind: 'req', req_id: String(seq), seq, op, params });
    return guest.response(1n);
  }
  const init = await request('session.init', { agent_name: 'test', agent_version: '1' });
  assert.equal(init.ok, true);
  return { rules: init.result.rules, request, guest, running, controller, executor, calls: () => calls, out, runId: init.result.run_id };
}

test('host enforces max_submissions and max_turns over FD 3', { timeout: 10000 }, async t => {
  const { rules, request, guest, running, calls } = await supervised(t);
  assert.equal(rules.max_submissions, 1);
  const submit = answer => request('judge.submit', { problem_id: '1', answer, idempotency_key: answer });
  assert.equal((await submit('2')).result.verdict, 'wrong_answer');
  assert.equal((await submit('3')).result.verdict, 'submission_limit');
  const infer = () => request('model.infer', { messages: [{ role: 'user', content: 'solve' }] });
  for (let i = 1; i <= rules.max_turns; i++) assert.equal((await infer()).result.turn, i);
  assert.equal((await infer()).error.code, 'turn_limit');
  assert.equal(calls(), rules.max_turns);
  guest.receipt(1n);
  await destroy(guest);
  const result = await running;
  assert.equal(result.status, 'completed');
  assert.equal(result.reason, 'turn_limit');
  const log = (await readFile(join(result.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(log.filter(e => e.type === 'submission_received').length, 1);
  assert.equal(log.at(-1).score, 0);
});

test('autonomous abort after contest.finish voids the run even with exit code zero', async t => {
  const { request, guest, running } = await supervised(t);
  await request('contest.finish', {});
  guest.snapshot(1n, true, 0, 0n);
  await destroy(guest);
  const result = await running;
  assert.equal(result.status, 'void');
  assert.equal(result.reason, 'sandbox_exited');
});

test('interrupted run with a stalled cancel cannot block on the default 60s RPC timeout', { timeout: 6000 }, async t => {
  const { controller, guest, running } = await supervised(t, { rpc_timeout_ms: 60000 });
  controller.abort();
  await guest.read(M.SESSION_CANCEL, 1n);
  const result = await running;
  assert.equal(result.reason, 'sandbox_cleanup_failed');
  const terminal = JSON.parse((await readFile(join(result.directory, 'events.jsonl'), 'utf8')).trim().split('\n').at(-1));
  assert.equal(terminal.backend_fault_reason, 'sandbox_timeout');
});

async function pendingDestroy(t) {
  const { guest, running, out, runId, request } = await supervised(t);
  await request('contest.finish', {});
  guest.send(M.STDERR_CHUNK, 1n, Buffer.from('last diagnostic'));
  guest.receipt(1n);
  await guest.read(M.SESSION_DESTROY, 1n);
  return { guest, running, out, runId };
}

test('a fenced SQLite cleanup lease still flushes diagnostics and run_ended', async t => {
  const { guest, running, out, runId } = await pendingDestroy(t);
  const current = storedLease(out, runId);
  const recovered = { ...current, state: 'terminal', updated_at: new Date().toISOString() };
  commitLease(out, current, recovered);
  guest.send(M.DESTROY_CONFIRMED, 1n, json({ ...destroyed, used_pages_after: 1 }));
  const result = await running;
  assert.equal(result.status, 'void');
  assert.equal(await readFile(join(result.directory, 'agent.stderr.log'), 'utf8'), 'last diagnostic');
  assert.equal(result.reason, 'sandbox_cleanup_failed');
  const log = (await readFile(join(result.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(log.at(-2).type, 'cleanup_lease_write_failed');
  assert.equal(log.at(-1).type, 'run_ended');
  assert.equal(log.at(-1).reason, result.reason);
  assert.deepEqual(storedLease(out, runId), recovered);
});

test('failed cleanup mirror rename removes temporary files and preserves the SQLite lease', async t => {
  const { guest, running, out, runId } = await pendingDestroy(t);
  const path = join(out, runId, 'execution-lease.json');
  await rm(path);
  await mkdir(path);
  guest.send(M.DESTROY_CONFIRMED, 1n, json({ ...destroyed, used_pages_after: 1 }));
  const result = await running;
  assert.equal(result.reason, 'sandbox_cleanup_failed');
  assert.equal(storedLease(out, runId).state, 'cleanup_pending');
  const log = (await readFile(join(result.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(log.some(event => event.type === 'cleanup_lease_write_failed'), false);
  assert.equal(log.at(-1).type, 'run_ended');
  assert.deepEqual((await readdir(result.directory)).filter(name => name.endsWith('.tmp')), []);
});

test('prepare skips undefined guest variables and preserves explicit HOME', async t => {
  const { executor, connect } = await setup(t);
  const peer = connect();
  const env = { LANG: undefined, LC_ALL: undefined, HOME: '/workspace/custom', TMPDIR: undefined };
  const pending = executor.prepare({ ...spec, env }, t.signal);
  const guest = await peer;
  await prepare(guest, 1n, { env: ['HOME=/workspace/custom'] });
  const { handle } = await pending;
  await Promise.all([executor.destroy(handle), destroy(guest)]);
});
