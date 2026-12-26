import { EventEmitter, once } from 'node:events';
import { createConnection, Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { BrokerFrameDecoder, encodeBrokerFrame } from './broker-fd.js';
import { VXCR_MAX_FRAME_PAYLOAD_BYTES, VXCR_MAX_REASSEMBLED_BYTES } from './types.js';
import {
  RECEIPT_FLAG_ABORTED, VXCR_FLAG_ACK_REQ, VXCR_FLAG_STREAM_CHUNK, VXCR_FLAG_STREAM_EOF, VXCR_MSG_TYPE as M,
  VXCR_MAX_INPUT_PATH_BYTES, VxCrChunkReassembler, VxCrProtocolError, decodeReceiptSnapshotV1, encodeInputFilePutPayload,
  encodeVxCrFrame, encodeVxCrFrameAck,
  type ReceiptSnapshotV1, type ReassembledVxCrMessage, type VxCrMsgType,
} from './vexelos-codec.js';

export interface VxCrTransportOptions {
  ackTimeoutMs?: number;
  rpcTimeoutMs?: number;
}

const arg = z.string().refine(s => !s.includes('\0') && Buffer.byteLength(s) <= 95);
const prepareRequest = z.strictObject({
  run_id: z.string().optional(),
  workspace_exec: z.boolean().optional(),
  session_quota_pages: z.uint32().optional(),
  tool_quota_pages: z.uint32().optional(),
  cpu_weight: z.uint32().optional(),
  bin_path: z.string().refine(s => !s.includes('\0') && Buffer.byteLength(s) <= 127).optional(),
  argv: z.array(arg).max(12).optional(),
  env: z.array(arg).max(10).optional(),
});
export type VxCrPrepareRequest = z.infer<typeof prepareRequest>;

const domain = z.uint64().positive();
const helloReply = z.object({
  v: z.literal(1), boot_id: z.string(), boot_id_u64: domain,
  abi_profile: z.literal('vexelos-x86_64-musl-abi-v1'),
  clock_khz: z.int().positive(), clock_calibrated: z.boolean(),
  min_session_quota_pages: z.uint32().positive().default(16),
  max_session_quota_pages: z.uint32().positive().default(32768),
  max_sessions: z.uint32().positive().optional(),
  max_input_files: z.uint32().positive().default(16),
  max_input_path_bytes: z.uint32().positive().max(VXCR_MAX_INPUT_PATH_BYTES).default(90),
  workspace_exec_supported: z.boolean().default(false),
  max_concurrent_sessions: z.uint32().positive(), capabilities: z.array(z.string()),
}).refine(reply => reply.min_session_quota_pages <= reply.max_session_quota_pages,
  'Invalid HELLO_ACK session quota range').transform(reply => ({
  ...reply,
  max_sessions: Math.min(reply.max_sessions ?? reply.max_concurrent_sessions, reply.max_concurrent_sessions),
}));
const ok = z.literal(true);
const prepared = z.object({ ok, session_domain_id: domain, wt_id: domain, workspace_exec: z.boolean().optional() });
const started = z.object({ ok, session_domain_id: domain, pid: z.int().positive() });
const cancelled = z.object({ ok, session_domain_id: domain, aborted: z.boolean(), orphans_reaped: z.uint32() });
const destroyed = z.object({
  confirmed: ok, domain_destroyed: ok, sandbox_destroyed: z.literal(false), used_pages_after: z.uint32(),
});
const destroyReply = z.discriminatedUnion('confirmed', [
  destroyed,
  z.object({
    confirmed: z.literal(false), domain_destroyed: z.boolean(), sandbox_destroyed: z.literal(false),
    used_pages_after: z.uint32().optional(), error: z.string().optional(),
  }),
]);
const exitFields = z.object({
  exit_code: z.int(), flags: z.uint32(), oom_scope: z.enum(['none', 'tool_subdomain', 'session']),
});
const exited = exitFields.extend({
  session_domain_id: domain, clock_khz: z.int(), orphans_reaped: z.uint32(), sec_denies: z.uint32(),
});
const query = exitFields.partial().extend({
  state: z.enum(['alive', 'stopped', 'not_found']), boot_id: z.string(), session_domain_id: domain,
});
const failed = z.object({ ok: z.literal(false), error: z.string() });
const utf8 = new TextDecoder('utf-8', { fatal: true });

function controlBody(message: ReassembledVxCrMessage) {
  // Node 24 exposes the original numeric token, including bits above Number.MAX_SAFE_INTEGER.
  const body = JSON.parse(utf8.decode(message.payload), (key, value, context?: { source?: string }) => {
    if (['boot_id_u64', 'session_domain_id', 'wt_id'].includes(key) && typeof value === 'number') {
      if (!context?.source) throw new VxCrProtocolError('Missing VXCR integer token');
      return BigInt(context.source);
    }
    return value;
  });
  if (body?.session_domain_id !== undefined && body.session_domain_id !== message.session_domain_id) {
    throw new VxCrProtocolError('session_domain_id mismatch');
  }
  if (body?.boot_id !== undefined && body.boot_id !== message.boot_id.toString(16).padStart(16, '0')) {
    throw new VxCrProtocolError('boot_id mismatch');
  }
  return body;
}

type Completion = z.infer<typeof exited | typeof cancelled | typeof destroyed>;

export interface VxCrSessionBridge {
  readonly brokerStream: Duplex;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly receiptSnapshot?: ReceiptSnapshotV1;
  readonly hostCancelled: boolean;
  readonly completion: Promise<Completion>;
}

// tests/cr_mock_agent.c uses a prompt and queries its single submission by idempotency key.
// Keep that dialect local to explicitly selected mock sessions.
class M1MockAgentAdapter {
  private submissionId?: string;

  observeResponse(body: unknown) {
    const reply = z.object({
      op: z.literal('judge.submit'), ok, result: z.object({ submission_id: z.string() }),
    }).safeParse(body);
    if (reply.success) this.submissionId = reply.data.result.submission_id;
  }

  toHost(frame: Buffer, body: unknown) {
    const request = z.looseObject({ op: z.string(), params: z.unknown() }).parse(body);
    const { op, params } = request;
    if (op === 'model.infer') {
      if (params !== null && typeof params === 'object' && !Array.isArray(params) &&
          Object.hasOwn(params, 'messages')) return frame;
      const legacy = z.strictObject({ prompt: z.string(), max_tokens: z.int() }).parse(params);
      return encodeBrokerFrame({ ...request, params: {
        messages: [{ role: 'user', content: legacy.prompt }], max_output_tokens: legacy.max_tokens,
      } });
    }
    if (op === 'judge.status' && this.submissionId) {
      const legacy = z.strictObject({ submission_id: z.literal('sub-1') }).safeParse(params);
      if (legacy.success) return encodeBrokerFrame({ ...request, params: { submission_id: this.submissionId } });
      return frame;
    }
    if (op === 'contest.finish') {
      const legacy = z.strictObject({ summary: z.string() }).safeParse(params);
      if (legacy.success) return encodeBrokerFrame({ ...request, params: {} });
      return frame;
    }
    return frame;
  }
}

interface BridgeOptions {
  m1MockAgent?: boolean;
  onOutput?: (type: 'stdout' | 'stderr', chunk: Buffer) => void;
}

class SessionBridge implements VxCrSessionBridge {
  readonly brokerStream: Duplex;
  readonly completion: Promise<Completion>;
  receiptSnapshot?: ReceiptSnapshotV1;
  private readonly out: Buffer[] = [];
  private readonly err: Buffer[] = [];
  private resolve!: (value: Completion) => void;
  private reject!: (error: Error) => void;
  private state: 'open' | 'finished' | 'failed' = 'open';

  get stdout() { return Buffer.concat(this.out); }
  get stderr() { return Buffer.concat(this.err); }

  constructor(send: (payload: Buffer) => Promise<void>,
              private readonly options: BridgeOptions, private readonly mock?: M1MockAgentAdapter) {
    this.completion = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // Consumers can also observe termination solely via the broker FD.
    void this.completion.catch(() => {});
    let pending: Buffer = Buffer.alloc(0);
    const write = async (bytes: Buffer) => {
      if (this.state !== 'open') return;
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 4) {
        const size = 4 + pending.readUInt32LE();
        if (size <= 4 || size > VXCR_MAX_REASSEMBLED_BYTES) throw new VxCrProtocolError('Invalid broker length');
        if (pending.length < size) break;
        const frame = pending.subarray(0, size);
        pending = pending.subarray(size);
        const [response] = new BrokerFrameDecoder().push(frame);
        this.mock?.observeResponse(response!.message);
        await send(frame);
      }
    };
    this.brokerStream = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        write(chunk).then(() => callback(), callback);
      },
      final(callback) {
        callback(pending.length ? new VxCrProtocolError('Truncated broker frame') : null);
      },
    });
    this.brokerStream.on('error', error => this.fail(error));
  }

  receive({ msg_type, payload }: ReassembledVxCrMessage) {
    // A failed FD can still have queued guest output before the domain is reaped.
    if (this.state === 'failed') return;
    if (this.state === 'finished') throw new VxCrProtocolError('Data after session end');
    switch (msg_type) {
      case M.BROKER_IPC_MSG:
        try {
          if (payload.length < 4 || payload.readUInt32LE() + 4 !== payload.length) {
            throw new VxCrProtocolError('Invalid BROKER_IPC_MSG length');
          }
          const [request] = new BrokerFrameDecoder().push(payload);
          this.brokerStream.push(this.mock?.toHost(payload, request!.message) ?? payload);
        } catch (err) {
          this.fail(err instanceof Error ? err : new Error(String(err)));
        }
        break;
      case M.STDOUT_CHUNK:
      case M.STDERR_CHUNK: {
        const stdout = msg_type === M.STDOUT_CHUNK;
        if (this.options.onOutput) this.options.onOutput(stdout ? 'stdout' : 'stderr', payload);
        else (stdout ? this.out : this.err).push(payload);
        break;
      }
    }
  }

  hostCancelled = false;

  finish(result: Completion, hostCancelled = false) {
    if (this.state === 'finished' && 'exit_code' in result) throw new VxCrProtocolError('Duplicate SESSION_EXITED');
    if (this.state !== 'open') return;
    this.state = 'finished';
    this.hostCancelled = hostCancelled;
    this.brokerStream.end();
    this.brokerStream.push(null);
    this.resolve(result);
  }

  fail(error: Error) {
    if (this.state !== 'open') return;
    this.state = 'failed';
    this.reject(error);
    this.brokerStream.destroy(error);
  }
}

export class VxCrRequestError extends Error {}

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

export class VxCrTransport extends EventEmitter<{ fault: [Error] }> {
  private readonly decoder: VxCrChunkReassembler;
  private readonly bridges = new Map<bigint, SessionBridge>();
  private readonly queues = new Map<bigint | 'tx', Promise<void>>();
  private readonly replies = new Map<bigint, Waiter<ReassembledVxCrMessage> & { type: VxCrMsgType }>();
  private readonly pendingWrites = new Set<(error: Error) => void>();
  private readonly acks = new Map<bigint, Waiter<void>>();
  private nextSeq = 1n;
  private limits?: z.infer<typeof helloReply>;
  private readonly domains = new Set<bigint>();
  private allocating = 0;
  private readonly inputCounts = new Map<bigint, number>();
  private ready = false;
  private failure?: Error;
  private closed = false;

  constructor(private readonly stream: Duplex, private readonly opts: VxCrTransportOptions = {}) {
    super();
    this.decoder = new VxCrChunkReassembler({
      requireNonZeroBootId: true,
      consumeFrameAck: true,
      onFrameAckRequired: (ack_seq, header) => {
        if (!this.ready && header.msg_type !== M.HELLO_ACK) throw new VxCrProtocolError('Expected HELLO_ACK');
        const ack = encodeVxCrFrameAck({ boot_id: header.boot_id, seq: this.nextSeq++, ack_seq });
        this.stream.write(ack, error => {
          if (error) this.fail(error);
        });
      },
      onFrameAck: ack => {
        if (!this.ready || ack >= this.nextSeq) throw new VxCrProtocolError('Unexpected FRAME_ACK');
        for (const [seq, waiter] of this.acks) {
          if (seq <= ack) waiter.resolve();
        }
      },
    });
    stream.on('error', err => this.fail(err));
    stream.on('end', () => this.fail(new VxCrProtocolError('VXCR stream ended')));
    stream.on('close', () => this.fail(new VxCrProtocolError('VXCR stream closed')));
    stream.on('data', chunk => {
      if (this.failure) return;
      try {
        for (const message of this.decoder.pushBytes(chunk)) this.receive(message);
      } catch (err) {
        this.fail(err);
      }
    });
  }

  get faulted() { return !!this.failure && !this.closed; }
  get usable() { return this.ready && !this.failure && !this.stream.destroyed; }
  get bootId() { return this.decoder.getLockedBootId(); }

  setReferenced(active: boolean) {
    if (!(this.stream instanceof Socket)) return;
    if (active) this.stream.ref();
    else this.stream.unref();
  }

  close() {
    if (this.failure) return;
    this.closed = true;
    this.fail(new Error('VXCR transport closed'));
  }

  private fail(reason: unknown) {
    if (this.failure) return;
    const error = reason instanceof z.ZodError || reason instanceof SyntaxError || reason instanceof TypeError
      ? new VxCrProtocolError('Malformed VXCR message')
      : reason instanceof Error ? reason : new VxCrProtocolError('VXCR transport failure');
    this.failure = error;
    for (const reject of this.pendingWrites) reject(error);
    this.pendingWrites.clear();
    for (const waiter of this.acks.values()) waiter.reject(error);
    for (const waiter of this.replies.values()) waiter.reject(error);
    for (const bridge of this.bridges.values()) bridge.fail(error);
    this.bridges.clear();
    this.stream.destroy();
    if (!this.closed) this.emit('fault', error);
  }

  private receive(message: ReassembledVxCrMessage) {
    const { session_domain_id: id, msg_type: type } = message;
    if (!this.ready && type !== M.HELLO_ACK) throw new VxCrProtocolError('Expected HELLO_ACK');
    if (type === M.RECEIPT_SNAPSHOT) {
      const bridge = this.bridges.get(id);
      const pending = this.replies.get(id)?.type;
      const stopping = pending === M.SESSION_CANCEL_ACK || pending === M.DESTROY_CONFIRMED;
      // Prepared domains can be cancelled before a broker FD is bound.
      if (!bridge && !stopping) throw new VxCrProtocolError('Unbound session domain');
      if (bridge?.receiptSnapshot) throw new VxCrProtocolError('Duplicate receipt');
      const snapshot = decodeReceiptSnapshotV1(message.payload);
      const { domain_id, flags, orphans_reaped } = snapshot.receipt;
      if (domain_id !== id) throw new VxCrProtocolError('Receipt domain mismatch');
      if (!bridge) return;
      bridge.receiptSnapshot = snapshot;
      // Autonomous guest aborts have neither SESSION_EXITED nor an RPC reply.
      if (!stopping && (flags & RECEIPT_FLAG_ABORTED)) {
        bridge.finish({ ok: true, session_domain_id: id, aborted: true, orphans_reaped });
      }
      return;
    }
    if (type === M.BROKER_IPC_MSG || type === M.STDOUT_CHUNK || type === M.STDERR_CHUNK ||
        type === M.SESSION_EXITED) {
      const bridge = this.bridges.get(id);
      if (!bridge) throw new VxCrProtocolError('Unbound session domain');
      if (type === M.SESSION_EXITED) {
        if (!bridge.receiptSnapshot) throw new VxCrProtocolError('Missing RECEIPT_SNAPSHOT');
        bridge.finish(exited.parse(controlBody(message)));
      } else {
        bridge.receive(message);
      }
      return;
    }
    const key = type === M.SESSION_PREPARE ? 0n : id;
    const waiter = this.replies.get(key);
    if (waiter?.type !== type) throw new VxCrProtocolError('Unexpected VXCR reply');
    this.replies.delete(key);
    waiter.resolve(message);
  }

  // M1 has no request IDs. Each domain queues whole RPCs, including domain zero
  // for prepares. The shared TX queue holds only the send through its last ACK:
  // two full frames exceed the COM2 ring. Reverse FRAME_ACKs bypass both queues.
  private enqueue<T>(id: bigint | 'tx', work: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(() => {
      if (this.failure) throw this.failure;
      return work();
    });
    const tail = result.then(() => {}, () => {});
    this.queues.set(id, tail);
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    return result;
  }

  private writeFrame(frame: Buffer) {
    return new Promise<void>((resolve, reject) => {
      this.pendingWrites.add(reject);
      this.stream.write(frame, error => {
        this.pendingWrites.delete(reject);
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async send(type: VxCrMsgType, id: bigint, payload: Buffer) {
    try {
      const chunked = payload.length > VXCR_MAX_FRAME_PAYLOAD_BYTES;
      for (let offset = 0; offset === 0 || offset < payload.length; offset += VXCR_MAX_FRAME_PAYLOAD_BYTES) {
        if (this.failure) throw this.failure;
        const end = Math.min(offset + VXCR_MAX_FRAME_PAYLOAD_BYTES, payload.length);
        const flags = chunked ? VXCR_FLAG_STREAM_CHUNK | VXCR_FLAG_ACK_REQ |
          (end === payload.length ? VXCR_FLAG_STREAM_EOF : 0) : 0;
        // Allocate only at write time. RX ACKs and other domains share this counter.
        const seq = this.nextSeq++;
        const frame = encodeVxCrFrame({
          msg_type: type, session_domain_id: id, seq, flags, boot_id: this.bootId ?? 0n,
        }, payload.subarray(offset, end));
        if (!chunked) {
          await this.writeFrame(frame);
          return;
        }
        const timer = setTimeout(() => this.fail(new VxCrProtocolError('FRAME_ACK timeout')), this.opts.ackTimeoutMs ?? 20_000);
        try {
          const ack = new Promise<void>((resolve, reject) => {
            this.acks.set(seq, { resolve, reject });
          });
          await Promise.all([ack, this.writeFrame(frame)]);
        } finally {
          clearTimeout(timer);
          this.acks.delete(seq);
        }
      }
    } catch (err) {
      this.fail(err);
      throw err;
    }
  }

  private rpc<T>(id: bigint, type: VxCrMsgType, replyType: VxCrMsgType, schema: z.ZodType<T>,
                 payload: Buffer = Buffer.from('{}'), validate?: (value: T) => void): Promise<T> {
    if (payload.length > VXCR_MAX_REASSEMBLED_BYTES) {
      return Promise.reject(new VxCrRequestError('VXCR message overflow'));
    }
    return this.enqueue(id, async () => {
      if (type === M.HELLO_REQ) {
        if (this.ready) throw new VxCrProtocolError('HELLO already completed');
      } else {
        if (!this.ready) throw new VxCrProtocolError('HELLO required');
        if (type !== M.SESSION_PREPARE) domain.parse(id);
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        let waiter!: Waiter<ReassembledVxCrMessage>;
        const reply = new Promise<ReassembledVxCrMessage>((resolve, reject) => {
          waiter = { resolve, reject };
        });
        const sent = this.enqueue('tx', () => {
          timer = setTimeout(() => this.fail(new VxCrProtocolError('VXCR RPC timeout')), this.opts.rpcTimeoutMs ?? 60_000);
          this.replies.set(id, { type: replyType, ...waiter });
          return this.send(type, id, payload);
        });
        const [message] = await Promise.all([reply, sent]);
        if (this.failure) throw this.failure;
        const body = controlBody(message);
        const error = failed.safeParse(body);
        if (error.success && type !== M.HELLO_REQ) {
          if (message.session_domain_id !== id) throw new VxCrProtocolError('Invalid error reply domain');
          throw new VxCrRequestError('VXCR request failed: ' + error.data.error);
        }
        const value = schema.parse(body);
        validate?.(value);
        if (type === M.HELLO_REQ) this.ready = true;
        return value;
      } catch (err) {
        if (!(err instanceof VxCrRequestError)) this.fail(err);
        throw err;
      } finally {
        clearTimeout(timer);
        this.replies.delete(id);
      }
    });
  }

  async hello(clientName = 'vexel-m1-e2e') {
    const payload = Buffer.from(JSON.stringify({ v: 1, client: clientName }));
    const hello = await this.rpc(0n, M.HELLO_REQ, M.HELLO_ACK, helloReply.refine(
      reply => reply.boot_id_u64 === this.bootId && reply.capabilities.includes('broker_fd_v1') &&
        reply.capabilities.includes('execution_receipt_v1'), 'Invalid HELLO_ACK',
    ), payload);
    this.limits = Object.freeze(hello);
    return hello;
  }

  async prepareSession(req: VxCrPrepareRequest) {
    let request: VxCrPrepareRequest;
    try {
      request = prepareRequest.parse(req);
    } catch (error) {
      this.fail(error);
      throw error;
    }
    if (!this.limits) throw new VxCrProtocolError('HELLO required');
    if (request.workspace_exec && !this.limits.workspace_exec_supported) {
      throw new VxCrRequestError('Guest lacks workspace_exec_supported');
    }
    if (request.session_quota_pages !== undefined && request.session_quota_pages < this.limits.min_session_quota_pages) {
      throw new VxCrRequestError('Below min_session_quota_pages');
    }
    if (Math.max(request.session_quota_pages ?? 0, request.tool_quota_pages ?? 0) >
        this.limits.max_session_quota_pages) {
      throw new VxCrRequestError('Exceeded max_session_quota_pages');
    }
    const payload = Buffer.from(JSON.stringify(request));
    if (this.domains.size + this.allocating >= this.limits.max_sessions) {
      throw new VxCrRequestError('Exceeded max_sessions');
    }
    this.allocating++;
    try {
      const allocation = await this.rpc(0n, M.SESSION_PREPARE, M.SESSION_PREPARE, prepared, payload,
        value => {
          if ((value.workspace_exec ?? false) !== Boolean(request.workspace_exec)) {
            throw new VxCrProtocolError('SESSION_PREPARE workspace_exec mismatch');
          }
        });
      this.domains.add(allocation.session_domain_id);
      return allocation;
    } finally {
      this.allocating--;
    }
  }

  async putInputFile(id: bigint, relPath: string, data: Uint8Array, mode?: number) {
    if (!this.limits) throw new VxCrProtocolError('HELLO required');
    const payload = encodeInputFilePutPayload(relPath, data, mode, this.limits.max_input_path_bytes);
    const count = this.inputCounts.get(id) ?? 0;
    if (count >= this.limits.max_input_files) {
      throw new VxCrRequestError('Exceeded VXCR input limits');
    }
    this.inputCounts.set(id, count + 1);
    try {
      return await this.rpc(id, M.INPUT_FILE_PUT, M.INPUT_FILE_PUT_ACK, z.object({ ok, bytes: z.literal(data.length) }), payload);
    } catch (error) {
      if (this.inputCounts.has(id)) this.inputCounts.set(id, this.inputCounts.get(id)! - 1);
      throw error;
    }
  }

  startSession(id: bigint) {
    return this.rpc(id, M.SESSION_START, M.SESSION_STARTED, started);
  }

  async cancelSession(id: bigint, graceMs?: number) {
    // A wedged FD 3 transfer can block both cancel and force destroy before
    // their RPC clocks start. The supervisor's grace period covers that wait.
    const deadline = graceMs === undefined ? undefined : setTimeout(
      () => this.fail(new VxCrProtocolError('VXCR cancellation timeout')), graceMs,
    );
    try {
      const result = await this.rpc(id, M.SESSION_CANCEL, M.SESSION_CANCEL_ACK, cancelled);
      this.bridges.get(id)?.finish(result, result.aborted);
      return result;
    } finally {
      clearTimeout(deadline);
    }
  }

  async destroySession(id: bigint) {
    const result = await this.rpc(id, M.SESSION_DESTROY, M.DESTROY_CONFIRMED, destroyReply);
    if (!result.confirmed) throw new VxCrRequestError('VXCR destroy failed: ' + (result.error ?? 'unconfirmed'));
    this.bridges.get(id)?.finish(result);
    this.bridges.delete(id);
    this.inputCounts.delete(id);
    this.domains.delete(id);
    return result;
  }

  querySession(id: bigint) {
    return this.rpc(id, M.SESSION_QUERY, M.QUERY_ACK, query);
  }

  /** Bind before SESSION_START so even the first FD 3 write reaches the host broker. */
  openSessionBridge(id: bigint, opts: BridgeOptions = {}): VxCrSessionBridge {
    if (this.failure) throw this.failure;
    if (!this.ready) throw new VxCrProtocolError('HELLO required');
    domain.parse(id);
    if (this.bridges.has(id)) throw new VxCrProtocolError('Duplicate session bridge');
    const bridge: SessionBridge = new SessionBridge(
      payload => this.enqueue(id, () => this.enqueue('tx', async () => {
        // A cancellation can finish while the broker is preparing its response.
        if (!bridge.brokerStream.writableEnded && !bridge.brokerStream.destroyed) {
          const timer = setTimeout(() => this.fail(new VxCrProtocolError('Broker write timeout')), this.opts.rpcTimeoutMs ?? 60_000);
          try {
            await this.send(M.BROKER_IPC_MSG, id, payload);
          } finally {
            clearTimeout(timer);
          }
        }
      })),
      opts, opts.m1MockAgent ? new M1MockAgentAdapter() : undefined,
    );
    this.bridges.set(id, bridge);
    return bridge;
  }
}

export async function connectVxCrUnixSocket(socketPath: string, opts: VxCrTransportOptions & {
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  retryIntervalMs?: number;
} = {}): Promise<VxCrTransport> {
  const deadline = performance.now() + (opts.connectTimeoutMs ?? 15_000);
  while (true) {
    opts.signal?.throwIfAborted();
    const timeout = deadline - performance.now();
    if (timeout <= 0) throw new Error('VXCR connect timeout');
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => socket.destroy(new Error('VXCR connect timeout')), timeout);
    try {
      await once(socket, 'connect', { signal: opts.signal });
      return new VxCrTransport(socket, opts);
    } catch (err) {
      socket.destroy();
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw err;
    } finally {
      clearTimeout(timer);
    }
    await delay(Math.max(0, Math.min(deadline - performance.now(), opts.retryIntervalMs ?? 50)), undefined, { signal: opts.signal });
  }
}
