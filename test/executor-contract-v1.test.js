import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { loadInputs } from '../dist/config.js';
import { SandboxCleanupError } from '../dist/docker.js';
import { makePlan } from '../dist/plan.js';
import { dispatch, enqueue, getBatch } from '../dist/queue.js';
import { exportRun, mergeResults, rankResults, resultBundle, resultBundleV4, resultsSchema } from '../dist/results.js';
import { runBench } from '../dist/run.js';
import { frames as ndjsonFrames } from '../dist/wire.js';
import {
  BROKER_FD_MAX_PAYLOAD_BYTES,
  CPU_STATS_FLAG_ACCOUNTING_ENABLED,
  CPU_STATS_FLAG_CLOCK_ANOMALY,
  CPU_STATS_FLAG_FROZEN,
  CPU_STATS_FLAG_HIERARCHICAL_SCHED,
  DOCKER_ABI_PROFILE_V1,
  DOMAIN_QUOTA_SNAPSHOT_BYTES,
  VXCR_RECEIPT_SNAPSHOT_BYTES,
  VXCR_FRAME_ACK_PAYLOAD_BYTES,
  VXCR_FLAGS_KNOWN,
  encodeVxCrFrameAck,
  encodeDomainQuotaSnapshot,
  decodeDomainQuotaSnapshot,
  encodeReceiptSnapshotV1,
  decodeReceiptSnapshotV1,
  encodeInputFilePutPayload,
  decodeInputFilePutPayload,
  mapVexelOomScope,
  DOMAIN_CPU_STATS_BYTES,
  DOMAIN_CPU_STATS_VERSION,
  DockerExecutor,
  EXECUTION_RECEIPT_BYTES,
  RECEIPT_FLAG_COMMITTED,
  RECEIPT_FLAG_EXITED,
  RECEIPT_FLAG_OOM_HIT,
  RECEIPT_FLAG_ORPHANS_REAPED,
  SharedVmBlastRadiusCoordinator,
  VXCR_CRC_BYTES,
  VXCR_FLAG_ACK_REQ,
  VXCR_FLAG_STREAM_CHUNK,
  VXCR_FLAG_STREAM_EOF,
  VXCR_HEADER_BYTES,
  VXCR_MAGIC,
  VXCR_MAX_FRAME_PAYLOAD_BYTES,
  VXCR_MAX_REASSEMBLED_BYTES,
  VXCR_MSG_TYPE,
  VxCrChunkReassembler,
  VxCrFrameDecoder,
  VxCrProtocolError,
  buildCrashTelemetryProjection,
  buildDockerTelemetryProjection,
  computeEnvironmentFingerprint,
  crc32Ieee,
  decodeDomainCpuStats,
  decodeExecutionReceipt,
  decodeVxCrFrame,
  decodeVxCrFrameAckPayload,
  encodeDomainCpuStats,
  encodeExecutionReceipt,
  encodeVxCrFrame,
  encodeVxCrFrameAckFrame,
  encodeVxCrFrameAckPayload,
  encodeVxCrLogicalMessage,
  metricAbsent,
  metricOk,
  metricSampleSchema,
  projectVexelReceiptToTelemetry,
  telemetryProjectionV1Schema,
} from '../dist/executor/index.js';
import { z } from 'zod';

const IMAGE_A = 'sha256:' + 'a'.repeat(64);
const KERNEL_A = 'sha256:' + '1'.repeat(64);
const KERNEL_B = 'sha256:' + '2'.repeat(64);
const PROTO_SHA = '3'.repeat(64);

function createMockBuiltinWorkerStream({ exitCode = 0, delayExitMs = 0 } = {}) {
  const hostToWorker = new PassThrough();
  const workerToHost = new PassThrough();
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });

  // Simulate /app/worker.js NDJSON protocol
  queueMicrotask(() => {
    workerToHost.write(JSON.stringify({ op: 'ready' }) + '\n');
    workerToHost.write(JSON.stringify({ op: 'next' }) + '\n');
  });

  let buf = '';
  let expectedCalls = 0;
  let toolIndex = 0;
  let finished = false;
  const finishWorker = () => {
    if (finished) return;
    finished = true;
    const closeAll = () => {
      workerToHost.end();
      resolveExit(exitCode);
    };
    if (delayExitMs > 0) setTimeout(closeAll, delayExitMs);
    else closeAll();
  };

  hostToWorker.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.calls === 'number') {
        expectedCalls = msg.calls;
        toolIndex = 0;
        workerToHost.write(JSON.stringify({ op: 'tool', index: toolIndex }) + '\n');
      } else if (typeof msg.done === 'boolean') {
        if (msg.done) {
          finishWorker();
          return;
        }
        toolIndex++;
        if (toolIndex < expectedCalls) {
          workerToHost.write(JSON.stringify({ op: 'tool', index: toolIndex }) + '\n');
        } else {
          workerToHost.write(JSON.stringify({ op: 'next' }) + '\n');
        }
      }
    }
  });

  return {
    input: hostToWorker,
    frames: ndjsonFrames(workerToHost),
    exited,
    stop: async () => { finishWorker(); },
    close: async () => {
      finishWorker();
      hostToWorker.destroy();
      workerToHost.destroy();
    },
  };
}

test('locked binary codecs: 72B ExecutionReceipt, 56B DomainCpuStats, and VexelOS TelemetryProjectionV1', () => {
  // 1. ExecutionReceipt (72 bytes, little-endian)
  const receiptInput = {
    domain_id: 0x0102030405060708n,
    branch_id: 0x1112131415161718n,
    exit_code: -137n,
    flags: RECEIPT_FLAG_OOM_HIT | RECEIPT_FLAG_COMMITTED | RECEIPT_FLAG_ORPHANS_REAPED | RECEIPT_FLAG_EXITED,
    files_created: 12,
    files_modified: 5,
    files_deleted: 2,
    peak_pages: 4096n, // 16 MiB
    cpu_cycles: 9_876_543_210n, // wall TSC delta -> guest_elapsed_tsc_cycles
    sec_denies: 3,
    orphans_reaped: 4,
    branch_gen: 99n,
  };
  const receiptBuf = encodeExecutionReceipt(receiptInput);
  assert.equal(receiptBuf.byteLength, EXECUTION_RECEIPT_BYTES);
  assert.equal(receiptBuf.readBigUInt64LE(0), receiptInput.domain_id);
  assert.equal(receiptBuf.readBigUInt64LE(8), receiptInput.branch_id);
  assert.equal(receiptBuf.readBigInt64LE(16), -137n);
  assert.equal(receiptBuf.readUInt32LE(24), receiptInput.flags);
  assert.equal(receiptBuf.readUInt32LE(28), 12);
  assert.equal(receiptBuf.readUInt32LE(32), 5);
  assert.equal(receiptBuf.readUInt32LE(36), 2);
  assert.equal(receiptBuf.readBigUInt64LE(40), 4096n);
  assert.equal(receiptBuf.readBigUInt64LE(48), 9_876_543_210n);
  assert.equal(receiptBuf.readUInt32LE(56), 3);
  assert.equal(receiptBuf.readUInt32LE(60), 4);
  assert.equal(receiptBuf.readBigUInt64LE(64), 99n);
  assert.deepEqual(decodeExecutionReceipt(receiptBuf), receiptInput);
  assert.throws(() => decodeExecutionReceipt(receiptBuf.subarray(0, 71)), VxCrProtocolError);

  // 2. DomainCpuStats (56 bytes, little-endian, version === 1)
  const cpuInput = {
    version: DOMAIN_CPU_STATS_VERSION,
    reserved: 0,
    runtime_cycles: 2_000_000_000n, // 1.0s at 2 GHz (2,000,000 kHz)
    runnable_wait_cycles: 500_000_000n, // 0.25s at 2 GHz
    context_switches: 1200n,
    migrations: 17n,
    cpu_weight: 256,
    pip_boost_events: 2,
    active_tasks_peak: 6,
    flags: CPU_STATS_FLAG_FROZEN | CPU_STATS_FLAG_ACCOUNTING_ENABLED | CPU_STATS_FLAG_HIERARCHICAL_SCHED | CPU_STATS_FLAG_CLOCK_ANOMALY,
  };
  const cpuBuf = encodeDomainCpuStats(cpuInput);
  assert.equal(cpuBuf.byteLength, DOMAIN_CPU_STATS_BYTES);
  assert.equal(cpuBuf.readUInt32LE(0), 1);
  assert.equal(cpuBuf.readBigUInt64LE(8), 2_000_000_000n);
  assert.equal(cpuBuf.readBigUInt64LE(16), 500_000_000n);
  assert.equal(cpuBuf.readUInt32LE(52), cpuInput.flags);
  assert.deepEqual(decodeDomainCpuStats(cpuBuf), cpuInput);
  assert.throws(() => decodeDomainCpuStats(cpuBuf.subarray(0, 55)), VxCrProtocolError);
  const quota = {
    version: 1, oom_scope: 2, tool_limit_pages: 3, tool_used_pages: 4, tool_peak_pages: 5,
    session_limit_pages: 6, session_used_pages: 7, session_peak_pages: 8,
    tool_quota_hits: 2n ** 60n, session_quota_hits_total: 10n, session_quota_hits_delta: 11n, reserved: 12n,
  };
  assert.deepEqual([0, 1, 2, 3].map(mapVexelOomScope), ['none', 'tool_subdomain', 'session', 'unknown']);
  assert.equal(DOMAIN_QUOTA_SNAPSHOT_BYTES, 64);
  const wire = Buffer.alloc(64);
  for (let i = 0; i < 8; i++) wire.writeUInt32LE(i + 1, i * 4);
  [2n ** 60n, 10n, 11n, 12n].forEach((v, i) => wire.writeBigUInt64LE(v, 32 + i * 8));
  assert.deepEqual(encodeDomainQuotaSnapshot(quota), wire);
  assert.deepEqual(decodeDomainQuotaSnapshot(wire), quota);
  assert.throws(() => decodeDomainQuotaSnapshot(wire.subarray(1)), VxCrProtocolError);
  assert.throws(() => encodeDomainQuotaSnapshot({ ...quota, version: 2 }), VxCrProtocolError);
  assert.throws(() => decodeDomainQuotaSnapshot(Buffer.alloc(64)), VxCrProtocolError);
  const snapshot = { receipt: receiptInput, cpuStats: cpuInput, quota, clock_khz: 0x01020304 };
  assert.equal(VXCR_RECEIPT_SNAPSHOT_BYTES, 196);
  const full = Buffer.concat([receiptBuf, cpuBuf, wire, Buffer.from([4, 3, 2, 1])]);
  assert.deepEqual(encodeReceiptSnapshotV1(snapshot), full);
  assert.deepEqual(decodeReceiptSnapshotV1(full), snapshot);
  assert.throws(() => decodeReceiptSnapshotV1(full.subarray(1)), VxCrProtocolError);
  assert.throws(() => decodeReceiptSnapshotV1(Buffer.concat([full, wire])), VxCrProtocolError);
  const badVer = Buffer.from(cpuBuf);
  badVer.writeUInt32LE(2, 0);
  assert.throws(() => decodeDomainCpuStats(badVer), VxCrProtocolError);

  // 3. Projection helper (vm_1to1 with clock_khz > 0)
  const expectedSha = `sha256:${createHash('sha256').update(receiptBuf).update(cpuBuf).digest('hex')}`;
  const projected = projectVexelReceiptToTelemetry({
    run_id: randomUUID(),
    sandbox_instance_id: 'vm-1:boot-42',
    topology: 'vm_1to1',
    receipt: receiptBuf,
    cpuStats: cpuBuf,
    clock_khz: 2_000_000,
    oom_scope: 'tool_subdomain',
    session_peak_pages: 4096,
    tool_peak_pages: 1024,
    host_user_ms: 950,
    host_system_ms: 120,
    host_cpu_steal_ms: 4,
    host: { wall_ms: 2000, prepare_ms: 100, execution_ms: 1800, settle_ms: 100, model_turns: 3, model_wait_ms: 600 },
  });
  telemetryProjectionV1Schema.parse(projected);
  assert.equal(projected.receipt.present, true);
  assert.equal(projected.receipt.receipt_sha256.value, expectedSha);
  assert.equal(projected.cpu.domain_run_ns.status, 'ok');
  assert.equal(projected.cpu.domain_run_ns.value, 1_000_000_000);
  assert.equal(projected.cpu.domain_ready_wait_ns.value, 250_000_000);
  assert.equal(projected.cpu.domain_blocked_ns.status, 'absent');
  assert.equal(projected.cpu.domain_blocked_ns.value, null);
  assert.equal(projected.cpu.domain_preemptions.status, 'absent');
  assert.equal(projected.cpu.domain_preemptions.value, null);
  assert.equal(projected.cpu.guest_elapsed_tsc_cycles.value, 9_876_543_210);
  assert.equal(projected.cpu.clock_anomaly_flags.value, CPU_STATS_FLAG_CLOCK_ANOMALY);
  assert.equal(projected.resources.peak_memory_bytes.value, 4096 * 4096);
  assert.equal(projected.resources.oom_killed.value, true);
  assert.equal(projected.resources.oom_scope.value, 'tool_subdomain');
  assert.equal(projected.resources.tool_peak_pages.value, 1024);
  assert.equal(projected.cpu.host_user_ms.value, 950);
  assert.equal(projected.security.security_deny_count.value, 3);

  // Shared VM topology marks host_user_ms/host_system_ms as unknown, and missing clock_khz marks ns unknown
  const sharedProjected = projectVexelReceiptToTelemetry({
    run_id: randomUUID(),
    sandbox_instance_id: 'shared-vm-1',
    topology: 'shared_vm_multi_domain',
    receipt: receiptInput,
    cpuStats: cpuInput,
    clock_khz: 0,
    oom_scope: 'session',
    host_user_ms: 500,
    host_system_ms: 100,
  });
  assert.equal(sharedProjected.cpu.host_user_ms.status, 'unknown');
  assert.equal(sharedProjected.cpu.host_user_ms.value, null);
  assert.equal(sharedProjected.cpu.host_system_ms.status, 'unknown');
  assert.equal(sharedProjected.cpu.domain_run_ns.status, 'unknown');
  assert.equal(sharedProjected.cpu.domain_run_ns.value, null);
  assert.equal(sharedProjected.cpu.domain_ready_wait_ns.status, 'unknown');

  // Hardening #7: float clock_khz in (0, 1) must NOT throw RangeError: Division by zero
  const subOneKhz = projectVexelReceiptToTelemetry({
    run_id: randomUUID(),
    sandbox_instance_id: 'vm-float-khz',
    topology: 'vm_1to1',
    receipt: receiptInput,
    cpuStats: cpuInput,
    clock_khz: 0.5,
  });
  assert.equal(subOneKhz.cpu.clock_khz.status, 'unknown');
  assert.equal(subOneKhz.cpu.clock_khz.value, null);
  assert.equal(subOneKhz.cpu.domain_run_ns.status, 'unknown');
  assert.equal(subOneKhz.cpu.domain_ready_wait_ns.status, 'unknown');

  // Crash projection uses unavailable_crash with value === null (no fake zero)
  const crashProj = buildCrashTelemetryProjection({
    run_id: randomUUID(),
    backend: 'vexelos-vm',
    sandbox_instance_id: 'vm-crash',
    session_id: '7',
    domain_id: '7',
  });
  assert.equal(crashProj.receipt.present, false);
  assert.equal(crashProj.resources.exit_code.status, 'unavailable_crash');
  assert.equal(crashProj.resources.exit_code.value, null);
  assert.equal(crashProj.cpu.domain_blocked_ns.status, 'absent');
});

test('FRAME_ACK carries an independent positive little-endian u64 ack_seq', () => {
  const ack_seq = 0xfedc_ba98_7654_3210n;
  const payload = Buffer.from('1032547698badcfe', 'hex');
  assert.deepEqual(encodeVxCrFrameAckPayload(ack_seq), payload);
  const raw = encodeVxCrFrameAckFrame({ boot_id: 42n, seq: 1n, ack_seq });
  const { header, frameLength } = decodeVxCrFrame(raw);
  assert.equal(frameLength, VXCR_HEADER_BYTES + 8 + VXCR_CRC_BYTES);
  assert.equal(header.msg_type, 0x010f);
  assert.equal(header.boot_id, 42n);
  assert.equal(header.seq, 1n);
  assert.equal(header.session_domain_id, 0n);
  assert.equal(header.flags, 0);
  assert.equal(header.payload_len, 8);
  assert.equal(decodeVxCrFrameAckPayload(raw.subarray(VXCR_HEADER_BYTES, -VXCR_CRC_BYTES)), ack_seq);
  for (const value of [1n, (1n << 64n) - 1n]) {
    assert.equal(decodeVxCrFrameAckPayload(encodeVxCrFrameAckPayload(value)), value);
  }
  for (const value of [0n, -1n, 1n << 64n, 1]) {
    assert.throws(() => encodeVxCrFrameAckPayload(value), VxCrProtocolError);
  }
});

test('FRAME_ACK rejects malformed frames with valid CRC and poisons both decoder entry points', () => {
  const valid = encodeVxCrFrameAckFrame({ boot_id: 1n, seq: 1n, ack_seq: 1n });
  const { header, payload } = decodeVxCrFrame(valid);
  for (const [changes, body, error] of [
    [{ session_domain_id: 1n }, payload, /session_domain_id/],
    [{ seq: 0n }, payload, /FRAME_ACK seq/],
    [{}, Buffer.alloc(7), /payload_len/],
    [{}, Buffer.alloc(9), /payload_len/],
    [{}, Buffer.alloc(8), /ack_seq/],
    ...[VXCR_FLAG_ACK_REQ, VXCR_FLAG_STREAM_CHUNK, VXCR_FLAG_STREAM_EOF, 0x80000000]
      .map(flags => [{ flags }, payload, /flags/]),
  ]) {
    const invalid = { ...header, ...changes, payload_len: body.length };
    assert.throws(() => encodeVxCrFrame(invalid, body), error);
    // Construct invalid wire input independently of the ACK encoder's checks.
    const raw = encodeVxCrFrame({ ...invalid, flags: 0, msg_type: VXCR_MSG_TYPE.HELLO_REQ }, body);
    raw.writeUInt16LE(0x010f, 6);
    raw.writeUInt32LE(invalid.flags, 8);
    raw.writeUInt32LE(crc32Ieee(raw.subarray(0, -VXCR_CRC_BYTES)), raw.length - VXCR_CRC_BYTES);
    assert.throws(() => decodeVxCrFrame(raw), error);
    const decoder = new VxCrFrameDecoder();
    assert.throws(() => decoder.pushBytes(raw), error);
    assert.throws(() => decoder.pushBytes(valid), /fail-closed/);
    const direct = new VxCrFrameDecoder();
    assert.throws(() => direct.ingestFrame({ header: invalid, payload: body }), error);
    assert.throws(() => direct.pushBytes(valid), /fail-closed/);
  }
});

test('FRAME_ACK consumes exactly one connection seq while preserving active streams', () => {
  const ack = seq => encodeVxCrFrameAckFrame({ boot_id: 7n, seq, ack_seq: 99n });
  for (const session_domain_id of [0n, 42n]) {
    const msg_type = session_domain_id === 0n ? VXCR_MSG_TYPE.INPUT_FILE_PUT : VXCR_MSG_TYPE.BROKER_IPC_MSG;
    const stream = { boot_id: 7n, session_domain_id, msg_type };
    const first = encodeVxCrFrame({ ...stream, flags: VXCR_FLAG_STREAM_CHUNK, seq: 1n }, Buffer.from('a'));
    const last = encodeVxCrFrame({
      ...stream, flags: VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_STREAM_EOF, seq: 3n,
    }, Buffer.from('b'));
    const decoder = new VxCrFrameDecoder();
    assert.deepEqual(decoder.pushBytes(first), []);
    const raw = ack(2n);
    assert.deepEqual(decoder.pushBytes(raw.subarray(0, 41)), []);
    assert.deepEqual(decoder.pushBytes(raw.subarray(41)), [{
      msg_type: 0x010f, boot_id: 7n, session_domain_id: 0n, first_seq: 2n, last_seq: 2n,
      payload: encodeVxCrFrameAckPayload(99n),
    }]);
    assert.equal(decoder.hasIncompleteStreams(), true);
    assert.deepEqual(decoder.pushBytes(last), [{
      ...stream, first_seq: 1n, last_seq: 3n, payload: Buffer.from('ab'),
    }]);
    assert.equal(decoder.hasIncompleteStreams(), false);
    for (const seq of [1n, 3n]) {
      const bad = new VxCrFrameDecoder();
      assert.throws(() => bad.pushBytes(Buffer.concat([first, ack(seq)])), /seq mismatch/);
      assert.throws(() => bad.pushBytes(ack(2n)), /fail-closed/);
    }
  }
});

test('locked 40B VxCrFrameHeader, crc32_ieee, and 64 KiB chunk reassembler (524,292 B hard cap, fail-closed)', () => {
  // IEEE 802.3 standard test vector
  assert.equal(crc32Ieee(Buffer.from('123456789', 'ascii')), 0xcbf43926);

  // Verify every locked msg_type constant
  assert.equal(VXCR_MSG_TYPE.HELLO_REQ, 0x0100);
  assert.equal(VXCR_MSG_TYPE.HELLO_ACK, 0x0101);
  assert.equal(VXCR_MSG_TYPE.SESSION_PREPARE, 0x0102);
  assert.equal(VXCR_MSG_TYPE.SESSION_START, 0x0103);
  assert.equal(VXCR_MSG_TYPE.SESSION_STARTED, 0x0104);
  assert.equal(VXCR_MSG_TYPE.SESSION_CANCEL, 0x0105);
  assert.equal(VXCR_MSG_TYPE.SESSION_CANCEL_ACK, 0x0106);
  assert.equal(VXCR_MSG_TYPE.INPUT_FILE_PUT, 0x0108);
  assert.equal(VXCR_MSG_TYPE.INPUT_FILE_PUT_ACK, 0x0109);
  assert.equal(VXCR_MSG_TYPE.FRAME_ACK, 0x010f);
  assert.equal(VXCR_MSG_TYPE.RECEIPT_SNAPSHOT, 0x0110);
  assert.equal(VXCR_MSG_TYPE.SESSION_EXITED, 0x0111);
  assert.equal(VXCR_MSG_TYPE.SESSION_DESTROY, 0x0112);
  assert.equal(VXCR_MSG_TYPE.DESTROY_CONFIRMED, 0x0113);
  assert.equal(VXCR_MSG_TYPE.SESSION_QUERY, 0x0114);
  assert.equal(VXCR_MSG_TYPE.QUERY_ACK, 0x0115);
  assert.equal(VXCR_MSG_TYPE.BROKER_IPC_MSG, 0x0201);
  assert.equal(VXCR_MSG_TYPE.STDOUT_CHUNK, 0x0210);
  assert.equal(VXCR_MSG_TYPE.STDERR_CHUNK, 0x0211);

  // Single frame layout check
  const bootId = 0xdeadbeefcafebaben;
  const rawHello = encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.HELLO_REQ,
    flags: VXCR_FLAG_ACK_REQ,
    boot_id: bootId,
    session_domain_id: 0n,
    seq: 1n,
  }, Buffer.from('hi'));
  assert.equal(rawHello.byteLength, VXCR_HEADER_BYTES + 2 + VXCR_CRC_BYTES);
  assert.equal(rawHello.readUInt32LE(0), VXCR_MAGIC);
  assert.equal(rawHello.readUInt16LE(4), 1);
  assert.equal(rawHello.readUInt16LE(6), VXCR_MSG_TYPE.HELLO_REQ);
  assert.equal(rawHello.readUInt32LE(12), 2);
  assert.equal(rawHello.readBigUInt64LE(16), bootId);
  const decodedHello = decodeVxCrFrame(rawHello);
  assert.equal(decodedHello.payload.toString('utf8'), 'hi');

  // Data plane requires non-zero session_domain_id
  assert.throws(() => encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    flags: 0,
    boot_id: bootId,
    session_domain_id: 0n,
    seq: 1n,
  }, Buffer.from('x')), VxCrProtocolError);

  // Exact 524,292 B (512 KiB + 4B) multi-chunk reassembly with arbitrary byte splits
  assert.equal(VXCR_MAX_REASSEMBLED_BYTES, BROKER_FD_MAX_PAYLOAD_BYTES + 4);
  const maxPayload = Buffer.alloc(VXCR_MAX_REASSEMBLED_BYTES);
  for (let i = 0; i < maxPayload.length; i++) maxPayload[i] = i & 0xff;
  const { frames, next_seq } = encodeVxCrLogicalMessage({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    boot_id: bootId,
    session_domain_id: 7n,
    start_seq: 1n,
    payload: maxPayload,
    ack_req: true,
  });
  assert.equal(frames.length, 9); // 8 * 65536 + 4
  assert.equal(next_seq, 10n);
  const wire = Buffer.concat(frames);
  const reassembler = new VxCrChunkReassembler({ initialSeq: 1n });
  const received = [];
  for (let off = 0; off < wire.length; off += 4093) {
    received.push(...reassembler.pushBytes(wire.subarray(off, Math.min(wire.length, off + 4093))));
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].first_seq, 1n);
  assert.equal(received[0].last_seq, 9n);
  assert.ok(received[0].payload.equals(maxPayload));

  // Fail-closed checks: CRC flip, seq gap, interleaving, overflow (> 524,292 B)
  const flipped = Buffer.from(rawHello);
  flipped[VXCR_HEADER_BYTES] ^= 0xff;
  assert.throws(() => decodeVxCrFrame(flipped), VxCrProtocolError);

  const seqR = new VxCrChunkReassembler({ initialSeq: 1n });
  assert.throws(() => seqR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.HELLO_REQ,
    flags: 0,
    boot_id: bootId,
    session_domain_id: 0n,
    seq: 2n,
  })), VxCrProtocolError);

  const interleaveR = new VxCrChunkReassembler({ initialSeq: 1n });
  interleaveR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    flags: VXCR_FLAG_STREAM_CHUNK,
    boot_id: bootId,
    session_domain_id: 5n,
    seq: 1n,
  }, Buffer.from('part1')));
  assert.throws(() => interleaveR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.STDOUT_CHUNK,
    flags: VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_STREAM_EOF,
    boot_id: bootId,
    session_domain_id: 5n,
    seq: 2n,
  }, Buffer.from('interleaved'))), VxCrProtocolError);

  const overflowR = new VxCrChunkReassembler({ initialSeq: 1n });
  let s = 1n;
  for (let i = 0; i < 8; i++) {
    overflowR.pushBytes(encodeVxCrFrame({
      msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
      flags: VXCR_FLAG_STREAM_CHUNK,
      boot_id: bootId,
      session_domain_id: 9n,
      seq: s++,
    }, Buffer.alloc(VXCR_MAX_FRAME_PAYLOAD_BYTES)));
  }
  // 8 * 65536 = 524,288; adding 5 more = 524,293 > 524,292 => fail-closed!
  assert.throws(() => overflowR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    flags: VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_STREAM_EOF,
    boot_id: bootId,
    session_domain_id: 9n,
    seq: s++,
  }, Buffer.alloc(5))), VxCrProtocolError);

  // Hardening #8: bound max chunk count (reject 0-byte STREAM_CHUNK spam) + hasTrailingBytes / hasIncompleteStreams
  const spamR = new VxCrChunkReassembler({ initialSeq: 1n, maxChunksPerStream: 4 });
  assert.equal(spamR.hasTrailingBytes(), false);
  assert.equal(spamR.hasIncompleteStreams(), false);
  for (let i = 1n; i <= 3n; i++) {
    spamR.pushBytes(encodeVxCrFrame({
      msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
      flags: VXCR_FLAG_STREAM_CHUNK,
      boot_id: bootId,
      session_domain_id: 11n,
      seq: i,
    }, Buffer.alloc(0)));
  }
  assert.equal(spamR.hasIncompleteStreams(), true);
  // 4th non-EOF chunk reaches maxChunksPerStream=4; 5th exceeds cap => fail-closed!
  spamR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    flags: VXCR_FLAG_STREAM_CHUNK,
    boot_id: bootId,
    session_domain_id: 11n,
    seq: 4n,
  }, Buffer.alloc(0)));
  assert.throws(() => spamR.pushBytes(encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.BROKER_IPC_MSG,
    flags: VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_STREAM_EOF,
    boot_id: bootId,
    session_domain_id: 11n,
    seq: 5n,
  }, Buffer.alloc(0))), VxCrProtocolError);

  const trailingR = new VxCrChunkReassembler({ initialSeq: 1n });
  trailingR.pushBytes(rawHello.subarray(0, 12));
  assert.equal(trailingR.hasTrailingBytes(), true);
});

test('MetricSample no-fake-zero invariant, Docker v1 projection, and results.json v4 anti-mixing', () => {
  const numSample = metricSampleSchema(z.number());
  assert.throws(() => numSample.parse({ status: 'absent', value: 0, unit: 'ns', trust_level: 'kernel_receipt' }));
  assert.throws(() => numSample.parse({ status: 'unknown', value: 0, unit: 'ms', trust_level: 'host_measured' }));
  assert.throws(() => numSample.parse({ status: 'unavailable_crash', value: 0, unit: 'ms', trust_level: 'kernel_receipt' }));
  assert.throws(() => numSample.parse({ status: 'ok', value: null, unit: 'ms', trust_level: 'host_measured' }));
  assert.doesNotThrow(() => numSample.parse(metricAbsent('ns', 'kernel_receipt')));
  assert.doesNotThrow(() => numSample.parse(metricOk(0, 'ms', 'host_measured')));

  const dockerProj = buildDockerTelemetryProjection({
    run_id: randomUUID(),
    sandbox_instance_id: 'a'.repeat(64),
    exit_code: 0,
  });
  assert.equal(dockerProj.receipt.present, false);
  assert.equal(dockerProj.receipt.receipt_version.status, 'absent');
  assert.equal(dockerProj.receipt.receipt_sha256.status, 'absent');
  assert.equal(dockerProj.cpu.domain_run_ns.status, 'absent');
  assert.equal(dockerProj.cpu.guest_oncpu_cycles.status, 'absent');
  assert.equal(dockerProj.cpu.guest_elapsed_tsc_cycles.status, 'absent');
  assert.equal(dockerProj.cpu.host_cpu_steal_ms.status, 'absent');
  assert.equal(dockerProj.security.security_deny_count.status, 'absent');
  assert.equal(dockerProj.resources.peak_memory_bytes.status, 'unknown');
  assert.equal(dockerProj.resources.peak_memory_bytes.value, null);
  assert.equal(dockerProj.resources.oom_killed.status, 'unknown');
  assert.equal(dockerProj.resources.oom_scope.status, 'unknown');
  assert.equal(dockerProj.cpu.host_user_ms.status, 'unknown');

  // results.json v4 anti-mixing: legacy v3 vs Docker v1 vs VexelOS (kernel A, kernel B, shared_vm)
  const makeFp = (overrides) => computeEnvironmentFingerprint({
    backend: 'docker',
    backend_version: '27.0.0',
    kernel_sha: null,
    image_or_rootfs_sha: IMAGE_A,
    abi_profile: DOCKER_ABI_PROFILE_V1,
    topology: 'container_1to1',
    harness_version: '0.1.0',
    toolchain_version: null,
    resource_limits: { memory: '256m', cpus: '1', pids: 64, workspace: '32m' },
    protocol_fingerprint: PROTO_SHA,
    ...overrides,
  });

  const baseResult = {
    contest_id: 'demo',
    data_version: 1,
    contest_revision: PROTO_SHA,
    protocol_id: 'responses-pdf-mcp',
    protocol_version: 2,
    protocol_sha256: PROTO_SHA,
    agent_id: 'agent-1',
    agent_revision: PROTO_SHA,
    harness: { kind: 'builtin-responses', version: '0.1.0' },
    model: { requested: 'gpt-4.1', observed: ['gpt-4.1'], vendor: 'openai' },
    score: 3,
    max_score: 8,
    submissions: [{ id: 's1', problem_id: '1', elapsed_ms: 1000, verdict: 'accepted' }],
  };

  const legacyV3 = { schema_version: 3, results: [{ ...baseResult, run_id: randomUUID() }] };
  const dockerV4 = resultBundleV4([{ ...baseResult, run_id: randomUUID(), environment_fingerprint: makeFp({}) }]);
  const vexel1to1KernelA = resultBundleV4([{
    ...baseResult,
    run_id: randomUUID(),
    environment_fingerprint: makeFp({
      backend: 'vexelos-vm',
      abi_profile: 'vexelos-x86_64-musl-abi-v1',
      topology: 'vm_1to1',
      kernel_sha: KERNEL_A,
    }),
  }]);
  const vexel1to1KernelB = resultBundleV4([{
    ...baseResult,
    run_id: randomUUID(),
    environment_fingerprint: makeFp({
      backend: 'vexelos-vm',
      abi_profile: 'vexelos-x86_64-musl-abi-v1',
      topology: 'vm_1to1',
      kernel_sha: KERNEL_B,
    }),
  }]);
  const vexelSharedKernelA = resultBundleV4([{
    ...baseResult,
    run_id: randomUUID(),
    environment_fingerprint: makeFp({
      backend: 'vexelos-vm',
      abi_profile: 'vexelos-x86_64-musl-abi-v1',
      topology: 'shared_vm_multi_domain',
      kernel_sha: KERNEL_A,
    }),
  }]);

  const merged = mergeResults([legacyV3, dockerV4, vexel1to1KernelA, vexel1to1KernelB, vexelSharedKernelA]);
  assert.equal(merged.schema_version, 4);
  assert.equal(resultsSchema.parse(merged).schema_version, 4);
  assert.equal(merged.results.length, 5);

  // All 5 runs MUST land in 5 separate anti-mixing leaderboard groups!
  const rankedGroups = rankResults(merged);
  assert.equal(rankedGroups.length, 5);

  // Pure v3 bundle stays v3 when no v4 fields exist
  assert.equal(resultBundle(legacyV3.results).schema_version, 3);

  // Conflicting environment_fingerprint on same run_id is rejected
  const dupId = randomUUID();
  assert.throws(
    () => mergeResults([
      resultBundleV4([{ ...baseResult, run_id: dupId, environment_fingerprint: makeFp({}) }]),
      resultBundleV4([{
        ...baseResult,
        run_id: dupId,
        environment_fingerprint: makeFp({ backend: 'vexelos-vm', kernel_sha: KERNEL_A, abi_profile: 'vexelos-x86_64-musl-abi-v1', topology: 'vm_1to1' }),
      }]),
    ]),
    /Conflicting run/,
  );
});

test('golden/differential parity on mock inputs: DockerExecutor adapter vs direct ExecutorV1 mock', async t => {
  const out = await mkdtemp(join(tmpdir(), 'cr-diff-parity-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');

  const model = inputs.profile.model;
  const makeInfer = () => {
    let turn = 0;
    return async () => {
      turn++;
      if (turn === 1) {
        return { model, status: 'completed', output: [{ type: 'function_call', call_id: 'c1', name: 'submit', arguments: JSON.stringify({ problem_id: '1', answer: '2' }) }] };
      }
      if (turn === 2) {
        return { model, status: 'completed', output: [{ type: 'function_call', call_id: 'c2', name: 'submit', arguments: JSON.stringify({ problem_id: '1', answer: '3' }) }] };
      }
      return { model, status: 'completed', output: [{ type: 'function_call', call_id: 'c3', name: 'finish', arguments: '{}' }] };
    };
  };

  // 1. DockerExecutor with mocked docker CLI deps
  let containerCounter = 0;
  const removed = [];
  const dockerExec = new DockerExecutor({
    dockerServerVersion: async () => '27.1.0',
    createContainer: async () => (++containerCounter).toString(16).padStart(64, '0'),
    attachContainer: () => createMockBuiltinWorkerStream({ exitCode: 0 }),
    stopContainer: async () => {},
    removeContainer: async id => { removed.push(id); },
    inspectContainerState: async () => ({ kind: 'found', running: false, exitCode: 0, oomKilled: false }),
  });

  // 2. Custom local-mock ExecutorV1
  const mockExec = {
    async describe() {
      return {
        backend: 'local-mock',
        backend_version: '1.0.0',
        abi_profile: 'local-mock-v1',
        platform: 'linux/x64',
        capabilities: {
          multi_session_shared_host: false,
          execution_receipt_v1: false,
          domain_cpu_stats_v1: false,
          host_cpu_steal: false,
          reconcile_after_restart: true,
          broker_fd_v1: true,
          uds_channels: false,
          graceful_stop_signal: true,
          session_archive_stream: false,
          max_concurrent_sessions: 1,
        },
      };
    },
    async prepare(spec) {
      const handle = {
        backend: 'local-mock',
        run_id: spec.run_id,
        sandbox_instance_id: spec.run_id,
        session_domain_id: spec.run_id,
        topology: 'container_1to1',
        prepared_at: new Date().toISOString(),
      };
      const fingerprint = computeEnvironmentFingerprint({
        backend: 'local-mock',
        backend_version: '1.0.0',
        kernel_sha: null,
        image_or_rootfs_sha: spec.image_or_rootfs,
        abi_profile: 'local-mock-v1',
        topology: 'container_1to1',
        harness_version: spec.harness_version,
        toolchain_version: null,
        resource_limits: spec.resource_limits,
        protocol_fingerprint: spec.protocol_fingerprint,
      });
      return { handle, fingerprint, prepare_ms: 1 };
    },
    async start(handle) {
      const w = createMockBuiltinWorkerStream({ exitCode: 0 });
      return { handle, started_at: new Date().toISOString(), input: w.input, frames: w.frames, exited: w.exited };
    },
    async *events() {},
    async cancel() {},
    async collect(handle) {
      return {
        handle,
        exit_code: 0,
        oom_killed: false,
        telemetry: buildDockerTelemetryProjection({
          run_id: handle.run_id,
          sandbox_instance_id: handle.sandbox_instance_id,
          backend: 'local-mock',
          exit_code: 0,
          oom_killed: false,
        }),
      };
    },
    async destroy(handle) {
      return { confirmed: true, handle, destroyed_at: new Date().toISOString() };
    },
    async reconcile(spec) {
      return { results: spec.mode === 'handle' ? [{ run_id: spec.handle.run_id, status: 'stopped' }] : spec.run_ids.map(r => ({ run_id: r, status: 'stopped', cleaned: true })) };
    },
  };

  const resDocker = await runBench(inputs, { out, image: IMAGE_A, infer: makeInfer(), executor: dockerExec, signal: new AbortController().signal });
  const resMock = await runBench(inputs, { out, image: IMAGE_A, infer: makeInfer(), executor: mockExec, signal: new AbortController().signal });

  assert.equal(resDocker.status, 'completed');
  assert.equal(resMock.status, 'completed');
  assert.equal(resDocker.reason, resMock.reason);
  assert.equal(resDocker.reason, 'finish');

  const eventsDocker = (await readFile(join(resDocker.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  const eventsMock = (await readFile(join(resMock.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(eventsDocker.map(e => e.type), eventsMock.map(e => e.type));
  assert.deepEqual(
    eventsDocker.filter(e => e.type === 'submission_judged').map(e => ({ verdict: e.verdict, points: e.points_awarded })),
    eventsMock.filter(e => e.type === 'submission_judged').map(e => ({ verdict: e.verdict, points: e.points_awarded })),
  );
  assert.equal(eventsDocker.at(-1).score, eventsMock.at(-1).score);
  assert.equal(eventsDocker.at(-1).score, 3);

  const exportDocker = await exportRun(out, resDocker.runId);
  const exportMock = await exportRun(out, resMock.runId);
  assert.equal(exportDocker.score, exportMock.score);
  assert.deepEqual(
    exportDocker.submissions.map(s => ({ id: s.id, problem_id: s.problem_id, verdict: s.verdict })),
    exportMock.submissions.map(s => ({ id: s.id, problem_id: s.problem_id, verdict: s.verdict })),
  );

  // Verify run.json keeps legacy sandbox intact while recording additive environment_fingerprint & execution_telemetry
  const runMeta = JSON.parse(await readFile(join(resDocker.directory, 'run.json'), 'utf8'));
  assert.equal(runMeta.sandbox.runtime, 'docker');
  assert.equal(runMeta.sandbox.image, IMAGE_A);
  assert.equal(runMeta.environment_fingerprint.schema_version, 1);
  assert.equal(runMeta.environment_fingerprint.backend, 'docker');
  assert.equal(runMeta.environment_fingerprint.kernel_sha, null);
  assert.equal(runMeta.execution_telemetry.schema_version, 1);
  assert.equal(runMeta.execution_telemetry.receipt.present, false);
  assert.equal(runMeta.execution_telemetry.identity.session_id, runMeta.execution_telemetry.identity.domain_id);
  assert.equal(resultBundle([exportDocker]).schema_version, 4);
  assert.equal(removed.length, 1);
});

test('fault, cancel, SandboxCleanupError queue halt, reconcile (alive/stopped/uncertain + stale recovery), and shared-VM blast radius', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'cr-fault-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const model = inputs.profile.model;

  // 1. prepare() fail -> void (sandbox_start_failed) + destroy() attempted
  let destroyAttemptedOnPrepareFail = 0;
  const prepareFailExec = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    createContainer: async () => { throw new Error('simulated create failure'); },
    removeContainer: async () => { destroyAttemptedOnPrepareFail++; },
  });
  const prepRes = await runBench(inputs, {
    out: tmp,
    image: IMAGE_A,
    infer: async () => ({ model, status: 'completed', output: [] }),
    executor: prepareFailExec,
    signal: new AbortController().signal,
  });
  assert.equal(prepRes.status, 'void');
  assert.equal(prepRes.reason, 'sandbox_start_failed');
  assert.ok(destroyAttemptedOnPrepareFail >= 1, 'destroy must be attempted after prepare failure');

  // 2. Non-zero exit / OOM -> void (sandbox_exited)
  const oomExec = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    createContainer: async () => 'b'.repeat(64),
    attachContainer: () => createMockBuiltinWorkerStream({ exitCode: 137 }),
    removeContainer: async () => {},
    inspectContainerState: async () => ({ kind: 'found', running: false, exitCode: 137, oomKilled: true }),
  });
  const oomRes = await runBench(inputs, {
    out: tmp,
    image: IMAGE_A,
    infer: async () => ({ model, status: 'completed', output: [{ type: 'function_call', call_id: 'f1', name: 'finish', arguments: '{}' }] }),
    executor: oomExec,
    signal: new AbortController().signal,
  });
  assert.equal(oomRes.status, 'void');
  assert.equal(oomRes.reason, 'sandbox_exited');
  const oomMeta = JSON.parse(await readFile(join(oomRes.directory, 'run.json'), 'utf8'));
  assert.equal(oomMeta.execution_telemetry.resources.oom_killed.value, true);
  assert.equal(oomMeta.execution_telemetry.resources.oom_scope.value, 'session');

  // 3. Graceful cancel on user abort -> void (interrupted) + cancel() & destroy() invoked
  let cancelCalled = false;
  const abortCtrl = new AbortController();
  const cancelExec = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    createContainer: async () => 'c'.repeat(64),
    attachContainer: () => createMockBuiltinWorkerStream({ exitCode: 0 }),
    stopContainer: async () => { cancelCalled = true; },
    removeContainer: async () => {},
    inspectContainerState: async () => ({ kind: 'not_found' }),
  });
  const cancelRes = await runBench(inputs, {
    out: tmp,
    image: IMAGE_A,
    executor: cancelExec,
    signal: abortCtrl.signal,
    infer: async (_h, sig) => {
      abortCtrl.abort();
      sig.throwIfAborted();
    },
  });
  assert.equal(cancelRes.status, 'void');
  assert.equal(cancelRes.reason, 'interrupted');
  assert.equal(cancelCalled, true);

  // 4. Unconfirmed destroy() -> SandboxCleanupError -> cleanup_pending / sandbox_cleanup_failed
  const states = [];
  const stickyCleanupExec = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    createContainer: async () => 'd'.repeat(64),
    attachContainer: () => createMockBuiltinWorkerStream({ exitCode: 0 }),
    removeContainer: async () => { throw new Error('daemon hung on rm'); },
    inspectContainerState: async () => ({ kind: 'not_found' }),
  });
  const cleanupRes = await runBench(inputs, {
    out: tmp,
    image: IMAGE_A,
    executor: stickyCleanupExec,
    onLifecycleState: s => states.push(s),
    infer: async () => ({ model, status: 'completed', output: [{ type: 'function_call', call_id: 'f1', name: 'finish', arguments: '{}' }] }),
    signal: new AbortController().signal,
  });
  assert.equal(cleanupRes.status, 'void');
  assert.equal(cleanupRes.reason, 'sandbox_cleanup_failed');
  assert.equal(states.at(-1), 'cleanup_pending');

  // 5. Per-handle reconcile(): alive / stopped / uncertain
  const handle = {
    backend: 'docker',
    run_id: randomUUID(),
    sandbox_instance_id: 'e'.repeat(64),
    session_domain_id: 'e'.repeat(64),
    topology: 'container_1to1',
    prepared_at: new Date().toISOString(),
  };
  let inspectOutcome = { kind: 'found', running: true, exitCode: 0, oomKilled: false };
  const recExec = new DockerExecutor({
    inspectContainerState: async () => inspectOutcome,
  });
  assert.equal((await recExec.reconcile({ mode: 'handle', handle }, new AbortController().signal)).results[0].status, 'alive');
  inspectOutcome = { kind: 'not_found' };
  assert.equal((await recExec.reconcile({ mode: 'handle', handle }, new AbortController().signal)).results[0].status, 'stopped');
  inspectOutcome = { kind: 'error', error: new Error('socket timeout') };
  assert.equal((await recExec.reconcile({ mode: 'handle', handle }, new AbortController().signal)).results[0].status, 'uncertain');

  // 6. Queue admission halt on sandbox_cleanup_failed + reconcile() recovery -> interrupted (executor_lost)
  const assets = join(tmp, 'assets');
  const queueRoot = join(tmp, 'runs');
  await cp(resolve('examples/demo'), assets, { recursive: true });
  const plan = await makePlan({
    schema_version: 2,
    cells: [{ agent: 'agent.json', contest: 'contest.json', repeats: 2 }],
  }, assets, async () => IMAGE_A);
  const batch = await enqueue(queueRoot, plan);

  let execCalls = 0;
  await assert.rejects(
    dispatch(queueRoot, batch.id, new AbortController().signal, {
      preflight: async () => {},
      execute: async (_p, _j, opts) => {
        execCalls++;
        return { runId: opts.runId, directory: join(opts.out, opts.runId), status: 'void', reason: 'sandbox_cleanup_failed' };
      },
    }),
    /Could not confirm cleanup/,
  );
  assert.equal(execCalls, 1, 'queue must halt admissions immediately on sandbox_cleanup_failed');
  const stuckBatch = await getBatch(queueRoot, batch.id);
  assert.equal(stuckBatch.jobs[0].status, 'running');
  assert.equal(stuckBatch.jobs[0].reason, 'sandbox_cleanup_failed');

  // Next dispatch with uncertain reconcile MUST refuse admission!
  const uncertainReconcileExec = {
    describe: async () => { throw new Error('unused'); },
    prepare: async () => { throw new Error('unused'); },
    start: async () => { throw new Error('unused'); },
    events: async function* () {},
    cancel: async () => {},
    collect: async () => { throw new Error('unused'); },
    destroy: async () => { throw new Error('unused'); },
    reconcile: async (spec) => ({
      results: spec.mode === 'workspace' ? spec.run_ids.map(r => ({ run_id: r, status: 'uncertain', cleaned: false })) : [],
    }),
  };
  await assert.rejects(
    dispatch(queueRoot, batch.id, new AbortController().signal, {
      preflight: async () => {},
      executor: uncertainReconcileExec,
      execute: async () => assert.fail('must not admit job while reconcile is uncertain'),
    }),
    SandboxCleanupError,
  );

  // Once reconcile confirms removal, stale job becomes interrupted (executor_lost) and job 2 runs!
  const reconciledRuns = [];
  const healthyReconcileExec = {
    ...uncertainReconcileExec,
    reconcile: async (spec) => {
      if (spec.mode === 'workspace') reconciledRuns.push(...spec.run_ids);
      return {
        results: spec.mode === 'workspace' ? spec.run_ids.map(r => ({ run_id: r, status: 'stopped', cleaned: true })) : [],
      };
    },
  };
  const resumed = await dispatch(queueRoot, batch.id, new AbortController().signal, {
    preflight: async () => {},
    executor: healthyReconcileExec,
    execute: async (_p, _j, opts) => ({ runId: opts.runId, directory: join(opts.out, opts.runId), status: 'completed', reason: 'finish' }),
  });
  assert.deepEqual(reconciledRuns, [stuckBatch.jobs[0].run_id]);
  assert.equal(resumed.jobs[0].status, 'interrupted');
  assert.equal(resumed.jobs[0].reason, 'executor_lost');
  assert.equal(resumed.jobs[1].status, 'completed');

  // 7. Shared-VM blast-radius coordinator
  const coord = new SharedVmBlastRadiusCoordinator();
  const faultsA = [];
  const faultsB = [];
  const hA1 = { backend: 'vexelos-vm', run_id: randomUUID(), sandbox_instance_id: 'vm-A', session_domain_id: '101', topology: 'shared_vm_multi_domain', prepared_at: new Date().toISOString() };
  const hA2 = { backend: 'vexelos-vm', run_id: randomUUID(), sandbox_instance_id: 'vm-A', session_domain_id: '102', topology: 'shared_vm_multi_domain', prepared_at: new Date().toISOString() };
  const hB1 = { backend: 'vexelos-vm', run_id: randomUUID(), sandbox_instance_id: 'vm-B', session_domain_id: '201', topology: 'shared_vm_multi_domain', prepared_at: new Date().toISOString() };
  coord.register({ handle: hA1, onFault: n => { faultsA.push(n); } });
  coord.register({ handle: hA2, onFault: n => { faultsA.push(n); } });
  coord.register({ handle: hB1, onFault: n => { faultsB.push(n); } });

  // Unconfirmed teardown throws SandboxCleanupError
  await assert.rejects(
    coord.propagateFatalBackendFault('vm-A', 'kernel_panic', async () => false),
    SandboxCleanupError,
  );
  assert.equal(faultsA.length, 2);
  assert.ok(faultsA.every(f => f.status === 'void' && f.reason === 'sandbox_exited' && f.telemetry_status === 'unavailable_crash'));
  assert.equal(faultsB.length, 0, 'fatal fault on vm-A must never touch sessions on vm-B');

  // Confirmed teardown removes vm-A sessions
  let tornDownId = '';
  const outcome = await coord.propagateFatalBackendFault('vm-A', 'qemu_exit', async id => { tornDownId = id; return true; });
  assert.equal(tornDownId, 'vm-A');
  assert.equal(outcome.vm_destroyed, true);
  assert.deepEqual(outcome.affected_session_domain_ids, ['101', '102']);
  assert.equal(coord.listCoResident('vm-A').length, 0);
  assert.equal(coord.listCoResident('vm-B').length, 1);

  // 8. P1 #4: DockerExecutor bounds buffered stdout/stderr chunks while preserving all lifecycle events
  let emitStdout;
  let emitStderr;
  let resolveBoundedExit;
  const boundedExec = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    maxOutputBufferBytes: 1024,
    maxOutputBufferEvents: 4,
    createContainer: async () => '9'.repeat(64),
    attachContainer: (_id, _cid, opts) => {
      emitStdout = opts.onStdout;
      emitStderr = opts.onStderr;
      return {
        input: new PassThrough(),
        frames: (async function* () {})(),
        exited: new Promise(r => { resolveBoundedExit = r; }),
        stop: async () => {},
        close: async () => {},
        cleanupStreams: () => {},
      };
    },
    removeContainer: async () => {},
  });
  const prepBounded = await boundedExec.prepare({
    run_id: randomUUID(),
    harness: 'codex',
    harness_version: '0.170.0',
    image_or_rootfs: IMAGE_A,
    pdf_path: '/tmp/sample.pdf',
    protocol_fingerprint: PROTO_SHA,
    resource_limits: { memory: '256m', cpus: '1', pids: 64, workspace: '32m' },
  }, new AbortController().signal);
  await boundedExec.start(prepBounded.handle, {}, new AbortController().signal);
  // Flood 100 chunks x 256 B = 25 KiB with no active subscriber
  for (let i = 0; i < 50; i++) {
    emitStdout(Buffer.alloc(256, 0x41));
    emitStderr(Buffer.alloc(256, 0x42));
  }
  resolveBoundedExit(0);
  await new Promise(r => setImmediate(r));
  await boundedExec.destroy(prepBounded.handle);
  // Re-test with a consumer reading before destroy (destroy removes session map entry):
  const boundedExec2 = new DockerExecutor({
    dockerServerVersion: async () => '27.0.0',
    maxOutputBufferBytes: 1024,
    maxOutputBufferEvents: 4,
    createContainer: async () => '8'.repeat(64),
    attachContainer: (_id, _cid, opts) => {
      emitStdout = opts.onStdout;
      emitStderr = opts.onStderr;
      return {
        input: new PassThrough(),
        frames: (async function* () {})(),
        exited: new Promise(r => { resolveBoundedExit = r; }),
        stop: async () => {},
        close: async () => {},
        cleanupStreams: () => {},
      };
    },
    removeContainer: async () => {},
  });
  const prepBounded2 = await boundedExec2.prepare({
    run_id: randomUUID(),
    harness: 'codex',
    harness_version: '0.170.0',
    image_or_rootfs: IMAGE_A,
    pdf_path: '/tmp/sample.pdf',
    protocol_fingerprint: PROTO_SHA,
    resource_limits: { memory: '256m', cpus: '1', pids: 64, workspace: '32m' },
  }, new AbortController().signal);
  await boundedExec2.start(prepBounded2.handle, {}, new AbortController().signal);
  for (let i = 0; i < 50; i++) {
    emitStdout(Buffer.alloc(256, 0x41));
    emitStderr(Buffer.alloc(256, 0x42));
  }
  resolveBoundedExit(0);
  await new Promise(r => setImmediate(r));
  const collectedEvents = [];
  const evAbort = new AbortController();
  const evLoop = (async () => {
    for await (const ev of boundedExec2.events(prepBounded2.handle, { signal: evAbort.signal })) {
      collectedEvents.push(ev);
      if (ev.type === 'state_changed' && ev.state === 'terminal') break;
    }
  })();
  await boundedExec2.destroy(prepBounded2.handle);
  await evLoop;
  const outputEvents = collectedEvents.filter(e => e.type === 'stdout' || e.type === 'stderr');
  const outputBytes = outputEvents.reduce((sum, e) => sum + e.chunk.byteLength, 0);
  assert.ok(outputEvents.length <= 4, `expected <= 4 buffered output events, got ${outputEvents.length}`);
  assert.ok(outputBytes <= 1024, `expected <= 1024 buffered output bytes, got ${outputBytes}`);
  const lifecycleStatesSeen = collectedEvents.filter(e => e.type === 'state_changed').map(e => e.state);
  assert.deepEqual(lifecycleStatesSeen, ['preparing', 'running', 'terminal']);
  assert.ok(collectedEvents.some(e => e.type === 'exited' && e.exit_code === 0));

  // 9. Hardening #11: non-Docker collect() failure falls back to unavailable_crash AND unreached settle_ms is absent (not fake 0)
  const crashCollectExec = {
    async describe() {
      return {
        backend: 'vexelos-vm',
        backend_version: '0.1.0',
        abi_profile: 'vexelos-x86_64-musl-abi-v1',
        platform: 'linux/x64',
        capabilities: {
          multi_session_shared_host: false,
          execution_receipt_v1: true,
          domain_cpu_stats_v1: true,
          host_cpu_steal: true,
          reconcile_after_restart: true,
          broker_fd_v1: true,
          uds_channels: false,
          graceful_stop_signal: true,
          session_archive_stream: false,
          max_concurrent_sessions: 1,
        },
      };
    },
    async prepare(spec) {
      const handle = {
        backend: 'vexelos-vm',
        run_id: spec.run_id,
        sandbox_instance_id: 'vm-crash-1',
        session_domain_id: '42',
        topology: 'vm_1to1',
        prepared_at: new Date().toISOString(),
      };
      const fingerprint = computeEnvironmentFingerprint({
        backend: 'vexelos-vm',
        backend_version: '0.1.0',
        kernel_sha: KERNEL_A,
        image_or_rootfs_sha: spec.image_or_rootfs,
        abi_profile: 'vexelos-x86_64-musl-abi-v1',
        topology: 'vm_1to1',
        harness_version: spec.harness_version,
        toolchain_version: null,
        resource_limits: spec.resource_limits,
        protocol_fingerprint: spec.protocol_fingerprint,
      });
      return { handle, fingerprint, prepare_ms: 5 };
    },
    async start(h) {
      const w = createMockBuiltinWorkerStream({ exitCode: 0 });
      return { handle: h, started_at: new Date().toISOString(), input: w.input, frames: w.frames, exited: w.exited };
    },
    async *events() {},
    async cancel() {},
    async collect() {
      throw new Error('QEMU crashed before terminal receipt');
    },
    async destroy(h) {
      return { confirmed: true, handle: h, destroyed_at: new Date().toISOString() };
    },
    async reconcile() { return { results: [] }; },
  };
  const crashCollectRes = await runBench(inputs, {
    out: tmp,
    image: IMAGE_A,
    executor: crashCollectExec,
    infer: async () => ({ model, status: 'completed', output: [{ type: 'function_call', call_id: 'f1', name: 'finish', arguments: '{}' }] }),
    signal: new AbortController().signal,
  });
  const crashRunMeta = JSON.parse(await readFile(join(crashCollectRes.directory, 'run.json'), 'utf8'));
  assert.equal(crashRunMeta.execution_telemetry.resources.exit_code.status, 'unavailable_crash');
  assert.equal(crashRunMeta.execution_telemetry.resources.exit_code.value, null);
  assert.equal(crashRunMeta.execution_telemetry.receipt.receipt_sha256.status, 'unavailable_crash');
  assert.equal(crashRunMeta.execution_telemetry.wall_clock.settle_ms.status, 'absent');
  assert.equal(crashRunMeta.execution_telemetry.wall_clock.settle_ms.value, null);
});

test('INPUT_FILE_PUT locks LE offsets, UTF-8 paths and data digest', () => {
  const data = Buffer.from([0, 0xff, 1]);
  const path = '例/a';
  const raw = encodeInputFilePutPayload(path, data, 0o600);
  assert.deepEqual(raw, Buffer.concat([
    Buffer.from([5, 0, 128, 1, 0, 0]), createHash('sha256').update(data).digest(), Buffer.from(path), data,
  ]));
  assert.deepEqual(decodeInputFilePutPayload(raw), { relPath: path, mode: 0o600, data });
  assert.equal(decodeInputFilePutPayload(encodeInputFilePutPayload('文'.repeat(30), data)).mode, 0o644);
  for (const bad of ['', '/a', 'a//b', 'a/', './a', 'a/../b', 'a/.', '..', 'a\0', '文'.repeat(31)]) {
    assert.throws(() => encodeInputFilePutPayload(bad, data), VxCrProtocolError);
    const header = Buffer.from(raw.subarray(0, 38));
    header.writeUInt16LE(Buffer.byteLength(bad));
    assert.throws(() => decodeInputFilePutPayload(Buffer.concat([header, Buffer.from(bad), data])), VxCrProtocolError);
  }
  for (const offset of [6, 38, raw.length - 1]) {
    const corrupt = Buffer.from(raw);
    corrupt[offset] ^= 255;
    assert.throws(() => decodeInputFilePutPayload(corrupt), VxCrProtocolError);
  }
  for (const n of [0, 37, 42]) assert.throws(() => decodeInputFilePutPayload(raw.subarray(0, n)), VxCrProtocolError);
});

test('domain-zero flow control acknowledges before EOF and consumes only FRAME_ACK', () => {
  assert.equal(VXCR_FRAME_ACK_PAYLOAD_BYTES, 8);
  assert.equal(VXCR_FLAGS_KNOWN, 7);
  const events = [];
  const decoder = new VxCrChunkReassembler({
    requireNonZeroBootId: true, consumeFrameAck: true,
    onFrameAckRequired: (seq, h) => events.push(['tx', seq, h.flags]),
    onFrameAck: (seq, h) => events.push(['rx', seq, h.seq]),
  });
  const frame = (seq, flags, boot_id = 7n) => encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.SESSION_PREPARE, session_domain_id: 0n, seq, flags, boot_id,
  }, Buffer.from('a'));
  const ack = (seq, ack_seq) => encodeVxCrFrameAck({ seq, ack_seq, boot_id: 7n });
  assert.equal(decoder.getLastAckSeq(), 0n);
  assert.equal(decoder.getLockedBootId(), null);
  assert.deepEqual(decoder.pushBytes(frame(1n, 2)), []);
  assert.deepEqual(events, [['tx', 1n, 2]]);
  assert.equal(decoder.ingestFrame(decodeVxCrFrame(ack(2n, 8n))), null);
  assert.deepEqual(decoder.pushBytes(ack(3n, 7n)), []);
  assert.equal(decoder.pushBytes(frame(4n, 7))[0].payload.toString(), 'aa');
  decoder.pushBytes(frame(5n, 1));
  assert.deepEqual(events, [['tx', 1n, 2], ['rx', 8n, 2n], ['rx', 7n, 3n], ['tx', 4n, 7], ['tx', 5n, 1]]);
  assert.equal(decoder.getLastAckSeq(), 8n);
  assert.equal(decoder.getExpectedSeq(), 6n);
  assert.equal(decoder.getLockedBootId(), 7n);
  assert.throws(() => decoder.pushBytes(encodeVxCrFrameAck({ seq: 6n, ack_seq: 9n, boot_id: 8n })), /boot_id/);
  assert.throws(() => new VxCrChunkReassembler({ requireNonZeroBootId: true }).pushBytes(frame(1n, 0, 0n)), /boot_id/);
  assert.throws(() => frame(1n, 8), /flags/);
  const unknown = frame(1n, 0);
  unknown.writeUInt32LE(8, 8);
  unknown.writeUInt32LE(crc32Ieee(unknown.subarray(0, -4)), unknown.length - 4);
  assert.throws(() => decodeVxCrFrame(unknown), /flags/);
});
