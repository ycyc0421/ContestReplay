import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test } from 'node:test';
import { loadInputs } from '../dist/config.js';
import {
  VXCR_MSG_TYPE as M, VxCrTransport, VxCrProtocolError, VxCrRequestError, attachHostBroker, connectVxCrUnixSocket,
  crc32Ieee, decodeInputFilePutPayload, decodeVxCrFrame, encodeBrokerFrame, encodeVxCrFrame,
  encodeVxCrFrameAck, projectVexelReceiptSnapshotToTelemetry, telemetryProjectionV1Schema,
} from '../dist/executor/index.js';

const boot = 0xfedcba9876543210n;
const hex = boot.toString(16);
const clock_khz = 2_000_000;
const json = body => Buffer.from(JSON.stringify(body));
const helloAck = Buffer.from(`{"v":1,"boot_id":"${hex}","boot_id_u64":${boot},"abi_profile":"vexelos-x86_64-musl-abi-v1","clock_khz":2000000,"clock_calibrated":true,"max_concurrent_sessions":4,"capabilities":["multi_session_shared_host","execution_receipt_v1","domain_cpu_stats_v1","reconcile_after_restart","broker_fd_v1"]}`);

// Read one physical frame at a time, independently enforcing the host's stop-and-wait sequencing.
class Guest {
  seq = 1n;
  expected = 1n;
  pending = Buffer.alloc(0);
  sentAcks = 0;
  receivedAcks = 0;

  constructor(stream) {
    this.stream = stream;
    this.chunks = stream[Symbol.asyncIterator]();
  }

  async read(type, id, flags = 0) {
    while (this.pending.length < 40 || this.pending.length < 44 + this.pending.readUInt32LE(12)) {
      const { value, done } = await this.chunks.next();
      assert.equal(done, false, 'unexpected host EOF');
      this.pending = Buffer.concat([this.pending, value]);
    }
    const { header, payload, frameLength } = decodeVxCrFrame(this.pending);
    this.pending = this.pending.subarray(frameLength);
    assert.equal(header.seq, this.expected++);
    assert.equal(header.boot_id, type === M.HELLO_REQ ? 0n : boot);
    assert.equal(header.msg_type, type);
    assert.equal(header.session_domain_id, id);
    assert.equal(header.flags, flags);
    return payload;
  }

  frame(msg_type, session_domain_id, payload, flags = 0, overrides = {}) {
    return encodeVxCrFrame({ msg_type, session_domain_id, flags, boot_id: boot, seq: this.seq++, ...overrides }, payload);
  }

  send(type, id, payload, flags) {
    this.stream.write(this.frame(type, id, payload, flags));
  }

  ack() {
    this.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: this.seq++, ack_seq: this.expected - 1n }));
    this.sentAcks++;
  }

  async ipc(id, body) {
    const bytes = encodeBrokerFrame(body);
    if (bytes.length <= 65536) return this.send(M.BROKER_IPC_MSG, id, bytes);
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      const end = offset + 65536;
      this.send(M.BROKER_IPC_MSG, id, bytes.subarray(offset, end), end >= bytes.length ? 7 : 3);
      const ack = await this.read(M.FRAME_ACK, 0n);
      assert.equal(ack.readBigUInt64LE(), this.seq - 1n);
      this.receivedAcks++;
    }
  }

  async response(id) {
    const bytes = await this.read(M.BROKER_IPC_MSG, id);
    assert.equal(bytes.readUInt32LE() + 4, bytes.length);
    return JSON.parse(bytes.subarray(4));
  }

  snapshot(id, abort, orphans = 0) {
    const raw = Buffer.alloc(196);
    raw.writeBigUInt64LE(id);
    raw.writeBigInt64LE(abort ? -1n : 0n, 16);
    raw.writeUInt32LE(abort ? 2 : 32, 24);
    raw.writeUInt32LE(1, 56);
    raw.writeUInt32LE(orphans, 60);
    raw.writeUInt32LE(1, 72);
    raw.writeBigUInt64LE(4000n, 80);
    raw.writeUInt32LE(1, 128);
    raw.writeUInt32LE(10, 144);
    raw.writeUInt32LE(20, 156);
    raw.writeUInt32LE(clock_khz, 192);
    this.send(M.RECEIPT_SNAPSHOT, id, raw);
  }

  receipt(id, abort = false) {
    this.snapshot(id, abort);
    if (abort) {
      this.send(M.SESSION_CANCEL_ACK, id, json({ ok: true, aborted: true, session_domain_id: Number(id), orphans_reaped: 0 }));
    } else {
      this.send(M.SESSION_EXITED, id, json({
        session_domain_id: Number(id), exit_code: 0, flags: 32, oom_scope: 'none', clock_khz, orphans_reaped: 0, sec_denies: 1,
      }));
    }
  }
}

async function setup(t, uds = false, options = {}) {
  let host, peer;
  if (uds) {
    const directory = await mkdtemp('.vxcr-');
    const path = join(directory, 'cr_mux.sock');
    const server = createServer();
    t.after(async () => {
      server.close();
      await rm(directory, { recursive: true, force: true });
    });
    const connection = once(server, 'connection');
    const connecting = connectVxCrUnixSocket(path, { retryIntervalMs: 5 });
    server.listen(path);
    host = await connecting;
    [peer] = await connection;
  } else {
    const [stream, other] = duplexPair();
    host = new VxCrTransport(stream, options);
    peer = other;
  }
  t.after(() => {
    host.close();
    peer.destroy();
  });
  const guest = new Guest(peer);
  const hello = host.hello();
  assert.equal((await guest.read(M.HELLO_REQ, 0n)).toString(), '{"v":1,"client":"vexel-m1-e2e"}');
  const wire = guest.frame(M.HELLO_ACK, 0n, helloAck);
  peer.write(wire.subarray(0, 17));
  peer.write(wire.subarray(17));
  assert.equal((await hello).boot_id_u64, boot);
  assert.equal(host.bootId, boot);
  return { host, guest };
}

async function prepare(host, guest, id) {
  const bin_path = '/usr/bin/cr_mock_agent';
  const config = {
    run_id: 'run-' + id, session_quota_pages: 4096, tool_quota_pages: 3072, cpu_weight: 200,
    bin_path, argv: [bin_path, '--mode', 'contest', '--problem-id', '1', '--large-submit', '100000'],
  };
  const preparing = host.prepareSession(config);
  assert.deepEqual(JSON.parse(await guest.read(M.SESSION_PREPARE, 0n)), config);
  guest.send(M.SESSION_PREPARE, id, json({ ok: true, session_domain_id: Number(id), wt_id: 1 }));
  assert.equal((await preparing).session_domain_id, id);
}

async function start(host, guest, id) {
  const starting = host.startSession(id);
  assert.equal((await guest.read(M.SESSION_START, id)).toString(), '{}');
  guest.send(M.SESSION_STARTED, id, json({ ok: true, session_domain_id: Number(id), pid: 42 }));
  assert.equal((await starting).pid, 42);
}

async function broker(t, bridge, id) {
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const sources = [];
  const handle = attachHostBroker(bridge.brokerStream, {
    inputs: {
      ...inputs,
      contest: { ...inputs.contest, judge: { kind: 'codeforces', contest_id: 1, handle: 'mock', languages: { cpp: '54' } } },
    },
    runId: 'run-' + id, signal: t.signal, event() {},
    infer: async req => {
      assert.deepEqual(req.messages, [{ role: 'user', content: 'solve offline contest' }]);
      return { model: inputs.profile.model, text: '42', finish_reason: 'stop' };
    },
    programJudge: {
      kind: 'codeforces', settlementMs: 5000,
      async submit(problem, language, source) {
        sources.push({ problem, language, source });
        return 'remote-1';
      },
      async verdicts(ids) {
        return new Map(ids.map(remote_submission_id => [remote_submission_id, {
          remote_submission_id, verdict: 'accepted', raw_verdict: 'OK', score: 100, max_score: 100, final: true,
        }]));
      },
    },
  });
  t.after(() => handle.close());
  return { handle, sources };
}

async function request(guest, id, seq, op, params) {
  const number = seq === 1 ? 1 : seq - 1;
  const req_id = 'req-' + number;
  await guest.ipc(id, { v: 1, kind: 'req', req_id, seq, op, params });
  const response = await guest.response(id);
  assert.equal(response.req_id, req_id);
  assert.equal(response.op, op);
  assert.equal(response.seq, number);
  assert.equal(response.ok, true, JSON.stringify(response.error));
  return response.result;
}

const init = { agent_name: 'cr-mock-agent', agent_version: '1.0.0' };

for (const uds of [false, true]) {
  test('M1 mock agent with real host broker over ' + (uds ? 'Unix socket' : 'Duplex'), { timeout: 8000 }, async t => {
    const { host, guest } = await setup(t, uds);
    const id = 42n;
    await prepare(host, guest, id);
    const problem = Buffer.from('E2E1_SECRET_FREE_PROBLEM_ALPHA');
    const smallPut = host.putInputFile(id, 'problem.txt', problem);
    assert.deepEqual(decodeInputFilePutPayload(await guest.read(M.INPUT_FILE_PUT, id)), {
      relPath: 'problem.txt', mode: 0o644, data: problem,
    });
    guest.send(M.INPUT_FILE_PUT_ACK, id, json({ ok: true, bytes: problem.length }));
    await smallPut;
    const input = Buffer.alloc(86000);
    for (let i = 0; i < input.length; i++) input[i] = (i * 31 + 7) & 0xff;
    const put = host.putInputFile(id, 'large_input.bin', input);
    const first = await guest.read(M.INPUT_FILE_PUT, id, 3);
    assert.equal(first.length, 65536);
    guest.ack();
    const last = await guest.read(M.INPUT_FILE_PUT, id, 7);
    guest.ack();
    assert.deepEqual(decodeInputFilePutPayload(Buffer.concat([first, last])), {
      relPath: 'large_input.bin', mode: 0o644, data: input,
    });
    guest.send(M.INPUT_FILE_PUT_ACK, id, json({ ok: true, bytes: input.length }));
    await put;
    const bridge = host.openSessionBridge(id, { m1MockAgent: true });
    const { handle, sources } = await broker(t, bridge, id);
    await start(host, guest, id);
    guest.send(M.STDOUT_CHUNK, id, Buffer.from(`CONTEST_STDOUT_TAG=${problem}\n`));
    guest.send(M.STDERR_CHUNK, id, Buffer.from('CONTEST_STDERR_TAG=1\n'));
    assert.equal((await request(guest, id, 1, 'session.init', init)).run_id, 'run-42');
    await guest.ipc(id, { v: 1, kind: 'evt', seq: 2, op: 'diag.event', params: {
      level: 'info', tag: 'mock-agent', message: 'inputs_verified', fields: { problem_bytes: problem.length, large_input_bytes: input.length },
    } });
    const infer = await request(guest, id, 3, 'model.infer', { prompt: 'solve offline contest', max_tokens: 128 });
    assert.equal(infer.text, '42');
    const prefix = 'int main(){return 0;} // ';
    const source = prefix + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(4000).slice(prefix.length, 100000);
    const submit = await request(guest, id, 4, 'judge.submit', {
      idempotency_key: 'sub-1', problem_id: '1', language: 'cpp', source,
    });
    assert.deepEqual(sources, [{ problem: '1', language: 'cpp', source }]);
    const status = await request(guest, id, 5, 'judge.status', { submission_id: 'sub-1' });
    assert.equal(status.submission_id, submit.submission_id);
    await request(guest, id, 6, 'contest.finish', { summary: 'completed_cleanly' });
    assert.equal((await handle.terminal).status, 'completed');
    assert.equal(handle.stats().guest_diag_event_count, 1);
    assert.equal(guest.sentAcks, 2);
    assert.equal(guest.receivedAcks, 2);
    const ended = once(bridge.brokerStream, 'end');
    guest.send(M.STDOUT_CHUNK, id, Buffer.from('CONTEST_DONE=1\n'));
    guest.receipt(id);
    assert.equal((await bridge.completion).exit_code, 0);
    await ended;
    assert.equal(bridge.stdout.toString(), `CONTEST_STDOUT_TAG=${problem}\nCONTEST_DONE=1\n`);
    assert.equal(bridge.stderr.toString(), 'CONTEST_STDERR_TAG=1\n');
    const telemetry = telemetryProjectionV1Schema.parse(projectVexelReceiptSnapshotToTelemetry({
      snapshot: bridge.receiptSnapshot, topology: 'shared_vm_multi_domain', run_id: 'run-42', sandbox_instance_id: hex,
    }));
    assert.equal(telemetry.resources.session_peak_pages.value, 20);
    assert.equal(telemetry.resources.tool_peak_pages.value, 10);
    assert.equal(telemetry.cpu.domain_run_ns.value, 2000);
    const query = host.querySession(id);
    assert.equal((await guest.read(M.SESSION_QUERY, id)).toString(), '{}');
    guest.send(M.QUERY_ACK, id, json({
      state: 'stopped', boot_id: hex, session_domain_id: 42, exit_code: 0, flags: 32, oom_scope: 'none',
    }));
    assert.equal((await query).state, 'stopped');
    const destroy = host.destroySession(id);
    assert.equal((await guest.read(M.SESSION_DESTROY, id)).toString(), '{}');
    guest.send(M.DESTROY_CONFIRMED, id, json({
      confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: 0,
    }));
    assert.equal((await destroy).used_pages_after, 0);
    assert.equal(host.faulted, false);
  });
}

test('shared VM isolates concurrent brokers and cancel receipt without SESSION_EXITED', { timeout: 5000 }, async t => {
  const { host, guest } = await setup(t);
  const full = host.prepareSession({});
  await guest.read(M.SESSION_PREPARE, 0n);
  guest.send(M.SESSION_PREPARE, 0n, json({ ok: false, error: 'slots_full' }));
  await assert.rejects(full, /slots_full/);
  await prepare(host, guest, 1n);
  await prepare(host, guest, 2n);
  const a = host.openSessionBridge(1n);
  const b = host.openSessionBridge(2n);
  const first = await broker(t, a, 1n);
  const second = await broker(t, b, 2n);
  await start(host, guest, 1n);
  await start(host, guest, 2n);
  assert.equal((await request(guest, 1n, 1, 'session.init', init)).run_id, 'run-1');
  assert.equal((await request(guest, 2n, 1, 'session.init', init)).run_id, 'run-2');
  guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('A'));
  guest.send(M.STDERR_CHUNK, 2n, Buffer.from('B'));
  const ended = once(a.brokerStream, 'end');
  const cancel = host.cancelSession(1n);
  assert.equal((await guest.read(M.SESSION_CANCEL, 1n)).toString(), '{}');
  await guest.ipc(2n, { v: 1, kind: 'evt', seq: 2, op: 'diag.event', params: { level: 'info', tag: 'b', message: 'live' } });
  guest.receipt(1n, true);
  assert.equal((await cancel).aborted, true);
  assert.equal((await a.completion).session_domain_id, 1n);
  await ended;
  assert.equal(a.brokerStream.writableEnded, true);
  assert.equal(b.brokerStream.readableEnded, false);
  await request(guest, 2n, 3, 'contest.finish', {});
  guest.receipt(2n);
  assert.equal((await b.completion).session_domain_id, 2n);
  assert.equal((await second.handle.terminal).status, 'completed');
  assert.equal(first.handle.stats().guest_diag_event_count, 0);
  assert.equal(second.handle.stats().guest_diag_event_count, 1);
  assert.equal(a.receiptSnapshot.receipt.domain_id, 1n);
  assert.equal(b.receiptSnapshot.receipt.domain_id, 2n);
  assert.deepEqual([a.stdout, a.stderr, b.stdout, b.stderr].map(buf => buf.toString()), ['A', '', '', 'B']);
});

test('split and coalesced broker writes preserve boundaries and allow immediate reverse ACKs', { timeout: 5000 }, async t => {
  const { host, guest } = await setup(t);
  const { brokerStream } = host.openSessionBridge(1n);
  const boundary = encodeBrokerFrame({ a: 'x'.repeat(65536 - 12) });
  assert.equal(boundary.length, 65536);
  const big = encodeBrokerFrame({ a: 'x'.repeat(524292 - 12) });
  const small = encodeBrokerFrame({ a: 3 });
  brokerStream.write(boundary.subarray(0, 2));
  brokerStream.write(boundary.subarray(2, 100));
  brokerStream.write(Buffer.concat([boundary.subarray(100), big, small]));
  assert.deepEqual(await guest.read(M.BROKER_IPC_MSG, 1n), boundary);
  const chunks = [await guest.read(M.BROKER_IPC_MSG, 1n, 3)];
  guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('x'), 1);
  const ack = await guest.read(M.FRAME_ACK, 0n);
  assert.equal(ack.readBigUInt64LE(), 2n);
  // The host ACK took the next TX seq, but the guest acknowledges the preceding chunk.
  guest.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq: 3n }));
  for (let i = 1; i <= 8; i++) {
    chunks.push(await guest.read(M.BROKER_IPC_MSG, 1n, i === 8 ? 7 : 3));
    guest.ack();
  }
  assert.deepEqual(Buffer.concat(chunks), big);
  assert.deepEqual(await guest.read(M.BROKER_IPC_MSG, 1n), small);
});

for (const [name, pattern, inject] of [
  ['CRC32', /CRC32/, guest => {
    const raw = guest.frame(M.STDOUT_CHUNK, 1n, Buffer.from('x'));
    raw[40] ^= 1;
    guest.stream.write(raw);
  }],
  ['sequence gap', /seq mismatch/, guest => {
    guest.seq++;
    guest.send(M.STDOUT_CHUNK, 1n, Buffer.alloc(0));
  }],
  ['boot change', /boot_id/, guest => guest.stream.write(guest.frame(M.STDOUT_CHUNK, 1n, Buffer.alloc(0), 0, { boot_id: 7n }))],
  ['zero ACK with valid CRC', /ack_seq/, guest => {
    const raw = encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq: 1n });
    raw.fill(0, 40, 48);
    raw.writeUInt32LE(crc32Ieee(raw.subarray(0, 48)), 48);
    guest.stream.write(raw);
  }],
  ['future ACK', /FRAME_ACK/, guest => guest.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq: 999n }))],
  ['interleaving', /interleaving/, guest => {
    guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('x'), 2);
    guest.send(M.STDERR_CHUNK, 1n, Buffer.from('y'));
  }],
  ['unbound receipt', /Unbound/, guest => guest.snapshot(3n, true)],
  ['ACK timeout', /ACK timeout/, () => {}],
]) {
  test('poisons pending and future work on ' + name, { timeout: 3000 }, async t => {
    const { host, guest } = await setup(t, false, { ackTimeoutMs: name === 'ACK timeout' ? 30 : 1500 });
    const bridge = host.openSessionBridge(1n);
    const fault = once(host, 'fault');
    const pending = Promise.allSettled([
      host.querySession(2n), host.putInputFile(1n, 'input', Buffer.alloc(90000)),
      host.querySession(1n), host.querySession(3n), bridge.completion,
    ]);
    await guest.read(M.SESSION_QUERY, 2n);
    await guest.read(M.INPUT_FILE_PUT, 1n, 3);
    inject(guest, host);
    const [error] = await fault;
    assert.ok(error instanceof VxCrProtocolError);
    assert.match(error.message, pattern);
    for (const result of await pending) assert.equal(result.reason, error);
    assert.equal(host.faulted, true);
    assert.equal(bridge.brokerStream.destroyed, true);
    await assert.rejects(host.querySession(1n), pattern);
  });
}

test('stream errors and zero guest boot ID fail HELLO and destroy the transport', async () => {
  for (const zero of [true, false]) {
    const [stream, peer] = duplexPair();
    const host = new VxCrTransport(stream);
    const guest = new Guest(peer);
    const handshake = host.hello();
    await guest.read(M.HELLO_REQ, 0n);
    if (zero) peer.write(guest.frame(M.HELLO_ACK, 0n, helloAck, 0, { boot_id: 0n }));
    else stream.destroy(new Error('COM2 disconnected'));
    await assert.rejects(handshake, zero ? /boot_id/ : /COM2/);
    assert.ok(stream.destroyed && host.faulted);
    peer.destroy();
  }
});

test('UDS connect retry stops at its deadline when COM2 is absent', async t => {
  const directory = await mkdtemp('.vxcr-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(connectVxCrUnixSocket(join(directory, 'cr_mux.sock'), {
    connectTimeoutMs: 30, retryIntervalMs: 5,
  }), /connect timeout/);
});

test('cancel drops a queued broker reply before the domain can be reused', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  const bridge = host.openSessionBridge(1n);
  const cancel = host.cancelSession(1n);
  await guest.read(M.SESSION_CANCEL, 1n);
  const written = new Promise((resolve, reject) => {
    bridge.brokerStream.write(encodeBrokerFrame({ late: true }), error => error ? reject(error) : resolve());
  });
  guest.receipt(1n, true);
  await Promise.all([cancel, written]);
  const query = host.querySession(2n);
  await guest.read(M.SESSION_QUERY, 2n);
  guest.send(M.QUERY_ACK, 2n, json({ state: 'alive', session_domain_id: 2, boot_id: hex }));
  assert.equal((await query).state, 'alive');
});

async function queryAlive(host, guest, id) {
  const query = host.querySession(id);
  await guest.read(M.SESSION_QUERY, id);
  guest.send(M.QUERY_ACK, id, json({ state: 'alive', session_domain_id: Number(id), boot_id: hex }));
  assert.equal((await query).state, 'alive');
  assert.equal(host.faulted, false);
}

test('Prepared cancellation accepts an unbound receipt only for the pending domain', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  await prepare(host, guest, 1n);
  const cancel = host.cancelSession(1n);
  await guest.read(M.SESSION_CANCEL, 1n);
  guest.receipt(1n, true);
  assert.equal((await cancel).aborted, true);
  await queryAlive(host, guest, 2n);
});

test('autonomous abort completes from the receipt and ends FD 3 without an exit or ACK', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  const bridge = host.openSessionBridge(1n);
  const ended = once(bridge.brokerStream, 'end');
  bridge.brokerStream.resume();
  guest.snapshot(1n, true, 2);
  assert.deepEqual(await bridge.completion, { ok: true, aborted: true, session_domain_id: 1n, orphans_reaped: 2 });
  await ended;
  assert.equal(bridge.brokerStream.writableEnded, true);
  assert.equal(bridge.receiptSnapshot.receipt.flags, 2);
  await queryAlive(host, guest, 2n);
});

test('explicit cancel waits for ACK after the abort receipt', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  const bridge = host.openSessionBridge(1n);
  const cancel = host.cancelSession(1n);
  await guest.read(M.SESSION_CANCEL, 1n);
  guest.snapshot(1n, true);
  await queryAlive(host, guest, 2n);
  assert.equal(bridge.brokerStream.writableEnded, false);
  guest.send(M.SESSION_CANCEL_ACK, 1n, json({ ok: true, session_domain_id: 1, aborted: true, orphans_reaped: 0 }));
  assert.deepEqual(await bridge.completion, await cancel);
});

test('natural exit wins a racing cancel with aborted:false', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  const bridge = host.openSessionBridge(1n);
  const cancel = host.cancelSession(1n);
  await guest.read(M.SESSION_CANCEL, 1n);
  guest.receipt(1n);
  guest.send(M.SESSION_CANCEL_ACK, 1n, json({ ok: true, session_domain_id: 1, aborted: false, orphans_reaped: 0 }));
  assert.equal((await cancel).aborted, false);
  assert.equal((await bridge.completion).exit_code, 0);
  await queryAlive(host, guest, 2n);
});

test('destroy failures preserve the bridge and receipt for retry', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  const bridge = host.openSessionBridge(1n);
  for (const failure of [
    { domain_destroyed: false, error: 'wt_discard_failed' },
    { domain_destroyed: true, error: 'inputs_unlink_failed', used_pages_after: 0 },
  ]) {
    const destroy = host.destroySession(1n);
    await guest.read(M.SESSION_DESTROY, 1n);
    if (!failure.domain_destroyed) guest.snapshot(1n, true);
    guest.send(M.DESTROY_CONFIRMED, 1n, json({ confirmed: false, sandbox_destroyed: false, ...failure }));
    await assert.rejects(destroy, err => err instanceof VxCrRequestError && err.message.includes(failure.error));
    assert.equal(bridge.brokerStream.writableEnded, false);
    assert.equal(bridge.receiptSnapshot.receipt.domain_id, 1n);
    assert.throws(() => host.openSessionBridge(1n), /Duplicate/);
    await queryAlive(host, guest, 2n);
  }
  const retry = host.destroySession(1n);
  await guest.read(M.SESSION_DESTROY, 1n);
  guest.send(M.DESTROY_CONFIRMED, 1n, json({
    confirmed: true, domain_destroyed: true, sandbox_destroyed: false, used_pages_after: 0,
  }));
  assert.deepEqual(await bridge.completion, await retry);
});

for (const [name, payload, pattern] of [
  ['length', Buffer.alloc(5), /length/],
  ['UTF-8', Buffer.from([1, 0, 0, 0, 255]), /UTF-8/],
  ['JSON', Buffer.from([1, 0, 0, 0, 123]), /JSON/],
  ['mock parameters', encodeBrokerFrame({ op: 'model.infer', params: {} }), /prompt/],
]) {
  test('invalid inner ' + name + ' fails only its bridge', { timeout: 3000 }, async t => {
    const { host, guest } = await setup(t);
    const bad = host.openSessionBridge(1n, { m1MockAgent: true });
    const good = host.openSessionBridge(2n);
    const failed = once(bad.brokerStream, 'error');
    guest.send(M.BROKER_IPC_MSG, 1n, payload);
    await assert.rejects(bad.completion, pattern);
    await failed;
    assert.equal(bad.brokerStream.destroyed, true);
    // Late bytes and the terminal receipt still belong to the failed domain.
    guest.send(M.STDOUT_CHUNK, 1n, Buffer.from('late'));
    guest.snapshot(1n, true);
    guest.send(M.STDOUT_CHUNK, 2n, Buffer.from('healthy'));
    guest.receipt(2n);
    assert.equal((await good.completion).exit_code, 0);
    assert.equal(good.stdout.toString(), 'healthy');
    assert.equal(bad.receiptSnapshot.receipt.domain_id, 1n);
    assert.equal(host.faulted, false);
  });
}

test('oversize PUT including path and header rejects before writing', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  await assert.rejects(host.putInputFile(1n, 'large', Buffer.alloc(524292)), VxCrRequestError);
  await queryAlive(host, guest, 1n);
});

test('concurrent chunked PUTs share one TX window while reverse ACKs bypass it', { timeout: 3000 }, async t => {
  const { host, guest } = await setup(t);
  host.openSessionBridge(2n);
  const first = host.putInputFile(1n, 'a', Buffer.alloc(86000, 1));
  const second = host.putInputFile(2n, 'b', Buffer.alloc(90000, 2));
  const head = await guest.read(M.INPUT_FILE_PUT, 1n, 3);
  const firstSeq = guest.expected - 1n;
  guest.send(M.STDOUT_CHUNK, 2n, Buffer.from('reverse'), 1);
  const reverse = await guest.read(M.FRAME_ACK, 0n);
  assert.equal(reverse.readBigUInt64LE(), guest.seq - 1n);
  guest.stream.write(encodeVxCrFrameAck({ boot_id: boot, seq: guest.seq++, ack_seq: firstSeq }));
  const tail = await guest.read(M.INPUT_FILE_PUT, 1n, 7);
  assert.deepEqual(decodeInputFilePutPayload(Buffer.concat([head, tail])).data, Buffer.alloc(86000, 1));
  guest.ack();
  // The second transfer can start before the first RPC reply.
  const next = await guest.read(M.INPUT_FILE_PUT, 2n, 3);
  guest.ack();
  const last = await guest.read(M.INPUT_FILE_PUT, 2n, 7);
  assert.deepEqual(decodeInputFilePutPayload(Buffer.concat([next, last])).data, Buffer.alloc(90000, 2));
  guest.ack();
  guest.send(M.INPUT_FILE_PUT_ACK, 2n, json({ ok: true, bytes: 90000 }));
  guest.send(M.INPUT_FILE_PUT_ACK, 1n, json({ ok: true, bytes: 86000 }));
  await Promise.all([first, second]);
  assert.equal(host.faulted, false);
});
