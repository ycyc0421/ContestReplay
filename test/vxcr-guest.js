import assert from 'node:assert/strict';
import {
  VXCR_MSG_TYPE as M, decodeVxCrFrame, encodeBrokerFrame, encodeVxCrFrame, encodeVxCrFrameAck,
} from '../dist/executor/index.js';

const boot = 0xfedcba9876543210n;
const hex = boot.toString(16);
const clock_khz = 2_000_000;
const json = body => Buffer.from(JSON.stringify(body));
const helloAck = Buffer.from(`{"v":1,"boot_id":"${hex}","boot_id_u64":${boot},"abi_profile":"vexelos-x86_64-musl-abi-v1","clock_khz":2000000,"clock_calibrated":true,"max_concurrent_sessions":4,"capabilities":["multi_session_shared_host","execution_receipt_v1","domain_cpu_stats_v1","reconcile_after_restart","broker_fd_v1"]}`);

// Read one physical frame at a time, independently enforcing the host's stop-and-wait sequencing.
class Guest {
  // The broker owns both counters across UDS connections to the same COM2.
  get seq() { return this.sequence.tx; }
  set seq(value) { this.sequence.tx = value; }
  get expected() { return this.sequence.rx; }
  set expected(value) { this.sequence.rx = value; }
  pending = Buffer.alloc(0);
  sentAcks = 0;
  receivedAcks = 0;

  constructor(stream, bootId = boot, sequence = { rx: 1n, tx: 1n }) {
    this.sequence = sequence;
    this.boot = bootId;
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
    assert.equal(header.seq, this.expected++, 'non-consecutive host seq');
    assert.equal(header.boot_id, type === M.HELLO_REQ ? 0n : this.boot);
    assert.equal(header.msg_type, type);
    assert.equal(header.session_domain_id, id);
    assert.equal(header.flags, flags);
    return payload;
  }

  frame(msg_type, session_domain_id, payload, flags = 0, overrides = {}) {
    return encodeVxCrFrame({ msg_type, session_domain_id, flags, boot_id: this.boot, seq: this.seq++, ...overrides }, payload);
  }

  send(type, id, payload, flags) {
    this.stream.write(this.frame(type, id, payload, flags));
  }

  ack() {
    this.stream.write(encodeVxCrFrameAck({ boot_id: this.boot, seq: this.seq++, ack_seq: this.expected - 1n }));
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

  snapshot(id, abort, orphans = 0, exitCode = abort ? -1n : 0n) {
    const raw = Buffer.alloc(196);
    raw.writeBigUInt64LE(id);
    raw.writeBigInt64LE(exitCode, 16);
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

export { boot, hex, clock_khz, json, helloAck, Guest };
