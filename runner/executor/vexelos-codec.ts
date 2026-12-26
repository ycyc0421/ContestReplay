import { createHash } from 'node:crypto';
import {
  VXCR_MAX_FRAME_PAYLOAD_BYTES,
  VXCR_MAX_REASSEMBLED_BYTES,
  type ExecutionTopology,
} from './types.js';
import {
  buildGuestDiagTelemetry,
  buildHostModelTelemetry,
  buildHostToolsTelemetry,
  buildHostWallClock,
  metricAbsent,
  metricOk,
  metricUnknown,
  oomScopes,
  telemetryProjectionV1Schema,
  type HostTelemetryMeasurements,
  type OomScope,
  type TelemetryProjectionV1,
} from './telemetry.js';

// --- Binary Layout Constants (Locked v1, all little-endian) ---

export const EXECUTION_RECEIPT_BYTES = 72;
export const DOMAIN_CPU_STATS_BYTES = 56;
export const DOMAIN_CPU_STATS_VERSION = 1;
export const VEXELOS_PAGE_BYTES = 4_096n;

// ExecutionReceipt.flags (u32 @ offset 24)
export const RECEIPT_FLAG_OOM_HIT = 1 << 0;
export const RECEIPT_FLAG_ABORTED = 1 << 1;
export const RECEIPT_FLAG_CONFLICT_LOST = 1 << 2;
export const RECEIPT_FLAG_COMMITTED = 1 << 3;
export const RECEIPT_FLAG_ORPHANS_REAPED = 1 << 4;
export const RECEIPT_FLAG_EXITED = 1 << 5;

// DomainCpuStats.flags (u32 @ offset 52)
export const CPU_STATS_FLAG_FROZEN = 1 << 0;
export const CPU_STATS_FLAG_ACCOUNTING_ENABLED = 1 << 1;
export const CPU_STATS_FLAG_HIERARCHICAL_SCHED = 1 << 2;
export const CPU_STATS_FLAG_CLOCK_ANOMALY = 1 << 3;

// VxCrFrameHeader (40 bytes, little-endian) + payload + crc32_ieee (4 bytes, little-endian)
export const VXCR_MAGIC = 0x56584352; // "VXCR"
export const VXCR_VERSION = 1;
export const VXCR_HEADER_BYTES = 40;
export const VXCR_CRC_BYTES = 4;

export const VXCR_FLAG_ACK_REQ = 1 << 0;
export const VXCR_FLAG_STREAM_CHUNK = 1 << 1;
export const VXCR_FLAG_STREAM_EOF = 1 << 2;

export const VXCR_MSG_TYPE = Object.freeze({
  // Control plane (0x01xx)
  HELLO_REQ: 0x0100,
  HELLO_ACK: 0x0101,
  SESSION_PREPARE: 0x0102,
  SESSION_START: 0x0103,
  SESSION_STARTED: 0x0104,
  SESSION_CANCEL: 0x0105,
  SESSION_CANCEL_ACK: 0x0106,
  INPUT_FILE_PUT: 0x0108,
  INPUT_FILE_PUT_ACK: 0x0109,
  FRAME_ACK: 0x010f,
  RECEIPT_SNAPSHOT: 0x0110,
  SESSION_EXITED: 0x0111,
  SESSION_DESTROY: 0x0112,
  DESTROY_CONFIRMED: 0x0113,
  SESSION_QUERY: 0x0114,
  QUERY_ACK: 0x0115,
  // Data plane (0x02xx, MUST have session_domain_id !== 0n)
  BROKER_IPC_MSG: 0x0201,
  STDOUT_CHUNK: 0x0210,
  STDERR_CHUNK: 0x0211,
} as const);

export type VxCrMsgType = (typeof VXCR_MSG_TYPE)[keyof typeof VXCR_MSG_TYPE];

const VALID_MSG_TYPES = new Set<number>(Object.values(VXCR_MSG_TYPE));

export class VxCrProtocolError extends Error {
  readonly code = 'sandbox_protocol_error' as const;
  constructor(message: string) {
    super(message);
    this.name = 'VxCrProtocolError';
  }
}

// --- 72-byte ExecutionReceipt (little-endian) ---

export interface ExecutionReceiptV1 {
  domain_id: bigint; // u64 @ 0
  branch_id: bigint; // u64 @ 8
  exit_code: bigint; // i64 @ 16
  flags: number; // u32 @ 24
  files_created: number; // u32 @ 28
  files_modified: number; // u32 @ 32
  files_deleted: number; // u32 @ 36
  peak_pages: bigint; // u64 @ 40 (4 KiB pages)
  cpu_cycles: bigint; // u64 @ 48 (wall TSC delta -> guest_elapsed_tsc_cycles; NEVER real CPU)
  sec_denies: number; // u32 @ 56
  orphans_reaped: number; // u32 @ 60
  branch_gen: bigint; // u64 @ 64
}

export function encodeExecutionReceipt(receipt: ExecutionReceiptV1): Buffer {
  const buf = Buffer.alloc(EXECUTION_RECEIPT_BYTES);
  buf.writeBigUInt64LE(receipt.domain_id, 0);
  buf.writeBigUInt64LE(receipt.branch_id, 8);
  buf.writeBigInt64LE(receipt.exit_code, 16);
  buf.writeUInt32LE(receipt.flags >>> 0, 24);
  buf.writeUInt32LE(receipt.files_created >>> 0, 28);
  buf.writeUInt32LE(receipt.files_modified >>> 0, 32);
  buf.writeUInt32LE(receipt.files_deleted >>> 0, 36);
  buf.writeBigUInt64LE(receipt.peak_pages, 40);
  buf.writeBigUInt64LE(receipt.cpu_cycles, 48);
  buf.writeUInt32LE(receipt.sec_denies >>> 0, 56);
  buf.writeUInt32LE(receipt.orphans_reaped >>> 0, 60);
  buf.writeBigUInt64LE(receipt.branch_gen, 64);
  return buf;
}

export function decodeExecutionReceipt(buf: Uint8Array): ExecutionReceiptV1 {
  if (buf.byteLength !== EXECUTION_RECEIPT_BYTES) {
    throw new VxCrProtocolError(
      `Invalid ExecutionReceipt length: expected ${EXECUTION_RECEIPT_BYTES} bytes, got ${buf.byteLength}`,
    );
  }
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    domain_id: view.readBigUInt64LE(0),
    branch_id: view.readBigUInt64LE(8),
    exit_code: view.readBigInt64LE(16),
    flags: view.readUInt32LE(24),
    files_created: view.readUInt32LE(28),
    files_modified: view.readUInt32LE(32),
    files_deleted: view.readUInt32LE(36),
    peak_pages: view.readBigUInt64LE(40),
    cpu_cycles: view.readBigUInt64LE(48),
    sec_denies: view.readUInt32LE(56),
    orphans_reaped: view.readUInt32LE(60),
    branch_gen: view.readBigUInt64LE(64),
  };
}

// --- 56-byte DomainCpuStats (little-endian, version === 1) ---

export interface DomainCpuStatsV1 {
  version: number; // u32 @ 0 (must be 1)
  reserved: number; // u32 @ 4
  runtime_cycles: bigint; // u64 @ 8 -> guest_oncpu_cycles
  runnable_wait_cycles: bigint; // u64 @ 16 -> guest_runnable_wait_cycles
  context_switches: bigint; // u64 @ 24
  migrations: bigint; // u64 @ 32
  cpu_weight: number; // u32 @ 40
  pip_boost_events: number; // u32 @ 44
  active_tasks_peak: number; // u32 @ 48
  flags: number; // u32 @ 52
}

export function encodeDomainCpuStats(stats: DomainCpuStatsV1): Buffer {
  if (stats.version !== DOMAIN_CPU_STATS_VERSION) {
    throw new VxCrProtocolError(`Unsupported DomainCpuStats version: ${stats.version}`);
  }
  const buf = Buffer.alloc(DOMAIN_CPU_STATS_BYTES);
  buf.writeUInt32LE(stats.version >>> 0, 0);
  buf.writeUInt32LE(stats.reserved >>> 0, 4);
  buf.writeBigUInt64LE(stats.runtime_cycles, 8);
  buf.writeBigUInt64LE(stats.runnable_wait_cycles, 16);
  buf.writeBigUInt64LE(stats.context_switches, 24);
  buf.writeBigUInt64LE(stats.migrations, 32);
  buf.writeUInt32LE(stats.cpu_weight >>> 0, 40);
  buf.writeUInt32LE(stats.pip_boost_events >>> 0, 44);
  buf.writeUInt32LE(stats.active_tasks_peak >>> 0, 48);
  buf.writeUInt32LE(stats.flags >>> 0, 52);
  return buf;
}

export function decodeDomainCpuStats(buf: Uint8Array): DomainCpuStatsV1 {
  if (buf.byteLength !== DOMAIN_CPU_STATS_BYTES) {
    throw new VxCrProtocolError(
      `Invalid DomainCpuStats length: expected ${DOMAIN_CPU_STATS_BYTES} bytes, got ${buf.byteLength}`,
    );
  }
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = view.readUInt32LE(0);
  if (version !== DOMAIN_CPU_STATS_VERSION) {
    throw new VxCrProtocolError(`Unsupported DomainCpuStats version: expected ${DOMAIN_CPU_STATS_VERSION}, got ${version}`);
  }
  return {
    version,
    reserved: view.readUInt32LE(4),
    runtime_cycles: view.readBigUInt64LE(8),
    runnable_wait_cycles: view.readBigUInt64LE(16),
    context_switches: view.readBigUInt64LE(24),
    migrations: view.readBigUInt64LE(32),
    cpu_weight: view.readUInt32LE(40),
    pip_boost_events: view.readUInt32LE(44),
    active_tasks_peak: view.readUInt32LE(48),
    flags: view.readUInt32LE(52),
  };
}

// --- VexelOS Receipt -> TelemetryProjectionV1 Projection ---

export interface ProjectVexelReceiptInput {
  run_id: string;
  sandbox_instance_id: string;
  session_id?: string;
  topology: ExecutionTopology;
  receipt: ExecutionReceiptV1 | Uint8Array;
  cpuStats: DomainCpuStatsV1 | Uint8Array;
  clock_khz?: number | null;
  oom_scope?: OomScope;
  session_peak_pages?: bigint | number | null;
  tool_peak_pages?: bigint | number | null;
  receipt_sha256?: string;
  host_user_ms?: number | null;
  host_system_ms?: number | null;
  host_cpu_steal_ms?: number | null;
  host?: HostTelemetryMeasurements;
}

function cyclesToNs(cycles: bigint, clockKhz: number): number {
  // clock_khz = cycles per millisecond => 1 cycle = 1_000_000 / clock_khz ns
  return Number((cycles * 1_000_000n) / BigInt(Math.trunc(clockKhz)));
}

export function projectVexelReceiptToTelemetry(input: ProjectVexelReceiptInput): TelemetryProjectionV1 {
  const rawReceiptBytes = input.receipt instanceof Uint8Array
    ? Buffer.from(input.receipt.buffer, input.receipt.byteOffset, input.receipt.byteLength)
    : encodeExecutionReceipt(input.receipt);
  const receipt = input.receipt instanceof Uint8Array ? decodeExecutionReceipt(input.receipt) : input.receipt;

  const rawCpuBytes = input.cpuStats instanceof Uint8Array
    ? Buffer.from(input.cpuStats.buffer, input.cpuStats.byteOffset, input.cpuStats.byteLength)
    : encodeDomainCpuStats(input.cpuStats);
  const cpuStats = input.cpuStats instanceof Uint8Array ? decodeDomainCpuStats(input.cpuStats) : input.cpuStats;

  const receiptSha = input.receipt_sha256
    ?? `sha256:${createHash('sha256').update(rawReceiptBytes).update(rawCpuBytes).digest('hex')}`;

  const truncatedClockKhz = typeof input.clock_khz === 'number' && Number.isFinite(input.clock_khz)
    ? Math.trunc(input.clock_khz)
    : 0;
  const validClockKhz = truncatedClockKhz > 0 ? truncatedClockKhz : null;

  const oomHit = Boolean(receipt.flags & RECEIPT_FLAG_OOM_HIT);
  const resolvedOomScope: OomScope = input.oom_scope !== undefined
    ? (oomScopes as readonly string[]).includes(input.oom_scope)
      ? input.oom_scope
      : (() => { throw new VxCrProtocolError(`Invalid oom_scope: ${String(input.oom_scope)}`); })()
    : oomHit
      ? 'unknown'
      : 'none';

  const isSharedVm = input.topology === 'shared_vm_multi_domain';
  const hostUser = !isSharedVm && typeof input.host_user_ms === 'number' && Number.isFinite(input.host_user_ms)
    ? metricOk(Math.round(input.host_user_ms), 'ms', 'host_measured', 'host.vmm')
    : metricUnknown('ms', 'host_measured', isSharedVm ? 'shared_vm.unattributable' : 'host.vmm');
  const hostSystem = !isSharedVm && typeof input.host_system_ms === 'number' && Number.isFinite(input.host_system_ms)
    ? metricOk(Math.round(input.host_system_ms), 'ms', 'host_measured', 'host.vmm')
    : metricUnknown('ms', 'host_measured', isSharedVm ? 'shared_vm.unattributable' : 'host.vmm');
  const hostSteal = typeof input.host_cpu_steal_ms === 'number' && Number.isFinite(input.host_cpu_steal_ms)
    ? metricOk(Math.round(input.host_cpu_steal_ms), 'ms', 'host_measured', 'host.vmm')
    : metricUnknown('ms', 'host_measured', 'host.vmm');

  const sessionPages = input.session_peak_pages !== undefined && input.session_peak_pages !== null
    ? Number(input.session_peak_pages)
    : Number(receipt.peak_pages);
  const toolPages = input.tool_peak_pages !== undefined && input.tool_peak_pages !== null
    ? metricOk(Number(input.tool_peak_pages), 'pages', 'kernel_receipt', 'vexel.broker')
    : metricUnknown('pages', 'kernel_receipt', 'vexel.broker');

  const domainIdStr = receipt.domain_id.toString();

  return telemetryProjectionV1Schema.parse({
    schema_version: 1,
    identity: {
      run_id: input.run_id,
      backend: 'vexelos-vm',
      sandbox_instance_id: input.sandbox_instance_id,
      session_id: input.session_id ?? domainIdStr,
      domain_id: domainIdStr,
    },
    wall_clock: buildHostWallClock(input.host),
    model: buildHostModelTelemetry(input.host),
    cpu: {
      host_user_ms: hostUser,
      host_system_ms: hostSystem,
      host_cpu_steal_ms: hostSteal,
      guest_oncpu_cycles: metricOk(Number(cpuStats.runtime_cycles), 'cycles', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      guest_runnable_wait_cycles: metricOk(Number(cpuStats.runnable_wait_cycles), 'cycles', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      clock_khz: validClockKhz !== null
        ? metricOk(validClockKhz, 'kHz', 'kernel_receipt', 'vexel.broker')
        : metricUnknown('kHz', 'kernel_receipt', 'vexel.broker'),
      domain_run_ns: validClockKhz !== null
        ? metricOk(cyclesToNs(cpuStats.runtime_cycles, validClockKhz), 'ns', 'kernel_receipt', 'vexel.domain_cpu_stats')
        : metricUnknown('ns', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      domain_ready_wait_ns: validClockKhz !== null
        ? metricOk(cyclesToNs(cpuStats.runnable_wait_cycles, validClockKhz), 'ns', 'kernel_receipt', 'vexel.domain_cpu_stats')
        : metricUnknown('ns', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      domain_blocked_ns: metricAbsent('ns', 'kernel_receipt', 'vexelos.v1'),
      domain_preemptions: metricAbsent('count', 'kernel_receipt', 'vexelos.v1'),
      context_switches: metricOk(Number(cpuStats.context_switches), 'count', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      migrations: metricOk(Number(cpuStats.migrations), 'count', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      cpu_weight: metricOk(cpuStats.cpu_weight, 'weight', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      pip_boost_events: metricOk(cpuStats.pip_boost_events, 'count', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      active_tasks_peak: metricOk(cpuStats.active_tasks_peak, 'count', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      clock_anomaly_flags: metricOk(cpuStats.flags & CPU_STATS_FLAG_CLOCK_ANOMALY, 'bitmask', 'kernel_receipt', 'vexel.domain_cpu_stats'),
      guest_elapsed_tsc_cycles: metricOk(Number(receipt.cpu_cycles), 'cycles', 'kernel_receipt', 'vexel.receipt.tsc_wall'),
    },
    resources: {
      peak_memory_bytes: metricOk(Number(receipt.peak_pages * VEXELOS_PAGE_BYTES), 'bytes', 'kernel_receipt', 'vexel.receipt'),
      session_peak_pages: metricOk(sessionPages, 'pages', 'kernel_receipt', 'vexel.broker'),
      tool_peak_pages: toolPages,
      oom_killed: metricOk(oomHit, 'boolean', 'kernel_receipt', 'vexel.receipt'),
      oom_scope: metricOk(resolvedOomScope, 'enum', 'kernel_receipt', 'vexel.broker'),
      exit_code: metricOk(Number(receipt.exit_code), 'exit_code', 'kernel_receipt', 'vexel.receipt'),
      orphans_reaped: metricOk(receipt.orphans_reaped, 'count', 'kernel_receipt', 'vexel.receipt'),
      files_created: metricOk(receipt.files_created, 'count', 'kernel_receipt', 'vexel.receipt'),
      files_modified: metricOk(receipt.files_modified, 'count', 'kernel_receipt', 'vexel.receipt'),
      files_deleted: metricOk(receipt.files_deleted, 'count', 'kernel_receipt', 'vexel.receipt'),
    },
    security: {
      security_deny_count: metricOk(receipt.sec_denies, 'count', 'kernel_receipt', 'vexel.receipt'),
    },
    tools: buildHostToolsTelemetry(input.host),
    receipt: {
      present: true,
      receipt_version: metricOk(cpuStats.version, 'version', 'kernel_receipt', 'vexel.receipt'),
      receipt_sha256: metricOk(receiptSha, 'sha256', 'host_measured', 'vexel.receipt'),
    },
    guest_diag: buildGuestDiagTelemetry(input.host),
  });
}

// --- Pure TS IEEE 802.3 CRC-32 ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : (c >>> 1) >>> 0;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Ieee(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = (CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- 40-byte VxCrFrameHeader + Payload + CRC32 Codec ---

export interface VxCrFrameHeader {
  magic: number; // u32 = 0x56584352 ("VXCR")
  version: number; // u16 = 1
  msg_type: VxCrMsgType; // u16
  flags: number; // u32
  payload_len: number; // u32 <= 65_536
  boot_id: bigint; // u64
  session_domain_id: bigint; // u64 (0 for VM-level, non-zero for session/data-plane)
  seq: bigint; // u64 (strictly +1 monotonic per direction)
}

export interface VxCrFrame {
  header: VxCrFrameHeader;
  payload: Buffer;
}

function isDataPlaneMsgType(msgType: number): boolean {
  return (msgType & 0xff00) === 0x0200;
}

export const VXCR_FRAME_ACK_PAYLOAD_BYTES = 8;
export const VXCR_FLAGS_KNOWN = VXCR_FLAG_ACK_REQ | VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_STREAM_EOF;

function validateFlags(flags: number): void {
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff_ffff || (flags & ~VXCR_FLAGS_KNOWN) !== 0) {
    throw new VxCrProtocolError('Unknown VXCR flags');
  }
}

function assertPositiveU64(value: bigint, field: string): void {
  if (typeof value !== 'bigint' || value < 1n || value > 0xffff_ffff_ffff_ffffn) {
    throw new VxCrProtocolError(`FRAME_ACK ${field} must be a positive u64`);
  }
}

export function encodeVxCrFrameAckPayload(ackSeq: bigint): Buffer {
  assertPositiveU64(ackSeq, 'ack_seq');
  const payload = Buffer.alloc(VXCR_FRAME_ACK_PAYLOAD_BYTES);
  payload.writeBigUInt64LE(ackSeq);
  return payload;
}

export function decodeVxCrFrameAckPayload(payload: Uint8Array): bigint {
  if (payload.byteLength !== VXCR_FRAME_ACK_PAYLOAD_BYTES) {
    throw new VxCrProtocolError('FRAME_ACK payload_len must be 8');
  }
  const ackSeq = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).readBigUInt64LE();
  assertPositiveU64(ackSeq, 'ack_seq');
  return ackSeq;
}

export function encodeVxCrFrameAckFrame(input: { boot_id: bigint; seq: bigint; ack_seq: bigint }): Buffer {
  return encodeVxCrFrame({
    msg_type: VXCR_MSG_TYPE.FRAME_ACK,
    flags: 0,
    boot_id: input.boot_id,
    session_domain_id: 0n,
    seq: input.seq,
  }, encodeVxCrFrameAckPayload(input.ack_seq));
}

export const encodeVxCrFrameAck = encodeVxCrFrameAckFrame;

function validateFrameAck(
  header: Pick<VxCrFrameHeader, 'session_domain_id' | 'flags' | 'seq'>,
  payload: Uint8Array,
): void {
  if (header.session_domain_id !== 0n) throw new VxCrProtocolError('FRAME_ACK requires session_domain_id=0');
  if (header.flags !== 0) throw new VxCrProtocolError('FRAME_ACK requires flags=0');
  assertPositiveU64(header.seq, 'seq');
  decodeVxCrFrameAckPayload(payload);
}

export function encodeVxCrFrame(
  input: Omit<VxCrFrameHeader, 'magic' | 'version' | 'payload_len'> & { magic?: number; version?: number },
  payload: Uint8Array = Buffer.alloc(0),
): Buffer {
  const magic = input.magic ?? VXCR_MAGIC;
  const version = input.version ?? VXCR_VERSION;
  if (magic !== VXCR_MAGIC) throw new VxCrProtocolError(`Invalid VXCR magic: 0x${magic.toString(16)}`);
  if (version !== VXCR_VERSION) throw new VxCrProtocolError(`Unsupported VXCR version: ${version}`);
  if (!VALID_MSG_TYPES.has(input.msg_type)) {
    throw new VxCrProtocolError(`Unknown VXCR msg_type: 0x${input.msg_type.toString(16)}`);
  }
  validateFlags(input.flags);
  if (input.msg_type === VXCR_MSG_TYPE.FRAME_ACK) validateFrameAck(input, payload);
  if (isDataPlaneMsgType(input.msg_type) && input.session_domain_id === 0n) {
    throw new VxCrProtocolError(`Data-plane msg_type 0x${input.msg_type.toString(16)} requires non-zero session_domain_id`);
  }
  if (payload.byteLength > VXCR_MAX_FRAME_PAYLOAD_BYTES) {
    throw new VxCrProtocolError(
      `VXCR frame payload exceeds ${VXCR_MAX_FRAME_PAYLOAD_BYTES} bytes (got ${payload.byteLength})`,
    );
  }
  const totalLen = VXCR_HEADER_BYTES + payload.byteLength + VXCR_CRC_BYTES;
  const frame = Buffer.alloc(totalLen);
  frame.writeUInt32LE(magic >>> 0, 0);
  frame.writeUInt16LE(version & 0xffff, 4);
  frame.writeUInt16LE(input.msg_type & 0xffff, 6);
  frame.writeUInt32LE(input.flags >>> 0, 8);
  frame.writeUInt32LE(payload.byteLength >>> 0, 12);
  frame.writeBigUInt64LE(input.boot_id, 16);
  frame.writeBigUInt64LE(input.session_domain_id, 24);
  frame.writeBigUInt64LE(input.seq, 32);
  if (payload.byteLength > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, VXCR_HEADER_BYTES);
  }
  const crc = crc32Ieee(frame.subarray(0, VXCR_HEADER_BYTES + payload.byteLength));
  frame.writeUInt32LE(crc, VXCR_HEADER_BYTES + payload.byteLength);
  return frame;
}

export function decodeVxCrFrame(buf: Uint8Array): VxCrFrame & { frameLength: number } {
  if (buf.byteLength < VXCR_HEADER_BYTES + VXCR_CRC_BYTES) {
    throw new VxCrProtocolError(`Truncated VXCR frame: ${buf.byteLength} bytes`);
  }
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.readUInt32LE(0);
  if (magic !== VXCR_MAGIC) {
    throw new VxCrProtocolError(`Invalid VXCR magic: 0x${magic.toString(16)}`);
  }
  const version = view.readUInt16LE(4);
  if (version !== VXCR_VERSION) {
    throw new VxCrProtocolError(`Unsupported VXCR version: ${version}`);
  }
  const msgType = view.readUInt16LE(6);
  if (!VALID_MSG_TYPES.has(msgType)) {
    throw new VxCrProtocolError(`Unknown VXCR msg_type: 0x${msgType.toString(16)}`);
  }
  const flags = view.readUInt32LE(8);
  validateFlags(flags);
  const payloadLen = view.readUInt32LE(12);
  if (payloadLen > VXCR_MAX_FRAME_PAYLOAD_BYTES) {
    throw new VxCrProtocolError(
      `VXCR payload_len ${payloadLen} exceeds max ${VXCR_MAX_FRAME_PAYLOAD_BYTES}`,
    );
  }
  const frameLength = VXCR_HEADER_BYTES + payloadLen + VXCR_CRC_BYTES;
  if (view.byteLength < frameLength) {
    throw new VxCrProtocolError(`Incomplete VXCR frame: need ${frameLength} bytes, have ${view.byteLength}`);
  }
  const expectedCrc = view.readUInt32LE(VXCR_HEADER_BYTES + payloadLen);
  const actualCrc = crc32Ieee(view.subarray(0, VXCR_HEADER_BYTES + payloadLen));
  if (actualCrc !== expectedCrc) {
    throw new VxCrProtocolError(
      `VXCR CRC32 mismatch: expected 0x${expectedCrc.toString(16)}, computed 0x${actualCrc.toString(16)}`,
    );
  }
  const bootId = view.readBigUInt64LE(16);
  const sessionDomainId = view.readBigUInt64LE(24);
  const seq = view.readBigUInt64LE(32);
  if (isDataPlaneMsgType(msgType) && sessionDomainId === 0n) {
    throw new VxCrProtocolError(`Data-plane msg_type 0x${msgType.toString(16)} requires non-zero session_domain_id`);
  }
  const payload = Buffer.from(view.subarray(VXCR_HEADER_BYTES, VXCR_HEADER_BYTES + payloadLen));
  if (msgType === VXCR_MSG_TYPE.FRAME_ACK) {
    validateFrameAck({ session_domain_id: sessionDomainId, flags, seq }, payload);
  }
  return {
    header: {
      magic,
      version,
      msg_type: msgType as VxCrMsgType,
      flags,
      payload_len: payloadLen,
      boot_id: bootId,
      session_domain_id: sessionDomainId,
      seq,
    },
    payload,
    frameLength,
  };
}

/**
 * Splits a logical payload (up to 524,292 bytes = 512 KiB + 4B prefix) into one or more
 * <= 64 KiB VxCr frames with STREAM_CHUNK / STREAM_EOF flags and sequential seq numbers.
 */
export function encodeVxCrLogicalMessage(opts: {
  msg_type: VxCrMsgType;
  boot_id: bigint;
  session_domain_id: bigint;
  start_seq: bigint;
  payload: Uint8Array;
  ack_req?: boolean;
}): { frames: Buffer[]; next_seq: bigint } {
  if (opts.payload.byteLength > VXCR_MAX_REASSEMBLED_BYTES) {
    throw new VxCrProtocolError(
      `Logical message exceeds ${VXCR_MAX_REASSEMBLED_BYTES} bytes (got ${opts.payload.byteLength})`,
    );
  }
  const ackBit = opts.ack_req ? VXCR_FLAG_ACK_REQ : 0;
  if (opts.payload.byteLength <= VXCR_MAX_FRAME_PAYLOAD_BYTES) {
    const frame = encodeVxCrFrame(
      {
        msg_type: opts.msg_type,
        flags: ackBit,
        boot_id: opts.boot_id,
        session_domain_id: opts.session_domain_id,
        seq: opts.start_seq,
      },
      opts.payload,
    );
    return { frames: [frame], next_seq: opts.start_seq + 1n };
  }

  const frames: Buffer[] = [];
  let seq = opts.start_seq;
  for (let offset = 0; offset < opts.payload.byteLength; offset += VXCR_MAX_FRAME_PAYLOAD_BYTES) {
    const end = Math.min(opts.payload.byteLength, offset + VXCR_MAX_FRAME_PAYLOAD_BYTES);
    const isLast = end === opts.payload.byteLength;
    const flags = ackBit | VXCR_FLAG_STREAM_CHUNK | (isLast ? VXCR_FLAG_STREAM_EOF : 0);
    frames.push(
      encodeVxCrFrame(
        {
          msg_type: opts.msg_type,
          flags,
          boot_id: opts.boot_id,
          session_domain_id: opts.session_domain_id,
          seq,
        },
        opts.payload.subarray(offset, end),
      ),
    );
    seq += 1n;
  }
  return { frames, next_seq: seq };
}

export interface ReassembledVxCrMessage {
  msg_type: VxCrMsgType;
  boot_id: bigint;
  session_domain_id: bigint;
  first_seq: bigint;
  last_seq: bigint;
  payload: Buffer;
}

export const VXCR_MAX_STREAM_CHUNKS = 512;

interface ActiveStreamBuffer {
  msg_type: VxCrMsgType;
  first_seq: bigint;
  chunks: Buffer[];
  chunkCount: number;
  totalBytes: number;
}

export interface VxCrReassemblerOptions {
  initialSeq?: bigint;
  expectedBootId?: bigint | null;
  maxChunksPerStream?: number;
  requireNonZeroBootId?: boolean;
  consumeFrameAck?: boolean;
  onFrameAckRequired?: (frameSeq: bigint, header: VxCrFrameHeader) => void;
  onFrameAck?: (ackSeq: bigint, header: VxCrFrameHeader) => void;
}

/**
 * Stateful fail-closed frame decoder + 64 KiB chunk reassembler enforcing:
 * - CRC32 verification on every frame
 * - Strict +1 monotonic connection-level `seq` per direction
 * - Consistent `boot_id` across frames once locked
 * - Non-interleaving of multi-chunk streams per `session_domain_id`
 * - Bounded chunk count per active stream (prevents unbounded 0-byte STREAM_CHUNK spam)
 * - Hard 524,292-byte (512 KiB + 4B) reassembly cap
 */
export class VxCrChunkReassembler {
  private pending: Buffer = Buffer.alloc(0);
  private expectedSeq: bigint;
  private lockedBootId: bigint | null;
  private readonly maxChunksPerStream: number;
  private readonly activeBySession = new Map<bigint, ActiveStreamBuffer>();
  private poisoned = false;
  private lastAckSeq = 0n;

  constructor(private readonly opts: VxCrReassemblerOptions = {}) {
    this.expectedSeq = opts.initialSeq ?? 1n;
    this.lockedBootId = opts.expectedBootId ?? null;
    this.maxChunksPerStream = Math.max(1, Math.floor(opts.maxChunksPerStream ?? VXCR_MAX_STREAM_CHUNKS));
  }

  getExpectedSeq() { return this.expectedSeq; }
  getLockedBootId() { return this.lockedBootId; }
  getLastAckSeq() { return this.lastAckSeq; }

  hasTrailingBytes(): boolean {
    return this.pending.length > 0;
  }

  hasIncompleteStreams(): boolean {
    return this.activeBySession.size > 0;
  }

  private fail(message: string): never {
    this.poisoned = true;
    throw new VxCrProtocolError(message);
  }

  pushBytes(chunk: Uint8Array): ReassembledVxCrMessage[] {
    if (this.poisoned) {
      throw new VxCrProtocolError('VxCrChunkReassembler is in fail-closed error state');
    }
    if (chunk.byteLength > 0) {
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.pending = this.pending.length === 0 ? buf : Buffer.concat([this.pending, buf]);
    }
    const messages: ReassembledVxCrMessage[] = [];

    while (this.pending.length >= VXCR_HEADER_BYTES) {
      const magic = this.pending.readUInt32LE(0);
      if (magic !== VXCR_MAGIC) {
        this.fail(`Invalid VXCR magic: 0x${magic.toString(16)}`);
      }
      const version = this.pending.readUInt16LE(4);
      if (version !== VXCR_VERSION) {
        this.fail(`Unsupported VXCR version: ${version}`);
      }
      if (this.pending.readUInt32LE(8) & ~VXCR_FLAGS_KNOWN) this.fail('Unknown VXCR flags');
      const payloadLen = this.pending.readUInt32LE(12);
      if (this.pending.readUInt16LE(6) === VXCR_MSG_TYPE.FRAME_ACK && payloadLen !== VXCR_FRAME_ACK_PAYLOAD_BYTES) {
        this.fail('FRAME_ACK payload_len must be 8');
      }
      if (payloadLen > VXCR_MAX_FRAME_PAYLOAD_BYTES) {
        this.fail(`VXCR payload_len ${payloadLen} exceeds max ${VXCR_MAX_FRAME_PAYLOAD_BYTES}`);
      }
      const frameLen = VXCR_HEADER_BYTES + payloadLen + VXCR_CRC_BYTES;
      if (this.pending.length < frameLen) break;

      const rawFrame = this.pending.subarray(0, frameLen);
      this.pending = this.pending.subarray(frameLen);

      let decoded: VxCrFrame & { frameLength: number };
      try {
        decoded = decodeVxCrFrame(rawFrame);
      } catch (err) {
        this.poisoned = true;
        throw err;
      }

      const msg = this.acceptFrame(decoded, true);
      if (msg) messages.push(msg);
    }

    return messages;
  }

  ingestFrame(frame: VxCrFrame): ReassembledVxCrMessage | null {
    if (this.poisoned) {
      throw new VxCrProtocolError('VxCrChunkReassembler is in fail-closed error state');
    }
    return this.acceptFrame(frame, false);
  }

  private acceptFrame(frame: VxCrFrame, decoded: boolean): ReassembledVxCrMessage | null {
    const { header, payload } = frame;
    try {
      if (!decoded) {
        validateFlags(header.flags);
        if (header.msg_type === VXCR_MSG_TYPE.FRAME_ACK) {
          if (header.payload_len !== payload.byteLength) this.fail('FRAME_ACK payload_len mismatch');
          validateFrameAck(header, payload);
        }
      }
      const message = this.ingestValidatedFrame(frame);
      if (header.msg_type === VXCR_MSG_TYPE.FRAME_ACK) {
        const ackSeq = decodeVxCrFrameAckPayload(payload);
        if (ackSeq > this.lastAckSeq) this.lastAckSeq = ackSeq;
        this.opts.onFrameAck?.(ackSeq, header);
        if (this.opts.consumeFrameAck) return null;
      } else if (header.flags & (VXCR_FLAG_ACK_REQ | VXCR_FLAG_STREAM_CHUNK)) {
        this.opts.onFrameAckRequired?.(header.seq, header);
      }
      return message;
    } catch (err) {
      this.poisoned = true;
      throw err;
    }
  }

  private ingestValidatedFrame(frame: VxCrFrame): ReassembledVxCrMessage | null {
    const { header, payload } = frame;

    if (header.seq !== this.expectedSeq) {
      this.fail(`VXCR seq mismatch: expected ${this.expectedSeq}, got ${header.seq}`);
    }
    this.expectedSeq += 1n;

    if (this.opts.requireNonZeroBootId && header.boot_id === 0n) this.fail('Expected non-zero boot_id');
    if (this.lockedBootId === null) {
      this.lockedBootId = header.boot_id;
    } else if (header.boot_id !== this.lockedBootId) {
      this.fail(`VXCR boot_id changed mid-stream: expected ${this.lockedBootId}, got ${header.boot_id}`);
    }

    const isChunk = (header.flags & VXCR_FLAG_STREAM_CHUNK) !== 0;
    const isEof = (header.flags & VXCR_FLAG_STREAM_EOF) !== 0;

    if (isEof && !isChunk) {
      this.fail('VXCR STREAM_EOF set without STREAM_CHUNK');
    }

    const active = this.activeBySession.get(header.session_domain_id);

    if (!isChunk) {
      // A connection-level ACK can interrupt even a domain-zero stream.
      if (active && header.msg_type !== VXCR_MSG_TYPE.FRAME_ACK) {
        this.fail(
          `VXCR stream interleaving forbidden on session_domain_id=${header.session_domain_id} (active msg_type=0x${active.msg_type.toString(16)}, incoming=0x${header.msg_type.toString(16)})`,
        );
      }
      return {
        msg_type: header.msg_type,
        boot_id: header.boot_id,
        session_domain_id: header.session_domain_id,
        first_seq: header.seq,
        last_seq: header.seq,
        payload,
      };
    }

    if (active) {
      if (active.msg_type !== header.msg_type) {
        this.fail(
          `VXCR stream interleaving forbidden on session_domain_id=${header.session_domain_id} (active msg_type=0x${active.msg_type.toString(16)}, incoming=0x${header.msg_type.toString(16)})`,
        );
      }
      const nextChunkCount = active.chunkCount + 1;
      if (nextChunkCount > this.maxChunksPerStream) {
        this.fail(
          `VXCR stream chunk count ${nextChunkCount} exceeds max ${this.maxChunksPerStream} on session_domain_id=${header.session_domain_id}`,
        );
      }
      const nextBytes = active.totalBytes + payload.byteLength;
      if (nextBytes > VXCR_MAX_REASSEMBLED_BYTES) {
        this.fail(
          `VXCR reassembled message exceeds hard cap ${VXCR_MAX_REASSEMBLED_BYTES} bytes (got ${nextBytes})`,
        );
      }
      active.chunks.push(payload);
      active.chunkCount = nextChunkCount;
      active.totalBytes = nextBytes;
      if (!isEof) return null;

      this.activeBySession.delete(header.session_domain_id);
      return {
        msg_type: active.msg_type,
        boot_id: header.boot_id,
        session_domain_id: header.session_domain_id,
        first_seq: active.first_seq,
        last_seq: header.seq,
        payload: Buffer.concat(active.chunks, active.totalBytes),
      };
    }

    // Starting a new chunked stream
    if (payload.byteLength > VXCR_MAX_REASSEMBLED_BYTES) {
      this.fail(`VXCR reassembled message exceeds hard cap ${VXCR_MAX_REASSEMBLED_BYTES} bytes`);
    }
    if (isEof) {
      // Single-chunk stream with STREAM_CHUNK | STREAM_EOF
      return {
        msg_type: header.msg_type,
        boot_id: header.boot_id,
        session_domain_id: header.session_domain_id,
        first_seq: header.seq,
        last_seq: header.seq,
        payload,
      };
    }
    if (1 >= this.maxChunksPerStream) {
      this.fail(
        `VXCR stream chunk count exceeds max ${this.maxChunksPerStream} on session_domain_id=${header.session_domain_id}`,
      );
    }
    this.activeBySession.set(header.session_domain_id, {
      msg_type: header.msg_type,
      first_seq: header.seq,
      chunks: [payload],
      chunkCount: 1,
      totalBytes: payload.byteLength,
    });
    return null;
  }
}

export { VxCrChunkReassembler as VxCrFrameDecoder };

export const DOMAIN_QUOTA_SNAPSHOT_BYTES = 64;
export const DOMAIN_OOM_SCOPE_NONE = 0;
export const DOMAIN_OOM_SCOPE_TOOL_SUBDOMAIN = 1;
export const DOMAIN_OOM_SCOPE_SESSION = 2;
export const VXCR_RECEIPT_SNAPSHOT_BYTES = 196;

export interface DomainQuotaSnapshotV1 {
  version: number;
  oom_scope: number;
  tool_limit_pages: number;
  tool_used_pages: number;
  tool_peak_pages: number;
  session_limit_pages: number;
  session_used_pages: number;
  session_peak_pages: number;
  tool_quota_hits: bigint;
  session_quota_hits_total: bigint;
  session_quota_hits_delta: bigint;
  reserved: bigint;
}

export function mapVexelOomScope(code: number): OomScope {
  switch (code) {
    case DOMAIN_OOM_SCOPE_NONE: return 'none';
    case DOMAIN_OOM_SCOPE_TOOL_SUBDOMAIN: return 'tool_subdomain';
    case DOMAIN_OOM_SCOPE_SESSION: return 'session';
    default: return 'unknown';
  }
}

export function encodeDomainQuotaSnapshot(q: DomainQuotaSnapshotV1): Buffer {
  if (q.version !== 1) throw new VxCrProtocolError('Unsupported DomainQuotaSnapshot version');
  const buf = Buffer.alloc(DOMAIN_QUOTA_SNAPSHOT_BYTES);
  buf.writeUInt32LE(q.version, 0);
  buf.writeUInt32LE(q.oom_scope, 4);
  buf.writeUInt32LE(q.tool_limit_pages, 8);
  buf.writeUInt32LE(q.tool_used_pages, 12);
  buf.writeUInt32LE(q.tool_peak_pages, 16);
  buf.writeUInt32LE(q.session_limit_pages, 20);
  buf.writeUInt32LE(q.session_used_pages, 24);
  buf.writeUInt32LE(q.session_peak_pages, 28);
  buf.writeBigUInt64LE(q.tool_quota_hits, 32);
  buf.writeBigUInt64LE(q.session_quota_hits_total, 40);
  buf.writeBigUInt64LE(q.session_quota_hits_delta, 48);
  buf.writeBigUInt64LE(q.reserved, 56);
  return buf;
}

export function decodeDomainQuotaSnapshot(bytes: Uint8Array): DomainQuotaSnapshotV1 {
  if (bytes.length !== DOMAIN_QUOTA_SNAPSHOT_BYTES) throw new VxCrProtocolError('Invalid DomainQuotaSnapshot length');
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = buf.readUInt32LE(0);
  if (version !== 1) throw new VxCrProtocolError('Unsupported DomainQuotaSnapshot version');
  return {
    version,
    oom_scope: buf.readUInt32LE(4),
    tool_limit_pages: buf.readUInt32LE(8),
    tool_used_pages: buf.readUInt32LE(12),
    tool_peak_pages: buf.readUInt32LE(16),
    session_limit_pages: buf.readUInt32LE(20),
    session_used_pages: buf.readUInt32LE(24),
    session_peak_pages: buf.readUInt32LE(28),
    tool_quota_hits: buf.readBigUInt64LE(32),
    session_quota_hits_total: buf.readBigUInt64LE(40),
    session_quota_hits_delta: buf.readBigUInt64LE(48),
    reserved: buf.readBigUInt64LE(56),
  };
}

export interface ReceiptSnapshotV1 {
  receipt: ExecutionReceiptV1;
  cpuStats: DomainCpuStatsV1;
  quota: DomainQuotaSnapshotV1;
  clock_khz: number;
}

export function encodeReceiptSnapshotV1(snapshot: ReceiptSnapshotV1): Buffer {
  const bytes = Buffer.alloc(VXCR_RECEIPT_SNAPSHOT_BYTES);
  encodeExecutionReceipt(snapshot.receipt).copy(bytes, 0);
  encodeDomainCpuStats(snapshot.cpuStats).copy(bytes, 72);
  encodeDomainQuotaSnapshot(snapshot.quota).copy(bytes, 128);
  bytes.writeUInt32LE(snapshot.clock_khz, 192);
  return bytes;
}

export function decodeReceiptSnapshotV1(bytes: Uint8Array): ReceiptSnapshotV1 {
  if (bytes.length !== VXCR_RECEIPT_SNAPSHOT_BYTES) throw new VxCrProtocolError('Invalid RECEIPT_SNAPSHOT length');
  return {
    receipt: decodeExecutionReceipt(bytes.subarray(0, 72)),
    cpuStats: decodeDomainCpuStats(bytes.subarray(72, 128)),
    quota: decodeDomainQuotaSnapshot(bytes.subarray(128, 192)),
    clock_khz: Buffer.from(bytes.subarray(192)).readUInt32LE(),
  };
}

export function projectVexelReceiptSnapshotToTelemetry(input: Omit<ProjectVexelReceiptInput,
  'receipt' | 'cpuStats' | 'clock_khz' | 'oom_scope' | 'session_peak_pages' | 'tool_peak_pages'
> & { snapshot: ReceiptSnapshotV1 | Uint8Array }): TelemetryProjectionV1 {
  const { receipt, cpuStats, quota, clock_khz } = input.snapshot instanceof Uint8Array
    ? decodeReceiptSnapshotV1(input.snapshot) : input.snapshot;
  return projectVexelReceiptToTelemetry({
    ...input, receipt, cpuStats, clock_khz,
    oom_scope: mapVexelOomScope(quota.oom_scope),
    session_peak_pages: quota.session_peak_pages,
    tool_peak_pages: quota.tool_peak_pages,
  });
}

export const VXCR_MAX_INPUT_PATH_BYTES = 0xffff; // uint16 path length on the wire

export function validateInputPath(path: string, maxBytes = 90): void {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > VXCR_MAX_INPUT_PATH_BYTES ||
      Buffer.byteLength(path) > maxBytes || path.includes('\0') || Buffer.from(path).toString() !== path ||
      path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new VxCrProtocolError('Invalid INPUT_FILE_PUT relative path');
  }
}

export function encodeInputFilePutPayload(relPath: string, data: Uint8Array, mode = 0o644, maxPathBytes = 90): Buffer {
  validateInputPath(relPath, maxPathBytes);
  const path = Buffer.from(relPath);
  const header = Buffer.alloc(38);
  header.writeUInt16LE(path.length, 0);
  header.writeUInt32LE(mode, 2);
  createHash('sha256').update(data).digest().copy(header, 6);
  return Buffer.concat([header, path, data]);
}

export function decodeInputFilePutPayload(bytes: Uint8Array, maxPathBytes = 90) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 38) throw new VxCrProtocolError('Truncated INPUT_FILE_PUT header');
  const pathLength = buf.readUInt16LE();
  if (pathLength > maxPathBytes) throw new VxCrProtocolError('Invalid INPUT_FILE_PUT path length');
  const end = 38 + pathLength;
  if (end > buf.length) throw new VxCrProtocolError('Truncated INPUT_FILE_PUT path');
  const path = buf.subarray(38, end);
  const relPath = path.toString();
  if (!Buffer.from(relPath).equals(path)) throw new VxCrProtocolError('Invalid UTF-8 path');
  validateInputPath(relPath, maxPathBytes);
  const data = buf.subarray(end);
  if (!createHash('sha256').update(data).digest().equals(buf.subarray(6, 38))) {
    throw new VxCrProtocolError('INPUT_FILE_PUT SHA-256 mismatch');
  }
  return { relPath, mode: buf.readUInt32LE(2), data };
}
