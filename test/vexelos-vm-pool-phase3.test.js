import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { waitForBroker } from '../dist/executor/vexelos-vm-pool.js';
import { Socket, createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  VexelVmPool, VXCR_MSG_TYPE as M, decodeInputFilePutPayload, environmentAntiMixingKey,
  selectExecutor, connectVxCrUnixSocket, SandboxCleanupError, encodeInputFilePutPayload,
} from '../dist/executor/index.js';
import { makePlan, verifyJob } from '../dist/plan.js';
import { Guest, helloAck, json } from './vxcr-guest.js';

const sha = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const spec = {
  run_id: 'a', harness: 'broker-fd', harness_version: '1', image_or_rootfs: sha('root'),
  pdf_path: 'examples/demo/problems.pdf', protocol_fingerprint: 'c'.repeat(64),
  resource_limits: { memory: '128m', cpus: '1', pids: 64, workspace: '32m' },
};
const ok = json({ confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: 0 });

async function fixture(t, overrides = {}, extensions = {}) {
  const dir = await mkdtemp('/tmp/cr-test-');
  const kernel_path = join(dir, 'kernel');
  const rootfs_path = join(dir, 'root');
  await writeFile(kernel_path, 'kernel');
  await writeFile(rootfs_path, 'root');
  const config = {
    backend: 'vexelos-vm', kernel_sha: sha('kernel'), rootfs_sha: sha('root'),
    backend_version: 'M3', harness_version: '1', bin_path: '/bin/agent', rpc_timeout_ms: 1500,
    managed: { kernel_path, rootfs_path, kernel_cmdline: 'quiet', direct_boot_broker: true, shutdown_grace_ms: 50 },
    ...overrides,
  };
  const boots = [];
  const driver = ({ socketPath, directory, args }) => {
    const server = createServer();
    const child = spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"]);
    const guest = (async () => {
      const [socket] = await once(server, 'connection');
      const guest = new Guest(socket);
      await guest.read(M.HELLO_REQ, 0n);
      // Preserve the original uint64 boot token without a JSON number round trip.
      const fields = JSON.stringify({ max_concurrent_sessions: 4, ...extensions });
      const body = helloAck.toString().replace('"max_concurrent_sessions":4', fields.slice(1, -1));
      guest.send(M.HELLO_ACK, 0n, Buffer.from(body));
      return guest;
    })();
    boots.push({ directory, args, guest, child, server });
    server.listen(socketPath);
    child.once('close', () => server.close());
    return child;
  };
  const pool = new VexelVmPool(config, driver);
  t.after(async () => {
    await pool.close();
    await rm(dir, { recursive: true, force: true });
    for (const { directory, child } of boots) {
      assert.equal(existsSync(directory), false);
      assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    }
  });
  async function peer(index = 0) {
    while (!boots[index]) await delay(5, undefined, { signal: t.signal });
    return boots[index].guest;
  }
  return { pool, config, driver, boots, peer };
}

async function allocate(guest, id = 1n) {
  const request = JSON.parse(await guest.read(M.SESSION_PREPARE, 0n));
  guest.send(M.SESSION_PREPARE, id, json({ ok: true, session_domain_id: Number(id), wt_id: 1,
    ...(request.workspace_exec !== undefined ? { workspace_exec: request.workspace_exec } : {}) }));
  const file = decodeInputFilePutPayload(await guest.read(M.INPUT_FILE_PUT, id));
  guest.send(M.INPUT_FILE_PUT_ACK, id, json({ ok: true, bytes: file.data.length }));
  return request;
}

async function finish(pool, guest, handle) {
  const pending = pool.destroy(handle);
  const id = BigInt(handle.session_domain_id);
  await guest.read(M.SESSION_DESTROY, id);
  guest.send(M.DESTROY_CONFIRMED, id, ok);
  assert.equal((await pending).confirmed, true);
}

test('managed VM hashes every boot source before spawn and locks workspace policy in plans', async t => {
  const { config, driver, boots } = await fixture(t);
  const { kernel_path, rootfs_path } = config.managed;
  for (const change of [
    { kernel_sha: sha('wrong') },
    { managed: { iso_path: rootfs_path, rootfs_path } },
    { managed: { kernel_path, rootfs_path: kernel_path } },
  ]) {
    const pool = new VexelVmPool({ ...config, ...change }, driver);
    await assert.rejects(pool.prepare(spec, t.signal), /SHA-256 mismatch/);
    await pool.close();
  }
  assert.equal(boots.length, 0);
  const plan = await makePlan({
    schema_version: 1, execution: { ...config, workspace_exec: true },
    agents: ['agent.json'], contests: ['contest.json'],
  }, 'examples/demo', () => assert.fail());
  const job = plan.jobs[0];
  await verifyJob(plan, job);
  await assert.rejects(verifyJob(plan, { ...job, execution: { ...job.execution, workspace_exec: false } }), /changed/);
  const selected = selectExecutor(job.execution);
  assert.ok(selected instanceof VexelVmPool);
  await selected.close();
});

test('dedicated VM stages direct boot, reaps stubborn children and isolates workspace fingerprints', { timeout: 5000 }, async t => {
  const { pool, config, driver, boots, peer } = await fixture(t, {}, { workspace_exec_supported: true });
  const other = new VexelVmPool({ ...config, workspace_exec: true }, driver);
  t.after(() => other.close());
  const fingerprints = [];
  for (const [index, executor] of [pool, other].entries()) {
    const pending = executor.prepare(spec, t.signal);
    const guest = await peer(index);
    const request = await allocate(guest);
    assert.equal(request.workspace_exec, index ? true : undefined);
    const { handle, fingerprint } = await pending;
    fingerprints.push(fingerprint);
    const { child, directory, args } = boots[index];
    assert.ok(args.includes('quiet init=/bin/vexel_brokerd.elf'));
    if (!child.stdout.readableLength) await once(child.stdout, 'readable');
    await finish(executor, guest, handle);
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(existsSync(directory), false);
  }
  assert.notEqual(fingerprints[0].fingerprint_sha256, fingerprints[1].fingerprint_sha256);
  assert.notDeepEqual(...fingerprints.map(environmentAntiMixingKey));
});

test('shared VM caps concurrent leases, propagates fatal faults and rebuilds for waiting runs', { timeout: 5000 }, async t => {
  const { pool, boots, peer } = await fixture(t, { topology: 'shared_vm_multi_domain' }, { max_sessions: 2 });
  const first = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const a = await first;
  const second = pool.prepare({ ...spec, run_id: 'b' }, t.signal);
  await allocate(guest, 2n);
  const b = await second;
  const third = pool.prepare({ ...spec, run_id: 'c' }, t.signal);
  await delay(25);
  assert.equal(boots.length, 1);
  assert.equal(guest.pending.length + guest.stream.readableLength, 0);
  guest.stream.destroy();
  const rebuilt = await peer(1);
  assert.equal(existsSync(boots[0].directory), false);
  for (const { handle } of [a, b]) {
    assert.equal((await pool.collect(handle, t.signal)).fault_reason, 'sandbox_exited');
    await pool.destroy(handle);
  }
  await allocate(rebuilt);
  await finish(pool, rebuilt, (await third).handle);
  await pool.close();
  assert.equal(existsSync(boots[1].directory), false);
});

test('v1 defaults and v1.1 reject unsupported exec, quota and files before allocation', { timeout: 5000 }, async t => {
  const { pool, peer, config } = await fixture(t, { workspace_exec: true });
  await assert.rejects(pool.prepare(spec, t.signal), /workspace_exec_supported/);
  assert.equal((await peer()).pending.length, 0);
  const path = join(config.managed.rootfs_path, '..', 'hello.sock');
  const server = createServer().listen(path);
  t.after(() => server.close());
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const host = await connectVxCrUnixSocket(path);
  const guest = new Guest((await connected)[0]);
  const hello = host.hello();
  await guest.read(M.HELLO_REQ, 0n);
  guest.send(M.HELLO_ACK, 0n, helloAck);
  const limits = await hello;
  assert.equal(limits.min_session_quota_pages, 16);
  await assert.rejects(host.prepareSession({ session_quota_pages: 15 }), /min_session_quota_pages/);
  assert.deepEqual([limits.max_session_quota_pages, limits.max_sessions, limits.max_input_files,
    limits.max_input_path_bytes, limits.workspace_exec_supported], [32768, 4, 16, 90, false]);
  await assert.rejects(host.prepareSession({ workspace_exec: true }), /workspace_exec_supported/);
  await assert.rejects(host.prepareSession({ session_quota_pages: 32769 }), /max_session_quota_pages/);
  host.close();
  guest.stream.destroy();
  for (const extension of [{ max_input_files: 1 }, { max_input_path_bytes: 8 }]) {
    const fixture2 = await fixture(t, {}, extension);
    await assert.rejects(fixture2.pool.prepare({ ...spec, attachments: [{ name: 'x', bytes: Buffer.alloc(1) }] }, t.signal),
      /max_input_files|INPUT_FILE_PUT relative path/);
  }
});

test('abort during boot reaps the child and removes staged images', { timeout: 5000 }, async t => {
  const { config } = await fixture(t);
  const controller = new AbortController();
  let child, dir;
  const pool = new VexelVmPool(config, ({ directory }) => {
    dir = directory;
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    setImmediate(() => controller.abort());
    return child;
  });
  await assert.rejects(pool.prepare(spec, controller.signal), { name: 'AbortError' });
  assert.ok(child.signalCode);
  assert.equal(existsSync(dir), false);
  await pool.close();
});

test('shared VM reuses one handshake, drops cancelled waiters and expires when idle', { timeout: 5000 }, async t => {
  const { config, boots, peer, driver } = await fixture(t, { topology: 'shared_vm_multi_domain' }, { max_sessions: 1 });
  const pool = new VexelVmPool({ ...config, managed: { ...config.managed, idle_timeout_ms: 100 } }, driver);
  const pending = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const first = await pending;
  const controller = new AbortController();
  const waiting = pool.prepare({ ...spec, run_id: 'waiting' }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await finish(pool, guest, first.handle);
  const second = pool.prepare({ ...spec, run_id: 'second' }, t.signal);
  await allocate(guest, 2n);
  await finish(pool, guest, (await second).handle);
  assert.equal(boots.length, 1);
  while (existsSync(boots[0].directory)) await delay(10, undefined, { signal: t.signal });
  await pool.close();
});

test('child death faults a live shared domain even with the test UDS still connected', { timeout: 5000 }, async t => {
  const { pool, peer, boots } = await fixture(t, { topology: 'shared_vm_multi_domain' });
  const pending = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const { handle } = await pending;
  boots[0].child.kill('SIGKILL');
  await once(boots[0].child, 'close');
  assert.equal((await pool.collect(handle, t.signal)).fault_reason, 'sandbox_exited');
  await pool.destroy(handle);
  assert.equal(existsSync(boots[0].directory), false);
});

test('cancelling an immediately available slot preserves a running sibling', { timeout: 5000 }, async t => {
  const { pool, peer, boots } = await fixture(t, { topology: 'shared_vm_multi_domain' }, { max_sessions: 2 });
  const first = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const { handle } = await first;
  const controller = new AbortController();
  const aborted = pool.prepare({ ...spec, run_id: 'cancelled' }, controller.signal);
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal((await pool.collect(handle, t.signal)).fault_reason, undefined);
  const next = pool.prepare({ ...spec, run_id: 'next' }, t.signal);
  await allocate(guest, 2n);
  await finish(pool, guest, (await next).handle);
  await finish(pool, guest, handle);
  assert.equal(boots.length, 1);
});

test('failed input staging retains confirmed cleanup for lease recovery', { timeout: 5000 }, async t => {
  const { pool, peer } = await fixture(t);
  let lease;
  const pending = pool.prepare({ ...spec, on_allocated: handle => { lease = handle; } }, t.signal);
  const guest = await peer();
  await guest.read(M.SESSION_PREPARE, 0n);
  guest.send(M.SESSION_PREPARE, 1n, json({ ok: true, session_domain_id: 1, wt_id: 1 }));
  await guest.read(M.INPUT_FILE_PUT, 1n);
  guest.send(M.INPUT_FILE_PUT_ACK, 1n, json({ ok: false, error: 'input rejected' }));
  await guest.read(M.SESSION_DESTROY, 1n);
  guest.send(M.DESTROY_CONFIRMED, 1n, ok);
  await assert.rejects(pending, /input rejected/);
  assert.equal((await pool.destroy(lease)).confirmed, true);
  const recovered = await pool.reconcile({ mode: 'workspace', run_ids: [lease.run_id], handles: [lease] }, t.signal);
  assert.equal(recovered.results[0].cleaned, true);
});

test('failed spawn without a PID releases staged files', { timeout: 5000 }, async t => {
  const { config } = await fixture(t);
  let dir;
  const pool = new VexelVmPool(config, ({ directory }) => {
    dir = directory;
    return spawn(join(directory, 'missing-qemu'));
  });
  await assert.rejects(pool.prepare(spec, t.signal));
  await pool.close();
  assert.equal(existsSync(dir), false);
});

test('v1.1 negotiates 256 MiB, eight slots and 17 inputs with a longer UTF-8 path', { timeout: 5000 }, async t => {
  const { pool, peer } = await fixture(t, { topology: 'shared_vm_multi_domain', session_memory: '256m' }, {
    max_session_quota_pages: 65536, max_concurrent_sessions: 8, max_input_files: 17, max_input_path_bytes: 96,
  });
  assert.equal((await pool.describe()).capabilities.max_concurrent_sessions, 8);
  const guest = await peer();
  const attachments = Array.from({ length: 16 }, (_, i) => ({
    name: i === 0 ? '题'.repeat(28) : String(i), bytes: Buffer.from([i]),
  }));
  const pending = pool.prepare({
    ...spec, attachments, resource_limits: { ...spec.resource_limits, memory: '256m' },
  }, t.signal);
  assert.equal((await allocate(guest)).session_quota_pages, 65536);
  for (const { name, bytes } of attachments) {
    const payload = await guest.read(M.INPUT_FILE_PUT, 1n);
    const file = decodeInputFilePutPayload(payload, 96);
    assert.equal(file.relPath, 'attachments/' + name);
    assert.deepEqual(file.data, bytes);
    guest.send(M.INPUT_FILE_PUT_ACK, 1n, json({ ok: true, bytes: bytes.length }));
  }
  const { handle, fingerprint } = await pending;
  assert.equal(fingerprint.resource_limits.session_memory, '256m');
  await finish(pool, guest, handle);
});

test('M2-C quota floor, conflicting slot counts and malformed guest limits fail closed', { timeout: 5000 }, async t => {
  const { pool, peer } = await fixture(t, { topology: 'shared_vm_multi_domain' }, {
    min_session_quota_pages: 32, max_session_quota_pages: 32768, max_concurrent_sessions: 4, max_sessions: 8,
  });
  assert.equal((await pool.describe()).capabilities.max_concurrent_sessions, 4);
  const guest = await peer();
  const before = guest.stream.bytesRead;
  await assert.rejects(pool.prepare({
    ...spec, resource_limits: { ...spec.resource_limits, session_memory: '64k' },
  }, t.signal), /min_session_quota_pages/);
  assert.equal(guest.stream.bytesRead, before);
  for (const invalid of [
    { min_session_quota_pages: 33, max_session_quota_pages: 32 },
    { max_input_path_bytes: 65536 },
  ]) {
    const bad = await fixture(t, {}, invalid);
    await assert.rejects(bad.pool.describe(), /Invalid HELLO_ACK|65535/);
    assert.equal(existsSync(bad.boots[0].directory), false);
  }
});

test('INPUT_FILE_PUT path limits preserve v1 defaults and uint16 length encoding', () => {
  const longest = 'a'.repeat(65535);
  const data = Buffer.from('x');
  assert.throws(() => encodeInputFilePutPayload(longest, data), /relative path/);
  const wire = encodeInputFilePutPayload(longest, data, 0o444, 65535);
  assert.equal(decodeInputFilePutPayload(wire, 65535).relPath, longest);
  assert.throws(() => encodeInputFilePutPayload('a', data, 0o444, 65536), /relative path/);
  assert.throws(() => encodeInputFilePutPayload(longest + 'x', data, 0o444, 65535), /relative path/);
});

test('ISO boots select default or configured OVMF firmware without extra drive options', { timeout: 5000 }, async t => {
  const { config, boots, driver } = await fixture(t);
  const { kernel_path, rootfs_path } = config.managed;
  for (const ovmf_code_path of [undefined, '/opt/firmware,local/OVMF.fd']) {
    const pool = new VexelVmPool({
      ...config, managed: { iso_path: kernel_path, rootfs_path, ovmf_code_path },
    }, driver);
    await pool.describe();
    const expected = ovmf_code_path ? '/opt/firmware,,local/OVMF.fd' : '/usr/share/OVMF/OVMF_CODE_4M.fd';
    assert.ok(boots.at(-1).args.includes('if=pflash,unit=0,format=raw,file=' + expected + ',readonly=on'));
    await pool.close();
  }
});

test('concurrent destroy shares the RPC and waits through dedicated VM stop', { timeout: 5000 }, async t => {
  const { pool, peer, boots } = await fixture(t);
  const pending = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const { handle } = await pending;
  const [vm] = pool.machines;
  const stopping = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const stop = vm.stop.bind(vm);
  const tracked = t.mock.method(vm, 'stop', async () => {
    stopping.resolve();
    await proceed.promise;
    await stop();
  });
  const first = pool.destroy(handle);
  try {
    assert.equal(pool.destroy({ ...handle }), first);
    await guest.read(M.SESSION_DESTROY, 1n);
    guest.send(M.DESTROY_CONFIRMED, 1n, ok);
    await stopping.promise;
    assert.equal(pool.destroy(handle), first);
    assert.equal(existsSync(boots[0].directory), true);
  } finally {
    proceed.resolve();
  }
  const result = await first;
  assert.equal(existsSync(boots[0].directory), false);
  assert.deepEqual(await pool.destroy(handle), result);
  assert.equal(tracked.mock.callCount(), 1);
});

test('failed stop after ambiguous staging preserves SandboxCleanupError and uncertain lease', { timeout: 5000 }, async t => {
  const { config, driver, peer } = await fixture(t);
  const pool = new VexelVmPool(config, driver);
  let lease;
  const pending = pool.prepare({ ...spec, on_allocated: handle => { lease = handle; } }, t.signal);
  const guest = await peer();
  const [vm] = pool.machines;
  const stop = vm.stop.bind(vm);
  const cause = new Error('unconfirmed VM stop');
  t.mock.method(vm, 'stop', async () => {
    await stop();
    throw cause;
  });
  await guest.read(M.SESSION_PREPARE, 0n);
  guest.send(M.SESSION_PREPARE, 1n, json({ ok: true, session_domain_id: 1, wt_id: 1 }));
  await guest.read(M.INPUT_FILE_PUT, 1n);
  guest.stream.destroy();
  await assert.rejects(pending, error => error instanceof SandboxCleanupError && error.cause === cause);
  const recovered = await pool.reconcile({ mode: 'workspace', run_ids: [lease.run_id], handles: [lease] }, t.signal);
  assert.equal(recovered.results[0].status, 'uncertain');
  await assert.rejects(pool.prepare({ ...spec, run_id: 'next' }, t.signal), SandboxCleanupError);
  await assert.rejects(pool.close(), SandboxCleanupError);
});

test('forConfig normalizes omitted defaults and evicts the same key on close', async t => {
  const { config } = await fixture(t);
  const first = VexelVmPool.forConfig(config);
  assert.equal(VexelVmPool.forConfig(first.config), first);
  await first.close();
  const next = VexelVmPool.forConfig(config);
  assert.notEqual(next, first);
  assert.equal(VexelVmPool.forConfig(first.config), next);
  await next.close();
});

test('destroy retries preserve failed stop confirmation and release the slot only once', { timeout: 5000 }, async t => {
  const { config, driver, peer } = await fixture(t);
  const pool = new VexelVmPool(config, driver);
  const pending = pool.prepare(spec, t.signal);
  const guest = await peer();
  await allocate(guest);
  const { handle } = await pending;
  const [vm] = pool.machines;
  const stop = vm.stop.bind(vm);
  const cause = new Error('stop failed');
  t.mock.method(vm, 'stop', async () => {
    await stop();
    throw cause;
  });
  const first = pool.destroy(handle);
  await guest.read(M.SESSION_DESTROY, 1n);
  guest.send(M.DESTROY_CONFIRMED, 1n, ok);
  const failed = error => error instanceof SandboxCleanupError && error.cause === cause;
  await assert.rejects(first, failed);
  await assert.rejects(pool.destroy({ ...handle }), failed);
  assert.equal(vm.users, 0);
  await assert.rejects(pool.close(), failed);
});

test('eight dedicated VMs across pools share one pair of process listeners', { timeout: 10000 }, async t => {
  const counts = () => ['exit', 'beforeExit'].map(event => process.listenerCount(event));
  const baseline = counts();
  const pools = [await fixture(t), await fixture(t)];
  await Promise.all(pools.flatMap(({ pool, peer }) => Array.from({ length: 4 }, async (_, index) => {
    const pending = pool.prepare({ ...spec, run_id: String(index) }, t.signal);
    await allocate(await peer(index));
    await pending;
  })));
  assert.deepEqual(counts(), baseline.map(n => n + 1));
  await pools[0].pool.close();
  assert.deepEqual(counts(), baseline.map(n => n + 1));
  await pools[1].pool.close();
  assert.deepEqual(counts(), baseline);
});

test('direct boot handles stdin errors and releases both streams', async t => {
  const stdin = new Socket();
  const stdout = new Socket();
  t.after(() => {
    stdin.destroy();
    stdout.destroy();
  });
  const input = t.mock.method(stdin, 'unref');
  const output = t.mock.method(stdout, 'unref');
  const ready = waitForBroker({ stdin, stdout }, { managed: {} }, t.signal);
  stdout.emit('data', Buffer.from('[vexel_brokerd] READY'));
  await ready;
  assert.equal(input.mock.callCount(), 1);
  assert.equal(output.mock.callCount(), 1);
  stdin.emit('error', new Error('closed pipe'));
  assert.ok(stdin.destroyed);
});

test('async driver returning a closed child releases both directories', { timeout: 3000 }, async t => {
  const { config } = await fixture(t);
  let paths;
  const pool = new VexelVmPool(config, async ({ directory, socketPath }) => {
    paths = [directory, join(socketPath, '..')];
    const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await once(child, 'close');
    return child;
  }, { waitForBroker: true });
  await assert.rejects(pool.describe(t.signal), /VM exited/);
  await pool.close();
  for (const path of paths) assert.equal(existsSync(path), false);
});
