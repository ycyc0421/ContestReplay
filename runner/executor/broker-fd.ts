import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Duplex, Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { z } from 'zod';
import { checkChatOrMessagesRequest, checkModelRequest, forwardHeaders, resolveRelayTarget } from '../codex.js';
import { responsesServiceTier } from '../harnesses.js';
import { decodeModelResponse, UnexpectedModelError } from '../model-response.js';
import { agentRevision, type Inputs } from '../config.js';
import type { EventSink } from '../contest.js';
import { credentialJson, redactCredentialStream } from '../credential-redaction.js';
import { JudgeInfrastructureError } from '../judges/types.js';
import { match, type AnyProgramJudge } from '../match.js';
import {
  protocol,
  protocolDigestForPreset,
  protocolForPreset,
  resolveProtocolPreset,
  resolveScoringMode,
} from '../protocol.js';
import { canonical } from '../serialization.js';
import {
  BROKER_FD_LEN_PREFIX_BYTES,
  BROKER_FD_MAX_PAYLOAD_BYTES,
  DIAG_EVENT_MAX_BYTES,
  DIAG_EVENT_PER_RUN_CAP,
  DIAG_EVENT_RATE_LIMIT_PER_SEC,
  VXCR_MAX_REASSEMBLED_BYTES,
  computeEnvironmentFingerprint,
  type EnvironmentFingerprintV1,
  type ExecutorBackend,
  type ExecutionTopology,
} from './types.js';
import {
  buildDockerTelemetryProjection,
  type TelemetryProjectionV1,
} from './telemetry.js';

export const MAX_WIRE_FRAME_BYTES = VXCR_MAX_REASSEMBLED_BYTES; // 524,292 B (512 KiB + 4B u32_le)
export const BROKER_PROTOCOL_VERSION = 1;
export const BROKER_MAX_INFLIGHT_REQUESTS = 4;
export const BROKER_MAX_INFLIGHT_MODEL_INFER = 1;
export const BROKER_MAX_SOURCE_BYTES = 200_000;

export const brokerOps = [
  'session.init',
  'model.infer',
  'judge.submit',
  'judge.status',
  'contest.finish',
  'diag.event',
] as const;
export type BrokerOp = (typeof brokerOps)[number];

export class BrokerProtocolError extends Error {
  readonly code = 'sandbox_protocol_error' as const;
  constructor(message: string) {
    super(message);
    this.name = 'BrokerProtocolError';
  }
}

export interface BrokerErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
}

export interface BrokerRequestEnvelope {
  v: 1;
  kind: 'req';
  req_id: string;
  seq: number;
  op: Exclude<BrokerOp, 'diag.event'>;
  params: Record<string, unknown>;
}

export interface BrokerResponseEnvelope {
  v: 1;
  kind: 'res';
  req_id: string;
  seq: number;
  op: Exclude<BrokerOp, 'diag.event'>;
  ok: boolean;
  result?: unknown;
  error?: BrokerErrorPayload;
}

export interface BrokerEventEnvelope {
  v: 1;
  kind: 'evt';
  seq: number;
  op: 'diag.event';
  params: Record<string, unknown>;
}

export type BrokerEnvelope = BrokerRequestEnvelope | BrokerResponseEnvelope | BrokerEventEnvelope;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeBrokerFrame(envelope: unknown): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  if (jsonBytes.byteLength === 0 || jsonBytes.byteLength > BROKER_FD_MAX_PAYLOAD_BYTES) {
    throw new BrokerProtocolError(
      `Broker JSON payload length ${jsonBytes.byteLength} out of bounds (1..${BROKER_FD_MAX_PAYLOAD_BYTES})`,
    );
  }
  const frame = Buffer.allocUnsafe(BROKER_FD_LEN_PREFIX_BYTES + jsonBytes.byteLength);
  frame.writeUInt32LE(jsonBytes.byteLength >>> 0, 0);
  jsonBytes.copy(frame, BROKER_FD_LEN_PREFIX_BYTES);
  return frame;
}

export interface DecodedBrokerFrame {
  rawByteLength: number;
  message: unknown;
}

/**
 * Incremental fail-closed [u32_le len][utf8_json] frame decoder for CR_BROKER_FD=3.
 */
export class BrokerFrameDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private poisoned = false;

  private fail(message: string): never {
    this.poisoned = true;
    throw new BrokerProtocolError(message);
  }

  push(chunk: Uint8Array): DecodedBrokerFrame[] {
    if (this.poisoned) {
      throw new BrokerProtocolError('BrokerFrameDecoder is in fail-closed error state');
    }
    if (chunk.byteLength > 0) {
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.pending = this.pending.length === 0 ? buf : Buffer.concat([this.pending, buf]);
    }
    const frames: DecodedBrokerFrame[] = [];
    while (this.pending.length >= BROKER_FD_LEN_PREFIX_BYTES) {
      const len = this.pending.readUInt32LE(0);
      if (len === 0) {
        this.fail('Broker frame length must be >= 1 (got 0)');
      }
      if (len > BROKER_FD_MAX_PAYLOAD_BYTES) {
        this.fail(`Broker frame length ${len} exceeds max ${BROKER_FD_MAX_PAYLOAD_BYTES}`);
      }
      const totalFrameBytes = BROKER_FD_LEN_PREFIX_BYTES + len;
      if (totalFrameBytes > MAX_WIRE_FRAME_BYTES) {
        this.fail(`Broker wire frame ${totalFrameBytes} exceeds cap ${MAX_WIRE_FRAME_BYTES}`);
      }
      if (this.pending.length < totalFrameBytes) break;

      const payload = this.pending.subarray(BROKER_FD_LEN_PREFIX_BYTES, totalFrameBytes);
      this.pending = this.pending.subarray(totalFrameBytes);

      let text: string;
      try {
        text = utf8FatalDecoder.decode(payload);
      } catch {
        this.fail('Broker frame contains invalid UTF-8');
      }
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        this.fail('Broker frame contains invalid JSON');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        this.fail('Broker frame JSON must be an object');
      }
      frames.push({ rawByteLength: len, message });
    }
    return frames;
  }

  hasTrailingBytes(): boolean {
    return this.pending.length > 0;
  }
}

// --- Parameter Schemas for the 6 Locked Messages ---

// Intentionally strips/ignores any guest-supplied run_id/session_id (host-authoritative).
const sessionInitParamsSchema = z.object({
  agent_name: z.string().min(1).max(128),
  agent_version: z.string().min(1).max(128),
  capabilities: z.array(z.string().min(1).max(64)).max(64).optional(),
}).strip();

const modelInferParamsSchema = z.strictObject({
  system: z.union([z.string(), z.array(z.record(z.string(), z.unknown()))]).optional(),
  instructions: z.string().optional(),
  tools: z.array(z.unknown()).max(256).optional(),
  stream: z.boolean().optional(),
  messages: z.array(z.unknown()).min(1).max(1024),
  max_output_tokens: z.number().int().positive().max(1_000_000).optional(),
  temperature: z.number().finite().min(0).max(2).optional(),
});

const idempotencyKeySchema = z.string().regex(/^[\x21-\x7e]{1,64}$/, 'idempotency_key must be 1..64 printable ASCII characters');

const judgeSubmitParamsSchema = z.union([
  z.strictObject({
    idempotency_key: idempotencyKeySchema,
    problem_id: z.string().min(1).max(128),
    answer: z.string().min(1).max(4096),
  }),
  z.strictObject({
    idempotency_key: idempotencyKeySchema,
    problem_id: z.string().min(1).max(128),
    language: z.string().min(1).max(128),
    source: z.string().min(1).refine(s => Buffer.byteLength(s, 'utf8') <= BROKER_MAX_SOURCE_BYTES, 'source exceeds 200KB'),
  }),
]);

const judgeStatusParamsSchema = z.strictObject({
  submission_id: z.string().min(1).max(64).optional(),
});

const contestFinishParamsSchema = z.strictObject({});

const diagEventParamsSchema = z.strictObject({
  level: z.enum(['debug', 'info', 'warn', 'error']),
  tag: z.string().min(1).max(64),
  message: z.string().max(4_096),
  fields: z.record(z.string(), z.unknown()).optional(),
});

// --- Model Inference Callback & Host-Credentialed Relay ---

export interface BrokerModelInferRequest {
  tools?: unknown[];
  stream?: boolean;
  turn: number;
  model: string;
  messages: unknown[];
  system?: string | Record<string, unknown>[];
  instructions?: string;
  locked_max_output_tokens: number;
  locked_temperature?: number;
  locked_reasoning_effort?: string;
  locked_service_tier?: string;
}

export interface BrokerModelInferResult {
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  model: string;
  text: string;
  finish_reason: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  request_id?: string | null;
  response_id?: string | null;
}

export type BrokerModelInfer = (
  request: BrokerModelInferRequest,
  signal: AbortSignal,
) => Promise<BrokerModelInferResult>;

/**
 * Real host-credentialed relay adapter for broker `model.infer`.
 * Credentials stay strictly on the host and are never serialized to guest frames or logs.
 */
export function createBrokerRelayInfer(opts: {
  api?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): BrokerModelInfer {
  const api = opts.api ?? 'chat-completions';
  const route = api === 'responses' ? '/responses' : api === 'anthropic-messages' ? '/messages' : '/chat/completions';
  const { target } = resolveRelayTarget(opts.baseUrl, route, api);
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? protocol.requestTimeoutMs;
  return async (req, signal) => {
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    reqSignal.throwIfAborted();
    if (req.model !== opts.model) throw new UnexpectedModelError();
    const tier = responsesServiceTier(req.locked_service_tier);
    if (route === '/messages' && (tier || req.locked_reasoning_effort)) throw new Error('Unsupported model settings');
    const body: Record<string, unknown> = {
      model: opts.model,
      ...(route === '/responses' ? { input: req.messages, max_output_tokens: req.locked_max_output_tokens }
        : { messages: req.messages, max_tokens: req.locked_max_output_tokens }),
      ...(req.system !== undefined && { system: req.system }),
      ...(req.instructions !== undefined && { instructions: req.instructions }),
      ...(req.tools && { tools: req.tools }),
      ...(req.stream && { stream: true }),
      ...(req.stream && route === '/chat/completions' && { stream_options: { include_usage: true } }),
      ...(req.locked_temperature !== undefined ? { temperature: req.locked_temperature } : {}),
      ...(req.locked_reasoning_effort && (route === '/responses' ? { reasoning: { effort: req.locked_reasoning_effort } } : { reasoning_effort: req.locked_reasoning_effort })),
    };
    const checked = route === '/responses' ? checkModelRequest(body, opts.model) : checkChatOrMessagesRequest(body, opts.model, route);
    if (tier) Object.assign(checked, { service_tier: tier });
    const response = await fetchFn(target, {
      method: 'POST',
      headers: forwardHeaders(route === '/messages' ? { 'anthropic-version': '2023-06-01' } : {}, opts.apiKey, api, route),
      body: JSON.stringify(checked),
      redirect: 'error',
      signal: reqSignal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Upstream model relay returned HTTP ${response.status}`);
    }
    const result = await decodeModelResponse(response, route, opts.model, reqSignal);
    if (credentialJson(result, opts.apiKey) !== JSON.stringify(result)) throw new Error('Unsafe model response');
    return result;
  };
}

// --- Host Broker Handler ---

export interface HostBrokerOptions {
  inputs: Inputs;
  runId: string;
  sessionId?: string;
  event: EventSink;
  infer: BrokerModelInfer;
  programJudge?: AnyProgramJudge;
  key?: string;
  maxTurns?: number;
  requestTimeoutMs?: number;
  maxOutputTokens?: number;
  onDiagLine?: (redactedJsonLine: string) => void;
  onTerminal?: (outcome: { status: 'completed' | 'void'; reason: string }) => void;
  now?: () => number;
  signal: AbortSignal;
  deadlineSignal?: AbortSignal;
}

export interface HostBrokerStats {
  model_turns: number;
  model_wait_ms: number;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  tool_call_count: number;
  tool_latencies_ms: number[];
  guest_diag_event_count: number;
  guest_diag_dropped_count: number;
}

export interface HostBrokerHandle {
  readonly sessionId: string;
  readonly match: ReturnType<typeof match>;
  readonly terminal: Promise<{ status: 'completed' | 'void'; reason: string }>;
  hasProtocolError(): boolean;
  stopInference(): void;
  drainRequests(): Promise<void>;
  drainReadable(timeoutMs?: number): Promise<void>;
  stats(): HostBrokerStats;
  close(): Promise<void>;
}

interface IdempotencyRecord {
  payloadSha256: string;
  resultPromise: Promise<{ submission_id?: string; verdict: string }>;
}

function submitPayloadSha256(params: z.infer<typeof judgeSubmitParamsSchema>): string {
  return createHash('sha256')
    .update(
      canonical({
        problem_id: params.problem_id,
        answer: 'answer' in params ? params.answer : null,
        language: 'language' in params ? params.language : null,
        source: 'source' in params ? params.source : null,
      }),
    )
    .digest('hex');
}

/**
 * Attaches the locked v1 CR_BROKER_FD=3 host broker handler to a bidirectional stream
 * (or separate readable/writable pair) connected to a guest process on FD 3.
 */
export function attachHostBroker(
  transport: Duplex | { readable: Readable; writable: Writable },
  opts: HostBrokerOptions,
): HostBrokerHandle {
  const readable: Readable = 'readable' in transport && 'writable' in transport && !('pipe' in transport && '_read' in transport)
    ? (transport as { readable: Readable; writable: Writable }).readable
    : (transport as Duplex);
  const writable: Writable = 'readable' in transport && 'writable' in transport && !('pipe' in transport && '_write' in transport)
    ? (transport as { readable: Readable; writable: Writable }).writable
    : (transport as Duplex);

  const now = opts.now ?? (() => performance.now());
  const sessionId = opts.sessionId ?? opts.runId;
  const presetName = resolveProtocolPreset(opts.inputs.contest.rules);
  const preset = protocolForPreset(presetName);
  const scoringMode = resolveScoringMode(opts.inputs.contest.rules);
  const maxTurns = opts.maxTurns ?? preset.maxTurns;
  const requestTimeoutMs = opts.requestTimeoutMs ?? preset.requestTimeoutMs;
  const maxOutputTokens = opts.maxOutputTokens ?? preset.maxOutputTokens;

  let terminalResolved = false;
  let resolveTerminal!: (outcome: { status: 'completed' | 'void'; reason: string }) => void;
  const terminal = new Promise<{ status: 'completed' | 'void'; reason: string }>(resolve => {
    resolveTerminal = resolve;
  });

  const sessionAbort = new AbortController();

  // Track remote submit deliveries so uncertain submits fail closed immediately without blind retry.
  const pendingDeliveries: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];

  const rejectAllPendingDeliveries = (err: unknown) => {
    while (pendingDeliveries.length > 0) {
      const waiter = pendingDeliveries.shift()!;
      waiter.reject(err);
    }
  };

  let contestMatch!: ReturnType<typeof match>;

  const endSession = (status: 'completed' | 'void', reason: string) => {
    if (terminalResolved) return;
    terminalResolved = true;
    closedForWork = true;
    contestMatch?.close();
    sessionAbort.abort();
    rejectAllPendingDeliveries(new Error(`Broker session ended (${reason}) before remote submission was delivered`));
    opts.onTerminal?.({ status, reason });
    resolveTerminal({ status, reason });
  };

  const wrappedJudge: AnyProgramJudge | undefined = opts.programJudge
    ? {
        ...opts.programJudge,
        submit: async (problem: string, language: string, source: string, signal: AbortSignal) => {
          const waiter = pendingDeliveries.shift();
          try {
            const remoteId = await opts.programJudge!.submit(problem, language, source, signal);
            waiter?.resolve();
            return remoteId;
          } catch (err) {
            waiter?.reject(err);
            throw err;
          }
        },
        verdicts: opts.programJudge.verdicts.bind(opts.programJudge) as AnyProgramJudge['verdicts'],
      } as AnyProgramJudge
    : undefined;

  contestMatch = match(opts.inputs, opts.event, wrappedJudge, now, undefined, {
    onFault: err => {
      rejectAllPendingDeliveries(err ?? new Error('Judge faulted before submission delivery'));
      endSession('void', 'judge_error');
    },
  });

  const decoder = new BrokerFrameDecoder();
  let expectedInboundSeq = 1;
  let nextOutboundSeq = 1;
  let initialized = false;
  let closedForWork = false;
  let protocolFailed = false;
  let inFlightTotal = 0;
  let inFlightModelInfer = 0;
  const activeReqIds = new Set<string>();
  const idempotencyCache = new Map<string, IdempotencyRecord>();
  const activeTasks = new Set<Promise<void>>();

  // Telemetry counters (strictly host-measured; diag.event never participates in scoring)
  let modelTurns = 0;
  let modelWaitMs = 0;
  let inputTokensTotal = 0;
  let outputTokensTotal = 0;
  let hasInputTokens = false;
  let hasOutputTokens = false;
  let toolCallCount = 0;
  const toolLatenciesMs: number[] = [];
  let diagEventCount = 0;
  let diagDroppedCount = 0;
  const diagWindowTimestamps: number[] = [];

  // Credential-redacting sink for guest diagnostic events
  let diagLineBuffer = '';
  const diagRedactor = redactCredentialStream(opts.key, bytes => {
    diagLineBuffer += bytes.toString('utf8');
    let nl = diagLineBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = diagLineBuffer.slice(0, nl);
      diagLineBuffer = diagLineBuffer.slice(nl + 1);
      if (line.length > 0) opts.onDiagLine?.(line);
      nl = diagLineBuffer.indexOf('\n');
    }
  });

  let writeChain = Promise.resolve();
  const sendResponse = (
    req_id: string,
    op: Exclude<BrokerOp, 'diag.event'>,
    payload: { ok: true; result: unknown } | { ok: false; error: BrokerErrorPayload },
  ): Promise<void> => {
    const envelope: BrokerResponseEnvelope = {
      v: BROKER_PROTOCOL_VERSION,
      kind: 'res',
      req_id,
      seq: nextOutboundSeq++,
      op,
      ...(payload.ok ? { ok: true, result: payload.result } : { ok: false, error: payload.error }),
    };
    let encoded: Buffer;
    try {
      encoded = encodeBrokerFrame(envelope);
    } catch (err) {
      failClosedProtocol(err instanceof Error ? err.message : 'Outbound broker frame exceeds protocol limits');
      return Promise.resolve();
    }
    writeChain = writeChain.then(
      () =>
        new Promise<void>(resolveWrite => {
          if (writable.destroyed || writable.writableEnded) {
            resolveWrite();
            return;
          }
          writable.write(encoded, err => {
            if (err && !terminalResolved && !protocolFailed) {
              endSession('void', 'sandbox_exited');
            }
            resolveWrite();
          });
        }),
    );
    return writeChain;
  };

  const failClosedProtocol = (reasonMessage: string) => {
    if (protocolFailed) return;
    protocolFailed = true;
    opts.event({ type: 'broker_protocol_error', reason: reasonMessage });
    endSession('void', 'sandbox_protocol_error');
    readable.destroy();
    writable.destroy();
  };

  const handleDiagEvent = (rawByteLength: number, params: unknown) => {
    // Overflow of single-frame cap (4,096 B), 20/s rate limit, or 2,000/run cap drops without voiding run.
    if (rawByteLength > DIAG_EVENT_MAX_BYTES) {
      diagDroppedCount++;
      return;
    }
    const parsed = diagEventParamsSchema.safeParse(params);
    if (!parsed.success) {
      diagDroppedCount++;
      return;
    }
    const ts = now();
    while (diagWindowTimestamps.length > 0 && ts - diagWindowTimestamps[0]! >= 1_000) {
      diagWindowTimestamps.shift();
    }
    if (diagEventCount >= DIAG_EVENT_PER_RUN_CAP || diagWindowTimestamps.length >= DIAG_EVENT_RATE_LIMIT_PER_SEC) {
      diagDroppedCount++;
      return;
    }
    diagWindowTimestamps.push(ts);
    diagEventCount++;
    const safeLine = credentialJson(
      {
        host_elapsed_ms: contestMatch.elapsed(),
        level: parsed.data.level,
        tag: parsed.data.tag,
        message: parsed.data.message,
        ...(parsed.data.fields !== undefined ? { fields: parsed.data.fields } : {}),
      },
      opts.key,
    );
    diagRedactor.push(Buffer.from(safeLine + '\n', 'utf8'));
  };

  const handleRequest = async (
    reqId: string,
    op: Exclude<BrokerOp, 'diag.event'>,
    params: unknown,
  ): Promise<void> => {
    const startMs = now();
    try {
      if (op === 'session.init') {
        const parsed = sessionInitParamsSchema.safeParse(params);
        if (!parsed.success) {
          failClosedProtocol('Invalid session.init parameters');
          return;
        }
        initialized = true;
        opts.event({
          type: 'broker_session_init',
          agent_name: parsed.data.agent_name,
          agent_version: parsed.data.agent_version,
        });
        await sendResponse(reqId, op, {
          ok: true,
          result: {
            run_id: opts.runId,
            session_id: sessionId,
            contest_id: opts.inputs.contest.contest_id,
            data_version: opts.inputs.contest.data_version,
            scoring_mode: scoringMode,
            judge_kind: opts.inputs.contest.judge.kind,
            problems: opts.inputs.contest.problems.map(p => ({ id: p.id, max_points: p.max_points })),
            allowed_languages:
              opts.inputs.contest.judge.kind !== 'local'
                ? Object.keys(opts.inputs.contest.judge.languages)
                : [],
            rules: {
              time_limit_ms: opts.inputs.contest.rules.time_limit_ms,
              remaining_ms: Math.max(0, opts.inputs.contest.rules.time_limit_ms - contestMatch.elapsed()),
              max_submissions: opts.inputs.contest.rules.max_submissions,
              max_turns: maxTurns,
            },
            materials: {
              pdf_path: '/inputs/problems.pdf',
              attachments: opts.inputs.attachments.map(a => `/inputs/attachments/${a.name}`),
            },
          },
        });
        return;
      }

      if (op === 'model.infer') {
        const parsed = modelInferParamsSchema.safeParse(params);
        if (!parsed.success) {
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'invalid_params', message: 'Invalid model.infer parameters', retryable: false },
          });
          return;
        }
        if (closedForWork || sessionAbort.signal.aborted || opts.signal.aborted) {
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'contest_closed', message: 'Contest session is closed', retryable: false },
          });
          return;
        }
        if (contestMatch.elapsed() >= opts.inputs.contest.rules.time_limit_ms) {
          endSession('completed', 'time_limit');
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'contest_closed', message: 'Contest time limit reached', retryable: false },
          });
          return;
        }
        if (modelTurns >= maxTurns) {
          endSession('completed', 'turn_limit');
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'turn_limit', message: 'Run model turn limit reached', retryable: false },
          });
          return;
        }

        const turn = ++modelTurns;
        const profile = opts.inputs.profile;
        opts.event({ type: 'model_request', turn, model: profile.model });
        const turnStart = now();
        const apiSignal = AbortSignal.any([
          opts.signal,
          sessionAbort.signal,
          ...(opts.deadlineSignal ? [opts.deadlineSignal] : []),
          AbortSignal.timeout(requestTimeoutMs),
        ]);
        let inferResult: BrokerModelInferResult;
        try {
          inferResult = await opts.infer(
            {
              turn,
              model: profile.model,
              messages: parsed.data.messages,
              system: parsed.data.system,
              instructions: parsed.data.instructions,
              ...(parsed.data.tools && { tools: parsed.data.tools }),
              ...(parsed.data.stream && { stream: true }),
              // Host enforces locked parameters regardless of guest-requested overrides.
              locked_max_output_tokens: maxOutputTokens,
              ...(profile.harness === 'builtin-responses' ? { locked_temperature: profile.temperature } : {}),
              ...(profile.harness === 'codex'
                ? {
                    locked_reasoning_effort: profile.reasoning_effort,
                    locked_service_tier: profile.service_tier,
                  }
                : {}),
            },
            apiSignal,
          );
        } catch (err) {
          const durationMs = Math.max(0, Math.round(now() - turnStart));
          modelWaitMs += durationMs;
          const code = err instanceof UnexpectedModelError ? err.code : 'model_request_failed';
          if (!opts.signal.aborted && !sessionAbort.signal.aborted && !closedForWork) {
            endSession('void', code);
          }
          await sendResponse(reqId, op, {
            ok: false,
            error: {
              code,
              message: code === 'unexpected_model' ? 'Upstream returned unexpected model' : 'Model inference failed',
              retryable: false,
            },
          });
          return;
        }

        const durationMs = Math.max(0, Math.round(now() - turnStart));
        modelWaitMs += durationMs;
        if (inferResult.usage) {
          const inp = inferResult.usage.input_tokens ?? inferResult.usage.prompt_tokens;
          const out = inferResult.usage.output_tokens ?? inferResult.usage.completion_tokens;
          if (typeof inp === 'number' && Number.isFinite(inp) && inp >= 0) {
            inputTokensTotal += Math.round(inp);
            hasInputTokens = true;
          }
          if (typeof out === 'number' && Number.isFinite(out) && out >= 0) {
            outputTokensTotal += Math.round(out);
            hasOutputTokens = true;
          }
        }
        opts.event({
          type: 'model_response',
          turn,
          model: inferResult.model || profile.model,
          request_id: inferResult.request_id ?? null,
          response_id: inferResult.response_id ?? null,
          usage: inferResult.usage ?? null,
          duration_ms: durationMs,
        });
        if (inferResult.model && inferResult.model !== profile.model) {
          endSession('void', 'unexpected_model');
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'unexpected_model', message: 'Upstream returned unexpected model', retryable: false },
          });
          return;
        }

        await sendResponse(reqId, op, {
          ok: true,
          result: {
            turn,
            model: inferResult.model || profile.model,
            text: inferResult.text,
            finish_reason: inferResult.finish_reason,
            ...(inferResult.tool_calls && { tool_calls: inferResult.tool_calls }),
            ...(inferResult.usage ? { usage: inferResult.usage } : {}),
            duration_ms: durationMs,
          },
        });
        return;
      }

      if (op === 'judge.submit') {
        toolCallCount++;
        const parsed = judgeSubmitParamsSchema.safeParse(params);
        if (!parsed.success) {
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'invalid_submission', message: 'Invalid judge.submit parameters', retryable: false },
          });
          return;
        }
        const key = parsed.data.idempotency_key;
        const payloadHash = submitPayloadSha256(parsed.data);
        const existing = idempotencyCache.get(key);
        if (existing) {
          if (existing.payloadSha256 !== payloadHash) {
            await sendResponse(reqId, op, {
              ok: false,
              error: {
                code: 'idempotency_conflict',
                message: `idempotency_key "${key}" reused with a different submission payload`,
                retryable: false,
              },
            });
            return;
          }
          try {
            const cached = await existing.resultPromise;
            await sendResponse(reqId, op, {
              ok: true,
              result: {
                ...(cached.submission_id !== undefined ? { submission_id: cached.submission_id } : {}),
                verdict: cached.verdict,
                deduplicated: true,
              },
            });
          } catch (err) {
            const isUnconfirmed = err instanceof JudgeInfrastructureError && err.code === 'submission_unconfirmed';
            await sendResponse(reqId, op, {
              ok: false,
              error: {
                code: isUnconfirmed ? 'submission_unconfirmed' : 'judge_error',
                message: 'Remote submission could not be confirmed',
                retryable: false,
              },
            });
          }
          return;
        }

        if (closedForWork) {
          await sendResponse(reqId, op, {
            ok: true,
            result: { verdict: 'contest_closed', deduplicated: false },
          });
          return;
        }

        // Synchronously reserve idempotency_key BEFORE any await so concurrent pipelined
        // judge.submit requests with the same key deduplicate or report idempotency_conflict cleanly.
        let resolveEntry!: (val: { submission_id?: string; verdict: string }) => void;
        let rejectEntry!: (err: unknown) => void;
        const resultPromise = new Promise<{ submission_id?: string; verdict: string }>((res, rej) => {
          resolveEntry = res;
          rejectEntry = rej;
        });
        void resultPromise.catch(() => {});
        idempotencyCache.set(key, { payloadSha256: payloadHash, resultPromise });

        let deliveryPromise: Promise<void> | undefined;
        if (wrappedJudge && 'source' in parsed.data) {
          deliveryPromise = new Promise<void>((resolveDelivery, rejectDelivery) => {
            pendingDeliveries.push({ resolve: resolveDelivery, reject: rejectDelivery });
          });
          // Avoid unhandled rejection if submit short-circuits before calling wrappedJudge.
          void deliveryPromise.catch(() => {});
        }

        const submitPayload = 'answer' in parsed.data
          ? { problem_id: parsed.data.problem_id, answer: parsed.data.answer }
          : { problem_id: parsed.data.problem_id, language: parsed.data.language, source: parsed.data.source };

        let submitted: ReturnType<typeof contestMatch.submit>;
        try {
          submitted = contestMatch.submit(submitPayload);
        } catch (err) {
          if (deliveryPromise) pendingDeliveries.pop();
          rejectEntry(err);
          throw err;
        }

        if (deliveryPromise) {
          if (submitted.verdict !== 'pending') {
            // match.submit rejected before invoking remote judge; remove unused waiter.
            pendingDeliveries.pop();
          } else {
            try {
              await deliveryPromise;
            } catch (err) {
              // Uncertain or failed remote submit: NEVER blind retry, NEVER return WA -> void (judge_error).
              rejectEntry(err);
              endSession('void', 'judge_error');
              const isUnconfirmed = err instanceof JudgeInfrastructureError && err.code === 'submission_unconfirmed';
              await sendResponse(reqId, op, {
                ok: false,
                error: {
                  code: isUnconfirmed ? 'submission_unconfirmed' : 'judge_error',
                  message: 'Remote submission could not be confirmed',
                  retryable: false,
                },
              });
              return;
            }
          }
        }

        const entry = {
          ...(submitted.submission_id !== undefined ? { submission_id: submitted.submission_id } : {}),
          verdict: submitted.verdict,
        };
        resolveEntry(entry);

        await sendResponse(reqId, op, {
          ok: true,
          result: {
            ...(entry.submission_id !== undefined ? { submission_id: entry.submission_id } : {}),
            verdict: entry.verdict,
            deduplicated: false,
          },
        });
        return;
      }

      if (op === 'judge.status') {
        toolCallCount++;
        const parsed = judgeStatusParamsSchema.safeParse(params);
        if (!parsed.success) {
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'invalid_params', message: 'Invalid judge.status parameters', retryable: false },
          });
          return;
        }
        const statusResult = contestMatch.status(parsed.data.submission_id);
        await sendResponse(reqId, op, { ok: true, result: statusResult });
        return;
      }

      if (op === 'contest.finish') {
        toolCallCount++;
        const parsed = contestFinishParamsSchema.safeParse(params);
        if (!parsed.success) {
          await sendResponse(reqId, op, {
            ok: false,
            error: { code: 'invalid_params', message: 'Invalid contest.finish parameters', retryable: false },
          });
          return;
        }
        endSession('completed', 'finish');
        await sendResponse(reqId, op, { ok: true, result: { status: 'finished' } });
        return;
      }
    } finally {
      if (op === 'judge.submit' || op === 'judge.status' || op === 'contest.finish') {
        toolLatenciesMs.push(Math.max(0, Math.round(now() - startMs)));
      }
      inFlightTotal--;
      if (op === 'model.infer') inFlightModelInfer--;
      activeReqIds.delete(reqId);
    }
  };

  const ingestFrame = (frame: DecodedBrokerFrame) => {
    if (protocolFailed) return;
    const raw = frame.message as Record<string, unknown>;

    if (raw.v !== BROKER_PROTOCOL_VERSION) {
      failClosedProtocol(`Unsupported broker protocol version: ${String(raw.v)}`);
      return;
    }
    const kind = raw.kind;
    if (kind !== 'req' && kind !== 'evt') {
      failClosedProtocol(`Invalid inbound broker message kind: ${String(kind)}`);
      return;
    }
    const seq = raw.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq !== expectedInboundSeq) {
      failClosedProtocol(`Out-of-order broker seq: expected ${expectedInboundSeq}, got ${String(seq)}`);
      return;
    }
    expectedInboundSeq++;

    const op = raw.op;
    if (typeof op !== 'string' || !(brokerOps as readonly string[]).includes(op)) {
      failClosedProtocol(`Unknown broker op: ${String(op)}`);
      return;
    }

    if (!initialized) {
      if (seq !== 1 || kind !== 'req' || op !== 'session.init') {
        failClosedProtocol(`First broker message must be session.init req with seq=1 (got ${kind} ${op} seq=${seq})`);
        return;
      }
    } else if (op === 'session.init') {
      failClosedProtocol('Duplicate session.init request');
      return;
    }

    if (op === 'diag.event') {
      if (kind !== 'evt') {
        failClosedProtocol('diag.event must use kind="evt"');
        return;
      }
      handleDiagEvent(frame.rawByteLength, raw.params);
      return;
    }

    if (kind !== 'req') {
      failClosedProtocol(`Op ${op} must use kind="req"`);
      return;
    }

    const reqId = raw.req_id;
    if (typeof reqId !== 'string' || reqId.length === 0 || reqId.length > 128) {
      failClosedProtocol('Broker request requires non-empty string req_id');
      return;
    }
    if (activeReqIds.has(reqId)) {
      failClosedProtocol(`Duplicate active req_id: ${reqId}`);
      return;
    }
    if (inFlightTotal >= BROKER_MAX_INFLIGHT_REQUESTS) {
      failClosedProtocol(`Exceeded max in-flight requests (${BROKER_MAX_INFLIGHT_REQUESTS})`);
      return;
    }
    if (op === 'model.infer' && inFlightModelInfer >= BROKER_MAX_INFLIGHT_MODEL_INFER) {
      failClosedProtocol(`Exceeded max in-flight model.infer requests (${BROKER_MAX_INFLIGHT_MODEL_INFER})`);
      return;
    }

    activeReqIds.add(reqId);
    inFlightTotal++;
    if (op === 'model.infer') inFlightModelInfer++;

    const task = handleRequest(reqId, op as Exclude<BrokerOp, 'diag.event'>, raw.params ?? {}).catch(err => {
      if (err instanceof BrokerProtocolError) {
        failClosedProtocol(err.message);
      } else {
        opts.event({ type: 'broker_internal_error', reason: err instanceof Error ? err.message : String(err) });
        endSession('void', 'runner_error');
      }
    });
    activeTasks.add(task);
    void task.finally(() => activeTasks.delete(task));
  };

  let readableFinished = false;
  let resolveReadableDone!: () => void;
  const readableDone = new Promise<void>(resolve => {
    resolveReadableDone = resolve;
  });
  const markReadableDone = () => {
    if (readableFinished) return;
    readableFinished = true;
    resolveReadableDone();
  };

  readable.on('data', (chunk: Buffer) => {
    if (protocolFailed || closedForWork) return;
    let frames: DecodedBrokerFrame[];
    try {
      frames = decoder.push(chunk);
    } catch (err) {
      failClosedProtocol(err instanceof Error ? err.message : 'Frame decoding failed');
      return;
    }
    for (const frame of frames) {
      ingestFrame(frame);
      if (protocolFailed || closedForWork) break;
    }
  });

  readable.on('end', () => {
    if (!protocolFailed && !closedForWork && decoder.hasTrailingBytes()) {
      failClosedProtocol('Truncated trailing broker frame at EOF');
    }
    markReadableDone();
  });

  readable.on('close', () => {
    if (!protocolFailed && !closedForWork && decoder.hasTrailingBytes()) {
      failClosedProtocol('Truncated trailing broker frame at close');
    }
    markReadableDone();
  });

  readable.on('error', () => {
    markReadableDone();
    if (!terminalResolved && !protocolFailed) {
      endSession('void', 'sandbox_exited');
    }
  });

  if ((writable as unknown) !== (readable as unknown)) {
    writable.on('error', () => {
      if (!terminalResolved && !protocolFailed) {
        endSession('void', 'sandbox_exited');
      }
    });
  }

  const onAbort = () => {
    if (!terminalResolved) {
      endSession('void', 'interrupted');
    }
  };
  if (opts.signal.aborted) onAbort();
  else opts.signal.addEventListener('abort', onAbort, { once: true });

  const onDeadline = () => {
    if (!terminalResolved) {
      endSession('completed', 'time_limit');
    }
  };
  if (opts.deadlineSignal) {
    if (opts.deadlineSignal.aborted) onDeadline();
    else opts.deadlineSignal.addEventListener('abort', onDeadline, { once: true });
  }

  // Stop inference immediately, but keep decoding trailing frames until EOF.
  const stopInference = () => sessionAbort.abort();
  const drainRequests = async () => {
    closedForWork = true;
    stopInference();
    rejectAllPendingDeliveries(new Error('Broker closed before remote submission was delivered'));
    await Promise.allSettled([...activeTasks, writeChain]);
  };

  return {
    sessionId,
    match: contestMatch,
    terminal,
    hasProtocolError: () => protocolFailed,
    stopInference,
    drainRequests,
    async drainReadable(timeoutMs = 250) {
      if (readableFinished || protocolFailed || readable.readableEnded || readable.destroyed) return;
      await Promise.race([
        readableDone,
        new Promise<void>(resolveTimeout => {
          const t = setTimeout(resolveTimeout, timeoutMs);
          t.unref();
        }),
      ]);
    },
    stats: () => ({
      model_turns: modelTurns,
      model_wait_ms: Math.round(modelWaitMs),
      total_input_tokens: hasInputTokens ? inputTokensTotal : null,
      total_output_tokens: hasOutputTokens ? outputTokensTotal : null,
      tool_call_count: toolCallCount,
      tool_latencies_ms: [...toolLatenciesMs],
      guest_diag_event_count: diagEventCount,
      guest_diag_dropped_count: diagDroppedCount,
    }),
    async close() {
      opts.signal.removeEventListener('abort', onAbort);
      opts.deadlineSignal?.removeEventListener('abort', onDeadline);
      await drainRequests();
      diagRedactor.end();
      if (diagLineBuffer.trim().length > 0) {
        opts.onDiagLine?.(diagLineBuffer.trim());
        diagLineBuffer = '';
      }
      await contestMatch.dispose();
    },
  };
}

export interface RunBrokerSessionOptions {
  inputs: Inputs;
  out: string;
  image: string;
  infer: BrokerModelInfer;
  programJudge?: AnyProgramJudge;
  key?: string;
  runId?: string;
  backend?: ExecutorBackend;
  topology?: ExecutionTopology;
  abiProfile?: string;
  kernelSha?: string | null;
  signal: AbortSignal;
  transport: Duplex | { readable: Readable; writable: Writable };
  guestExited: Promise<number | null>;
  cancelGuest?: () => Promise<void>;
}

/**
 * Full host-side contest session runner over CR_BROKER_FD=3 that writes standard
 * ContestReplay artifacts (`run.json`, `events.jsonl`, `guest.diag.jsonl`) using
 * host monotonic time and authoritative OJ verdicts.
 */
export async function runBrokerFdSession(opts: RunBrokerSessionOptions): Promise<{
  runId: string;
  directory: string;
  status: 'completed' | 'void';
  reason: string;
  score: number | null;
  telemetry: TelemetryProjectionV1;
  fingerprint: EnvironmentFingerprintV1;
}> {
  const runId = opts.runId ?? randomUUID();
  const directory = resolve(opts.out, runId);
  const presetName = resolveProtocolPreset(opts.inputs.contest.rules);
  const preset = protocolForPreset(presetName);
  const effectiveProtocolDigest = protocolDigestForPreset(presetName);
  const scoringMode = resolveScoringMode(opts.inputs.contest.rules);
  const wallStart = performance.now();

  await mkdir(resolve(opts.out), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });

  const fingerprint = computeEnvironmentFingerprint({
    backend: opts.backend ?? 'local-mock',
    backend_version: '0.2.0',
    kernel_sha: opts.kernelSha ?? null,
    image_or_rootfs_sha: opts.image,
    abi_profile: opts.abiProfile ?? 'linux-x86_64-broker-fd-v1',
    topology: opts.topology ?? 'container_1to1',
    harness_version: opts.inputs.agent.harness.version,
    toolchain_version: null,
    resource_limits: preset.sandbox,
    protocol_fingerprint: effectiveProtocolDigest,
  });

  const runMeta: Record<string, unknown> = {
    schema_version: 1,
    run_id: runId,
    created_at: new Date().toISOString(),
    contest_id: opts.inputs.contest.contest_id,
    data_version: opts.inputs.contest.data_version,
    local_inputs: {
      contest: opts.inputs.contestPath,
      agent: opts.inputs.agentPath,
      pdf: opts.inputs.pdfPath,
      judge: opts.inputs.judgePath,
    },
    input_sha256: {
      contest: opts.inputs.contestDigest,
      pdf: opts.inputs.contest.statement.sha256,
      judge: opts.inputs.contest.judge.kind === 'local' ? opts.inputs.contest.judge.answers.sha256 : undefined,
    },
    contest_title: opts.inputs.contest.title,
    contest_revision: opts.inputs.contestRevision,
    problems: opts.inputs.contest.problems.map(({ id, max_points }) => ({ id, max_points })),
    protocol_id: 'broker-fd-v1',
    protocol_version: 2,
    protocol_preset: presetName,
    scoring_mode: scoringMode,
    protocol_sha256: effectiveProtocolDigest,
    rules: opts.inputs.contest.rules,
    agent_id: opts.inputs.agent.agent_id,
    ...(opts.inputs.agentName ? { agent_name: opts.inputs.agentName } : {}),
    agent_revision: agentRevision(opts.inputs, opts.image),
    agent_digests: {
      source_sha256: opts.inputs.agentDigest,
      profile_sha256: opts.inputs.profileDigest,
      native_sha256: opts.inputs.nativeDigest,
      effective_sha256: opts.inputs.effectiveDigest,
    },
    harness: opts.inputs.agent.harness,
    runner_version: '0.2.0',
    adapter_version: '0.2.0',
    judge_kind: opts.inputs.contest.judge.kind,
    sandbox: { runtime: fingerprint.backend, image: opts.image, resources: preset.sandbox },
    environment_fingerprint: fingerprint,
    model: {
      model: opts.inputs.profile.model,
      api: opts.inputs.profile.api,
      base_url: opts.inputs.profile.base_url,
      vendor: opts.inputs.vendor,
      model_family_id: opts.inputs.profile.model_family_id,
      speed_tier: opts.inputs.speedTier,
    },
  };

  const runJsonPath = join(directory, 'run.json');
  await writeFile(runJsonPath, credentialJson(runMeta, opts.key, 2) + '\n', { mode: 0o600, flag: 'wx' });

  const log: WriteStream = createWriteStream(join(directory, 'events.jsonl'), { mode: 0o600, flags: 'wx' });
  const logClosed = finished(log);
  void logClosed.catch(() => {});
  await once(log, 'open');

  const diagStream: WriteStream = createWriteStream(join(directory, 'guest.diag.jsonl'), { mode: 0o600, flags: 'wx' });
  const diagClosed = finished(diagStream);
  void diagClosed.catch(() => {});
  await once(diagStream, 'open');

  let elapsed = () => 0;
  let seq = 0;
  const event: EventSink = entry => {
    log.write(credentialJson({ schema_version: 1, seq: ++seq, elapsed_ms: elapsed(), ...entry }, opts.key) + '\n');
  };

  const deadline = new AbortController();
  const broker = attachHostBroker(opts.transport, {
    inputs: opts.inputs,
    runId,
    sessionId: runId,
    event,
    infer: opts.infer,
    programJudge: opts.programJudge,
    key: opts.key,
    maxTurns: preset.maxTurns,
    requestTimeoutMs: preset.requestTimeoutMs,
    maxOutputTokens: preset.maxOutputTokens,
    onDiagLine: line => {
      if (!diagStream.destroyed) diagStream.write(line + '\n');
    },
    signal: opts.signal,
    deadlineSignal: deadline.signal,
  });
  elapsed = broker.match.elapsed;

  const timer = setTimeout(() => deadline.abort(), opts.inputs.contest.rules.time_limit_ms);
  timer.unref();
  event({ type: 'run_started', started_at: new Date().toISOString() });

  let status: 'completed' | 'void' = 'void';
  let reason = 'runner_error';
  let exitCode: number | null = null;
  let settleMs: number | null = null;
  let telemetry!: TelemetryProjectionV1;

  try {
    const execStart = performance.now();
    const outcome = await Promise.race([
      broker.terminal,
      opts.guestExited.then(code => {
        exitCode = code;
        return code === 0
          ? { status: 'completed' as const, reason: 'agent_ended' }
          : { status: 'void' as const, reason: 'sandbox_exited' };
      }),
    ]);
    const executionMs = Math.max(0, Math.round(performance.now() - execStart));
    status = outcome.status;
    reason = outcome.reason;

    broker.stopInference();
    // Drain any already-queued bytes / EOF on readable before finalizing agent_ended,
    // so corrupt or truncated trailing frames from a guest exiting 0 always fail closed.
    if (reason === 'agent_ended' && !broker.hasProtocolError()) {
      await broker.drainReadable(250);
    }
    if (broker.hasProtocolError()) {
      status = 'void';
      reason = 'sandbox_protocol_error';
    }

    if (
      reason === 'sandbox_protocol_error' ||
      reason === 'judge_error' ||
      reason === 'interrupted' ||
      reason === 'time_limit'
    ) {
      await opts.cancelGuest?.().catch(() => {});
    }

    if (exitCode === null) {
      exitCode = await Promise.race([
        opts.guestExited,
        new Promise<null>(resolveTimeout => {
          const t = setTimeout(() => resolveTimeout(null), 1_500);
          t.unref();
        }),
      ]);
    }

    await broker.drainRequests();
    if (status === 'completed' && !broker.hasProtocolError()) {
      const settleStart = performance.now();
      if (!broker.match.failed() && broker.match.hasPending()) event({ type: 'settling' });
      try {
        await broker.match.settle(AbortSignal.any([opts.signal, AbortSignal.timeout(preset.settlementMs)]));
      } catch {
        status = 'void';
        reason = opts.signal.aborted ? 'interrupted' : broker.match.failed() ? 'judge_error' : 'judge_unsettled';
      }
      settleMs = Math.max(0, Math.round(performance.now() - settleStart));
    }
    await broker.close();
    if (broker.hasProtocolError()) {
      status = 'void';
      reason = 'sandbox_protocol_error';
    }

    const s = broker.stats();
    telemetry = buildDockerTelemetryProjection({
      run_id: runId,
      sandbox_instance_id: runId,
      session_id: runId,
      domain_id: runId,
      backend: fingerprint.backend,
      exit_code: exitCode,
      host: {
        wall_ms: Math.max(0, Math.round(performance.now() - wallStart)),
        prepare_ms: 0,
        execution_ms: executionMs,
        settle_ms: settleMs,
        settle_absent: settleMs === null,
        model_turns: s.model_turns,
        model_wait_ms: s.model_wait_ms,
        total_input_tokens: s.total_input_tokens,
        total_output_tokens: s.total_output_tokens,
        tool_call_count: s.tool_call_count,
        tool_latencies_ms: s.tool_latencies_ms,
        guest_diag_event_count: s.guest_diag_event_count,
        guest_diag_dropped_count: s.guest_diag_dropped_count,
      },
    });
  } finally {
    clearTimeout(timer);
    await broker.close().catch(() => {});
    diagStream.end();
    await diagClosed.catch(() => {});

    const finalScore = status === 'completed' ? broker.match.score() : null;
    const tmpRunJson = `${runJsonPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        tmpRunJson,
        credentialJson(
          {
            ...runMeta,
            ...(telemetry ? { execution_telemetry: telemetry } : {}),
            finished_at: new Date().toISOString(),
          },
          opts.key,
          2,
        ) + '\n',
        { mode: 0o600, flag: 'wx' },
      );
      await rename(tmpRunJson, runJsonPath);
    } catch {
      await rm(tmpRunJson, { force: true }).catch(() => {});
    }

    event({
      type: 'run_ended',
      status,
      reason,
      score: finalScore,
      max_score: opts.inputs.contest.problems.reduce((sum, p) => sum + p.max_points, 0),
    });
    log.end();
    await logClosed;
  }

  return {
    runId,
    directory,
    status,
    reason,
    score: status === 'completed' ? broker.match.score() : null,
    telemetry,
    fingerprint,
  };
}
