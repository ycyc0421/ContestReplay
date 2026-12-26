import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  VXCR_MSG_TYPE as M, VexelOsExecutor, decodeInputFilePutPayload, encodeVxCrFrameAck,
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
    assert.equal((await executor.collect(handle, t.signal)).telemetry.cpu.guest_oncpu_cycles.status, 'unavailable_crash');
    await assert.rejects(executor.destroy(handle));
  });
}
