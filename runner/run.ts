import { randomUUID } from 'node:crypto';
import { constants, createWriteStream, type WriteStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ResponseInput } from 'openai/resources/responses/responses.js';
import { z } from 'zod';
import { createContest, createMcp, finishArgs, statusArgs, submitArgs, type EventSink } from './contest.js';
import { protocol, protocolDigestForPreset, protocolForPreset, resolveProtocolPreset, resolveScoringMode } from './protocol.js';
import {
  normalizeRemoteJudgeAuth,
  resolveEffectivePointsKnown,
  resolveOjAccountPolicy,
  selectMatchingOjAccounts,
  type Inputs,
} from './config.js';
import { renderPdf, resources, SandboxCleanupError } from './docker.js';
import { Supervisor, executionRevision, type ExecutionSpec } from './executor/supervisor.js';
import { vexelFailureReason } from './executor/vexelos-executor.js';
import { attachHostBroker, createBrokerRelayInfer, type BrokerModelInfer, type HostBrokerHandle } from './executor/broker-fd.js';
import {
  buildCrashTelemetryProjection,
  buildDockerTelemetryProjection,
  mergeHostMeasurementsIntoTelemetry,
  type HostTelemetryMeasurements,
  type TelemetryProjectionV1,
} from './executor/telemetry.js';
import type {
  EnvironmentFingerprintV1,
  ExecutionHandle,
  ExecutorCollectResult,
  ExecutorV1,
  LifecycleState,
  StartedExecution,
} from './executor/types.js';
import { match, type AnyProgramJudge } from './match.js';
import { createProgramJudge, OjAccountPool, OjAccounts, type OjAccountLease, type ProgramJudge as UnifiedProgramJudge } from './judges/index.js';
import { codexConfig, serveContestChannels, type ContestChannelsHandle, type SessionArchiveResult } from './codex.js';
import type { Infer } from './model.js';
import { send } from './wire.js';
import { credentialJson, redactCredentialStream } from './credential-redaction.js';

const ready = z.strictObject({ op: z.literal('ready') });
const next = z.strictObject({ op: z.literal('next') });
const tool = z.strictObject({ op: z.literal('tool'), index: z.number().int().nonnegative() });
class RunFailure extends Error {}

function interrupt(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

function waitForGraceExit(exited: Promise<number | null>, signal: AbortSignal, ms = 1_500): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  return new Promise<void>(resolve => {
    const done = () => {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    onAbort = done;
    timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener('abort', done, { once: true });
    void exited.then(done, done);
  });
}

export const SESSION_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024;
const SESSION_ARCHIVE_MAX_FILES = 256;
const SESSION_ARCHIVE_MAX_ENTRIES = 2048;
const SESSION_ARCHIVE_MAX_DEPTH = 8;

export async function archiveSessionDir(
  sourceDir: string,
  targetDir: string,
  key?: string,
  maxBytes = SESSION_ARCHIVE_MAX_BYTES,
  maxEntriesVisited = SESSION_ARCHIVE_MAX_ENTRIES,
): Promise<string[]> {
  let rootInfo;
  try { rootInfo = await lstat(sourceDir); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return [];
  const rootReal = await realpath(sourceDir);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;

  const archived: string[] = [];
  let remaining = maxBytes;
  let entriesVisited = 0;

  const walk = async (currentDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > SESSION_ARCHIVE_MAX_DEPTH || remaining <= 0 || archived.length >= SESSION_ARCHIVE_MAX_FILES || entriesVisited >= maxEntriesVisited) return;
    const names = (await readdir(currentDir)).sort();
    for (const name of names) {
      if (remaining <= 0 || archived.length >= SESSION_ARCHIVE_MAX_FILES || ++entriesVisited > maxEntriesVisited) break;
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) continue;
      const srcPath = join(currentDir, name);
      let info;
      try { info = await lstat(srcPath); } catch { continue; }
      if (info.isSymbolicLink()) continue;
      let resolvedPath: string;
      try { resolvedPath = await realpath(srcPath); } catch { continue; }
      if (!resolvedPath.startsWith(rootPrefix)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (info.isDirectory()) {
        await walk(srcPath, rel, depth + 1);
      } else if (info.isFile()) {
        if (info.nlink > 1) continue;
        let handle;
        try { handle = await open(srcPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
        catch { continue; }
        try {
          const statInfo = await handle.stat();
          if (!statInfo.isFile() || statInfo.nlink > 1) continue;
          const destPath = join(targetDir, ...rel.split('/'));
          await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
          const out = createWriteStream(destPath, { mode: 0o600, flags: 'wx' });
          const outClosed = finished(out);
          void outClosed.catch(() => {});
          await once(out, 'open');
          let truncated = false;
          const redactor = redactCredentialStream(key, bytes => {
            if (truncated || out.destroyed || bytes.length === 0) return;
            if (bytes.length <= remaining) {
              remaining -= bytes.length;
              out.write(bytes);
            } else {
              if (remaining > 0) out.write(bytes.subarray(0, remaining));
              remaining = 0;
              truncated = true;
              out.write('\n[cr: session archive truncated at byte limit]\n');
            }
          });
          const buf = Buffer.alloc(64 * 1024);
          let pos = 0;
          try {
            while (!truncated && remaining > 0) {
              const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
              if (!bytesRead) break;
              pos += bytesRead;
              redactor.push(Buffer.from(buf.subarray(0, bytesRead)));
            }
            redactor.end();
          } finally {
            out.end();
            await outClosed;
          }
          await chmod(destPath, 0o600).catch(() => {});
          archived.push(rel);
        } finally {
          await handle.close();
        }
      }
    }
  };

  await walk(sourceDir, '', 0);
  return archived;
}

export async function runBench(inputs: Inputs, opts: {
  out: string; image: string; infer?: Infer; key?: string; programJudge?: AnyProgramJudge; signal: AbortSignal;
  runId?: string;
  executor?: ExecutorV1;
  execution?: ExecutionSpec;
  brokerInfer?: BrokerModelInfer;
  replayModel?: ReturnType<typeof import('./replay-model.js').createReplayModel>;
  ojAccounts?: OjAccounts;
  ojPool?: OjAccountPool;
  onStart?: (id: string, directory: string) => void;
  onLifecycleState?: (state: LifecycleState, handle?: ExecutionHandle) => void;
}) {
  const runId = opts.runId ?? randomUUID();
  const directory = resolve(opts.out, runId);
  const supervisor = new Supervisor(directory, runId, opts.execution, opts.executor, opts.onLifecycleState);
  const { executor, transition: transitionLifecycle, execution } = supervisor;
  const vm = execution.backend === 'vexelos-vm' ? execution : undefined;
  if (opts.replayModel && (opts.brokerInfer || opts.infer || (!vm && inputs.profile.harness !== 'codex'))) {
    throw new Error('Model replay requires an exclusive Codex or broker relay');
  }
  const protocolId = vm ? 'broker-fd-v1' : inputs.profile.harness === 'codex' ? 'codex-pdf-pages-mcp' : protocol.id;
  if (vm && vm.rootfs_sha !== opts.image) throw new Error('VexelOS image mismatch');
  const presetName = resolveProtocolPreset(inputs.contest.rules);
  const preset = protocolForPreset(presetName);
  const effectiveProtocolDigest = protocolDigestForPreset(presetName);
  const scoringMode = resolveScoringMode(inputs.contest.rules);
  const defaults = inputs.profile.harness === 'codex' ? preset.sandbox : resources;
  const sandboxResources = vm
    ? { ...defaults, memory: vm.session_memory, session_memory: vm.session_memory }
    : defaults;
  const runWallStartPerf = supervisor.now();
  await mkdir(resolve(opts.out), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const effectivePointsKnown = inputs.contest.judge.kind !== 'local'
    ? resolveEffectivePointsKnown(inputs.contest.judge, inputs.contest.problems)
    : undefined;
  const normalizedJudgeAuth = inputs.contest.judge.kind !== 'local'
    ? normalizeRemoteJudgeAuth(inputs.contest.judge)
    : undefined;
  const runMeta: Record<string, unknown> = {
    schema_version: 1, run_id: runId, created_at: new Date().toISOString(),
    contest_id: inputs.contest.contest_id, data_version: inputs.contest.data_version,
    local_inputs: { contest: inputs.contestPath, agent: inputs.agentPath, pdf: inputs.pdfPath, judge: inputs.judgePath },
    input_sha256: { contest: inputs.contestDigest, pdf: inputs.contest.statement.sha256,
      judge: inputs.contest.judge.kind === 'local' ? inputs.contest.judge.answers.sha256 : undefined },
    contest_title: inputs.contest.title, contest_revision: inputs.contestRevision,
    problems: inputs.contest.problems.map(({ id, max_points }) => ({ id, max_points })),
    ...(effectivePointsKnown !== undefined ? { points_known: effectivePointsKnown } : {}),
    protocol_id: opts.replayModel?.offline ? `${protocolId}-replay-v1` : protocolId, protocol_version: 2,
    protocol_preset: presetName, scoring_mode: scoringMode,
    protocol_sha256: effectiveProtocolDigest, rules: inputs.contest.rules,
    agent_id: inputs.agent.agent_id,
    ...(inputs.agentName ? { agent_name: inputs.agentName } : {}),
    agent_revision: executionRevision(inputs, opts.image, execution),
    agent_digests: { source_sha256: inputs.agentDigest, profile_sha256: inputs.profileDigest, native_sha256: inputs.nativeDigest, effective_sha256: inputs.effectiveDigest },
    harness: vm ? { kind: 'broker-fd', version: vm.harness_version } : inputs.agent.harness, runner_version: '0.2.0', adapter_version: '0.2.0', judge_kind: inputs.contest.judge.kind,
    ...(inputs.contest.judge.kind !== 'local'
      ? {
          judge_selector: {
            kind: inputs.contest.judge.kind,
            ...(normalizedJudgeAuth?.auth ? { auth: normalizedJudgeAuth.auth } : {}),
            ...(normalizedJudgeAuth?.account_id ? { account_id: normalizedJudgeAuth.account_id } : {}),
            ...(normalizedJudgeAuth?.pool ? { pool: normalizedJudgeAuth.pool } : {}),
            ...(normalizedJudgeAuth?.handle ? { handle: normalizedJudgeAuth.handle } : {}),
            ...(inputs.contest.judge.base_url ? { base_url: inputs.contest.judge.base_url } : {}),
          },
        }
      : {}),
    sandbox: { runtime: execution.backend, image: opts.image, resources: sandboxResources },
    model: {
      model: inputs.profile.model, api: inputs.profile.api, base_url: inputs.profile.base_url,
      ...(opts.replayModel?.offline && { replay: true }),
      vendor: inputs.vendor, model_family_id: inputs.profile.model_family_id,
      speed_tier: inputs.speedTier,
      ...(inputs.profile.harness === 'codex'
        ? { reasoning_effort: inputs.profile.reasoning_effort, ...(inputs.profile.service_tier ? { service_tier: inputs.profile.service_tier } : {}) }
        : { temperature: inputs.profile.temperature, max_output_tokens: preset.maxOutputTokens }),
    },
  };
  const runJsonPath = join(directory, 'run.json');
  await writeFile(runJsonPath, credentialJson(runMeta, opts.key, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const log: WriteStream = createWriteStream(join(directory, 'events.jsonl'), { mode: 0o600, flags: 'wx' });
  const logClosed = finished(log);
  // Attach a rejection handler before the first async operation; await below to surface failure.
  void logClosed.catch(() => {});
  await once(log, 'open');
  const writers: { stream: WriteStream; closed: Promise<void>; flush: () => void }[] = [];
  const diagnostic = (name: 'stdout' | 'stderr') => {
    const stream = createWriteStream(join(directory, `agent.${name}.log`), { mode: 0o600, flags: 'wx' });
    const closed = finished(stream);
    void closed.catch(() => {});
    let total = 0;
    let truncated = false;
    const maxBytes = preset.diagnosticMaxBytes;
    const redactor = redactCredentialStream(opts.key, bytes => {
      if (truncated || stream.destroyed || bytes.length === 0) return;
      const budget = maxBytes - total;
      total += bytes.length;
      stream.write(bytes.subarray(0, budget));
      if (bytes.length > budget) {
        truncated = true;
        stream.write(`\n[cr: diagnostics truncated at ${Math.round(maxBytes / (1024 * 1024))} MiB]\n`);
      }
    });
    writers.push({ stream, closed, flush: redactor.end });
    return (chunk: Buffer | string) => redactor.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  };
  let elapsed = () => 0;
  let seq = 0;
  let initializedBroker = false;
  let hostModelTurns = 0;
  const hostResponseDurations = new Map<number, number>();
  const hostTimingDurations = new Map<number, number>();
  const hostTurnTokens = new Map<number, { inp?: number; out?: number }>();
  const hostToolLatenciesMs: number[] = [];
  let hostToolCallCount = 0;
  const recordEventUsage = (turnKey: number, usage: unknown) => {
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Record<string, unknown>;
    const inp = typeof u.input_tokens === 'number' ? u.input_tokens : typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined;
    const out = typeof u.output_tokens === 'number' ? u.output_tokens : typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined;
    const prev = hostTurnTokens.get(turnKey) ?? {};
    let updated = false;
    if (inp !== undefined && Number.isFinite(inp) && inp >= 0) { prev.inp = Math.round(inp); updated = true; }
    if (out !== undefined && Number.isFinite(out) && out >= 0) { prev.out = Math.round(out); updated = true; }
    if (updated) hostTurnTokens.set(turnKey, prev);
  };
  const event: EventSink = entry => {
    if (entry.type === 'broker_session_init') initializedBroker = true;
    if (entry.type === 'model_request') hostModelTurns++;
    if (entry.type === 'model_response') {
      const turnKey = typeof entry.turn === 'number' ? entry.turn : hostModelTurns || hostResponseDurations.size + 1;
      if (typeof entry.duration_ms === 'number' && Number.isFinite(entry.duration_ms) && entry.duration_ms >= 0) {
        hostResponseDurations.set(turnKey, entry.duration_ms);
      }
      if (entry.usage) recordEventUsage(turnKey, entry.usage);
    }
    if (entry.type === 'model_timing' && typeof entry.duration_ms === 'number' && Number.isFinite(entry.duration_ms) && entry.duration_ms >= 0) {
      const turnKey = typeof entry.turn === 'number' ? entry.turn : hostTimingDurations.size + 1;
      hostTimingDurations.set(turnKey, entry.duration_ms);
    }
    if (entry.type === 'model_usage') {
      const turnKey = typeof entry.turn === 'number' ? entry.turn : hostModelTurns || hostTurnTokens.size + 1;
      recordEventUsage(turnKey, entry.usage);
    }
    if (entry.type === 'tool_call') hostToolCallCount++;
    log.write(credentialJson({ schema_version: 1, seq: ++seq, elapsed_ms: elapsed(), ...entry }, opts.key) + '\n');
  };
  const cleanup = new AbortController();
  const deadline = supervisor.deadline;
  const stopped = AbortSignal.any([opts.signal, cleanup.signal, deadline.signal]);
  const stoppedPromise = interrupt(stopped);
  void stoppedPromise.catch(() => {});
  const wait = <T>(p: Promise<T>) => Promise.race([p, stoppedPromise]);
  let stage: string | undefined;
  let sessionResult: SessionArchiveResult = { status: 'not_connected', files: [] };
  const isCodex = !vm && inputs.profile.harness === 'codex';
  let broker: HostBrokerHandle | undefined;
  let backendFailure: string | undefined;
  const markCleanupPending = (allocated?: ExecutionHandle) => {
    try {
      transitionLifecycle('cleanup_pending', allocated);
    } catch {
      event({ type: 'cleanup_lease_write_failed' });
    }
  };
  let handle: ExecutionHandle | undefined;
  let startedExec: StartedExecution | undefined;
  let environmentFingerprint: EnvironmentFingerprintV1 | undefined;
  let prepareAttempted = false;
  let prepareMs: number | null = null;
  let executionStartPerf: number | null = null;
  let executionEndPerf: number | null = null;
  let settleMs: number | null = null;
  let client: Client | undefined;
  let mcp: ReturnType<typeof createMcp> | undefined;
  let contest: ReturnType<typeof createContest> | undefined;
  let contestMatch: ReturnType<typeof match> | undefined;
  let closeChannels: ContestChannelsHandle | undefined;
  let ojLease: OjAccountLease | undefined;
  let ownedJudge: UnifiedProgramJudge | undefined;
  let activeJudge: AnyProgramJudge | undefined;
  let started = false;
  let status: 'completed' | 'void' = 'void';
  let reason = 'runner_error';
  try {
    opts.onStart?.(runId, directory);
    const stdout = diagnostic('stdout');
    const stderr = diagnostic('stderr');
    opts.signal.throwIfAborted();
    stage = await mkdtemp(join(tmpdir(), 'cr-bench-'));
    const pdfPath = join(stage, 'problems.pdf');
    await writeFile(pdfPath, inputs.pdf, { mode: 0o444 });
    opts.signal.throwIfAborted();
    const limits = inputs.contest.rules;
    if (vm || inputs.profile.harness === 'codex') {
      if (!opts.key && !opts.replayModel?.offline && !(vm && opts.brokerInfer)) throw new RunFailure('missing_model_key');
      let judge: AnyProgramJudge | undefined = opts.programJudge;
      if (!judge && inputs.contest.judge.kind !== 'local') {
        const backend = inputs.contest.judge;
        const accounts = opts.ojAccounts ?? new OjAccounts();
        const policy = await resolveOjAccountPolicy(backend, accounts);
        let pool = opts.ojPool;
        if (policy.mode === 'account_pool') {
          pool ??= new OjAccountPool(accounts);
          const lease = await pool.acquire(
            backend.kind,
            { accountIds: policy.matchedAccounts.map(acc => acc.id) },
            opts.signal,
          );
          if (selectMatchingOjAccounts(backend, [lease.account], policy.targetOrigin).length !== 1) {
            lease.release();
            throw new RunFailure('oj_account_drifted');
          }
          ojLease = lease;
          runMeta.oj_account_id = lease.account.id;
          const tmpMeta = `${runJsonPath}.${randomUUID()}.tmp`;
          try {
            await writeFile(tmpMeta, credentialJson(runMeta, opts.key, 2) + '\n', { mode: 0o600, flag: 'wx' });
            await rename(tmpMeta, runJsonPath);
          } catch {
            await rm(tmpMeta, { force: true }).catch(() => {});
          }
        }
        ownedJudge = createProgramJudge({ ...backend, problems: inputs.contest.problems }, {
          accounts,
          pool,
          ...(ojLease ? { account: ojLease.account } : {}),
        });
        judge = ownedJudge;
      }
      activeJudge = judge;
      opts.signal.throwIfAborted();
    }
    if (vm) {
      const infer = opts.brokerInfer ?? createBrokerRelayInfer({
        baseUrl: inputs.profile.base_url, apiKey: opts.key ?? '', model: inputs.profile.model, timeoutMs: preset.requestTimeoutMs,
        api: inputs.profile.api, fetchImpl: opts.replayModel?.fetchImpl,
      });
      transitionLifecycle('preparing');
      const prepared = await executor.prepare({
        run_id: runId, harness: 'broker-fd', harness_version: vm.harness_version,
        image_or_rootfs: opts.image, workspace_exec: vm.workspace_exec, topology: vm.topology, toolchain_version: vm.toolchain_version,
        pdf_path: pdfPath, attachments: inputs.attachments, env: inputs.env, protocol_fingerprint: effectiveProtocolDigest,
        resource_limits: sandboxResources, on_allocated: allocated => transitionLifecycle('preparing', allocated),
      }, opts.signal);
      handle = prepared.handle;
      prepareAttempted = true;
      environmentFingerprint = prepared.fingerprint;
      prepareMs = prepared.prepare_ms;
      const diag = createWriteStream(join(directory, 'guest.diag.jsonl'), { mode: 0o600, flags: 'wx' });
      const closed = finished(diag);
      void closed.catch(() => {});
      writers.push({ stream: diag, closed, flush() {} });
      await once(diag, 'open');
      const bindBroker = (stream: import('node:stream').Duplex) => {
        transitionLifecycle('running', prepared.handle);
        executionStartPerf = supervisor.now();
        const bound = attachHostBroker(stream, {
          inputs, runId, sessionId: prepared.handle.session_domain_id, infer, event, programJudge: activeJudge,
          key: opts.key, signal: opts.signal, deadlineSignal: deadline.signal, now: supervisor.now,
          onDiagLine: line => { if (!diag.destroyed) diag.write(line + '\n'); },
        });
        broker = bound;
        contestMatch = bound.match;
        elapsed = bound.match.elapsed;
        started = true;
        supervisor.startBudget(limits.time_limit_ms, elapsed);
        event({ type: 'run_started', started_at: new Date().toISOString() });
      };
      startedExec = await executor.start(handle, {
        deadline_ms: limits.time_limit_ms, on_stdout: stdout, on_stderr: stderr, bind_broker: bindBroker,
      }, opts.signal);
      const bound = broker as HostBrokerHandle | undefined;
      if (!bound) throw new RunFailure('sandbox_start_failed');
      const outcome = await Promise.race([
        bound.terminal,
        startedExec.exited.then(code => code === 0
          ? { status: 'completed' as const, reason: 'agent_ended' }
          : { status: 'void' as const, reason: 'sandbox_exited' }),
      ]);
      executionEndPerf = supervisor.now();
      bound.stopInference();
      bound.match.close();
      transitionLifecycle('settling', handle);
      reason = outcome.reason;
      if (reason === 'finish' || reason === 'turn_limit') {
        await waitForGraceExit(startedExec.exited, opts.signal);
      }
      const stopDeadline = AbortSignal.timeout(2_500);
      await Promise.race([
        Promise.all([supervisor.cancel(handle, reason), startedExec.exited]),
        interrupt(stopDeadline),
      ]);
      await bound.drainReadable();
      if (bound.hasProtocolError()) throw new RunFailure('sandbox_protocol_error');
      if (opts.signal.aborted) throw new RunFailure('interrupted');
      if (!initializedBroker && outcome.status === 'completed' && reason !== 'time_limit') {
        throw new RunFailure('sandbox_protocol_error');
      }
      status = outcome.status;
    } else if (inputs.profile.harness === 'codex') {
      if (!opts.key && !opts.replayModel?.offline) throw new RunFailure('missing_model_key');
      const judge = activeJudge;
      const input = join(stage, 'input');
      await mkdir(input, { mode: 0o755 });
      await writeFile(join(input, 'problems.pdf'), inputs.pdf, { mode: 0o444 });
      const pages = join(input, 'pages');
      await mkdir(pages, { mode: 0o755 });
      // renderPdf() strictly remains host-side preprocessing outside ExecutorV1.
      await renderPdf(runId, opts.image, pdfPath, pages, opts.signal, { maxPages: preset.pdfMaxPages, maxBytes: preset.pdfMaxBytes });
      const attachments = join(input, 'attachments');
      await mkdir(attachments, { mode: 0o755 });
      for (const file of inputs.attachments) await writeFile(join(attachments, file.name), file.bytes, { mode: 0o444 });
      await codexConfig(input, inputs.profile, inputs.native);
      const channels = join(stage, 'channels');
      // Create the session lazily at t=0, after the sandbox is started.
      let live: ReturnType<typeof match> | undefined;
      let endRun!: (reason: string) => void;
      const terminal = new Promise<string>(resolve => { endRun = resolve; });
      const session = () => live ??= (contestMatch = match(inputs, event, judge, supervisor.now, undefined, {
        onFault: () => endRun('judge_error'),
      }));
      closeChannels = await serveContestChannels({
        dir: channels, profile: inputs.profile, native: inputs.native, key: opts.key ?? '', signal: stopped,
        fetchImpl: opts.replayModel?.fetchImpl,
        maxTurns: preset.maxTurns, requestTimeoutMs: preset.requestTimeoutMs, maxRequestBytes: preset.maxRequestBytes,
        sessionArchive: {
          dir: join(directory, 'session'),
          maxBytes: SESSION_ARCHIVE_MAX_BYTES,
          onResult: res => { sessionResult = res; },
        },
        contest: { submit: args => session().submit(args), status: id => session().status(id), close: () => session().close() },
        event, finish: () => {
          endRun('finish');
        }, fault: endRun,
      });
      transitionLifecycle('preparing');
      prepareAttempted = true;
      const prepared = await executor.prepare({
        run_id: runId,
        harness: 'codex',
        harness_version: inputs.agent.harness.version,
        image_or_rootfs: opts.image,
        pdf_path: pdfPath,
        protocol_fingerprint: effectiveProtocolDigest,
        resource_limits: preset.sandbox,
        codex: { input_dir: input, channels_dir: channels, env: inputs.env },
      }, opts.signal);
      handle = prepared.handle;
      environmentFingerprint = prepared.fingerprint;
      prepareMs = prepared.prepare_ms;
      runMeta.environment_fingerprint = prepared.fingerprint;
      startedExec = await executor.start(handle, {
        deadline_ms: limits.time_limit_ms,
        on_stdout: stdout,
        on_stderr: stderr,
      }, opts.signal);
      executionStartPerf = supervisor.now();
      transitionLifecycle('running', handle);
      elapsed = session().elapsed;
      started = true;
      supervisor.startBudget(limits.time_limit_ms, elapsed);
      event({ type: 'run_started', started_at: new Date().toISOString() });
      const form = judge ? `Submit programming solutions with problem_id, language (one of ${Object.keys(inputs.contest.judge.kind !== 'local' ? inputs.contest.judge.languages : {}).join(', ')}), and source.` :
        'Submit final answers with problem_id and answer.';
      const task = `You are competing in a timed contest. The attached images are all pages of the complete problem PDF, in order. The original is /inputs/problems.pdf. Optional contest materials are read-only in /inputs/attachments. Use the contest MCP tools: submit, status, finish. ${form} Only submissions are scored. No external resources. Work independently; call finish when done.`;
      startedExec.input?.end(task);
      const end = await wait(Promise.race([terminal, startedExec.exited.then(code => code === 0 ? 'agent_ended' : 'sandbox_exited')]));
      executionEndPerf = supervisor.now();
      // Immediately lock out further submissions and model inference before waiting for session flush.
      contestMatch?.close();
      closeChannels.stopInference();
      transitionLifecycle('settling', handle);
      reason = end;
      status = ['finish', 'agent_ended', 'turn_limit'].includes(end) ? 'completed' : 'void';
      if (end === 'finish' || end === 'turn_limit') {
        await waitForGraceExit(startedExec.exited, opts.signal, 1_500);
      }
    } else {
    if (!opts.infer) throw new RunFailure('missing_model_adapter');
    if (inputs.contest.judge.kind !== 'local' || inputs.attachments.length) throw new RunFailure('unsupported_contest');
    transitionLifecycle('preparing');
    prepareAttempted = true;
    const prepared = await executor.prepare({
      run_id: runId,
      harness: 'builtin-responses',
      harness_version: inputs.agent.harness.version,
      image_or_rootfs: opts.image,
      pdf_path: pdfPath,
      protocol_fingerprint: effectiveProtocolDigest,
      resource_limits: resources,
    }, opts.signal);
    handle = prepared.handle;
    environmentFingerprint = prepared.fingerprint;
    prepareMs = prepared.prepare_ms;
    runMeta.environment_fingerprint = prepared.fingerprint;
    startedExec = await executor.start(handle, {
      deadline_ms: limits.time_limit_ms,
      on_stderr: stderr,
    }, opts.signal);
    if (!startedExec.frames || !startedExec.input) throw new RunFailure('sandbox_start_failed');
    const workerReady = await Promise.race([wait(startedExec.frames.next()), interrupt(AbortSignal.timeout(20_000))]);
    if (workerReady.done || !ready.safeParse(workerReady.value).success) throw new RunFailure('sandbox_start_failed');
    contest = createContest(inputs.judge, event, { timeLimitMs: limits.time_limit_ms, maxSubmissions: limits.max_submissions }, supervisor.now);
    elapsed = contest.elapsed;
    executionStartPerf = supervisor.now();
    transitionLifecycle('running', handle);
    started = true;
    supervisor.startBudget(limits.time_limit_ms, elapsed);
    event({ type: 'run_started', started_at: new Date().toISOString() });
    mcp = createMcp(contest);
    const [local, remote] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'cr-builtin-responses', version: '0.1.0' });
    await mcp.connect(remote);
    await client.connect(local);

    const history: ResponseInput = [{ role: 'user', content: [
      { type: 'input_file', filename: 'problems.pdf', file_data: `data:application/pdf;base64,${inputs.pdf.toString('base64')}` },
      { type: 'input_text', text: 'This is the complete contest paper. Begin the contest.' },
    ] }];
    reason = 'turn_limit';
    for (let turn = 1; turn <= preset.maxTurns; turn++) {
      const frame = await wait(startedExec.frames.next());
      if (frame.done || !next.safeParse(frame.value).success) throw new RunFailure('sandbox_protocol_error');
      if (elapsed() >= limits.time_limit_ms) { deadline.abort(); stopped.throwIfAborted(); }
      // The built-in adapter's Docker stdout is IPC. Expose its visible model
      // messages and turn activity as operator logs instead of leaking IPC frames.
      stdout(`[cr] model turn ${turn}\n`);
      event({ type: 'model_request', turn });
      const apiTimeout = AbortSignal.timeout(preset.requestTimeoutMs);
      const requestSignal = AbortSignal.any([stopped, apiTimeout]);
      const requestEnd = interrupt(requestSignal);
      const turnStart = supervisor.now();
      let result: Awaited<ReturnType<Infer>>;
      try {
        result = await Promise.race([opts.infer(history, requestSignal), requestEnd]);
        stopped.throwIfAborted();
      } catch {
        if (stopped.aborted) stopped.throwIfAborted();
        throw new RunFailure(apiTimeout.aborted ? 'model_timeout' : 'model_request_failed');
      }
      const durationMs = Math.max(0, Math.round(supervisor.now() - turnStart));
      event({ type: 'model_response', turn, model: result.model || null, request_id: result.requestId ?? null,
        response_id: result.responseId ?? null, usage: result.usage ?? null, status: result.status ?? null,
        incomplete_reason: result.incompleteReason ?? null, duration_ms: durationMs, output: result.output });
      if (result.model && result.model !== inputs.profile.model) throw new RunFailure('unexpected_model');
      if (result.status === 'incomplete' && result.incompleteReason === 'max_output_tokens') {
        reason = 'output_limit';
        await wait(send(startedExec.input, { done: true }));
        break;
      }
      if (result.status && result.status !== 'completed') throw new RunFailure('model_response_failed');
      for (const item of result.output) {
        if (item.type === 'message') for (const content of item.content) {
          if (content.type === 'output_text') stdout(content.text + '\n');
        }
      }
      const calls = result.output.filter(item => item.type === 'function_call');
      if (!calls.length) {
        reason = 'agent_ended';
        await wait(send(startedExec.input, { done: true }));
        break;
      }
      if (calls.length > 128) throw new RunFailure('model_tool_limit');
      for (const item of result.output) {
        if (item.type !== 'message' && item.type !== 'function_call') throw new RunFailure('unexpected_model_output');
        history.push(item);
      }
      await wait(send(startedExec.input, { calls: calls.length }));
      for (const [index, call] of calls.entries()) {
        const request = await wait(startedExec.frames.next());
        const parsed = tool.safeParse(request.value);
        if (request.done || !parsed.success || parsed.data.index !== index) throw new RunFailure('sandbox_protocol_error');
        if (elapsed() >= limits.time_limit_ms) { deadline.abort(); stopped.throwIfAborted(); }
        event({ type: 'tool_call', turn, call_id: call.call_id, tool: call.name });
        let args: unknown;
        try { args = JSON.parse(call.arguments); } catch { /* invalid arguments */ }
        const checked = call.name === 'submit' ? submitArgs.safeParse(args) : call.name === 'finish' ? finishArgs.safeParse(args) :
          call.name === 'status' ? statusArgs.safeParse(args && typeof args === 'object' && 'submission_id' in args && args.submission_id === null ? {} : args) : undefined;
        let output: unknown = { verdict: 'invalid_submission' };
        if (checked?.success) {
          const toolStart = supervisor.now();
          const reply = await wait(client.callTool({ name: call.name, arguments: checked.data }));
          hostToolLatenciesMs.push(Math.max(0, Math.round(supervisor.now() - toolStart)));
          if (reply.isError || !reply.structuredContent) throw new RunFailure('mcp_tool_failed');
          output = reply.structuredContent;
        } else {
          event({ type: 'tool_rejected', turn, call_id: call.call_id, reason: 'invalid_arguments_or_tool' });
        }
        history.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
        const done = contest.finished() || (turn === preset.maxTurns && index === calls.length - 1);
        await wait(send(startedExec.input, { done }));
        if (done) break;
      }
      if (contest.finished()) { reason = 'finish'; break; }
    }
    const exitCode = await Promise.race([wait(startedExec.exited), interrupt(AbortSignal.timeout(5_000))]);
    executionEndPerf = supervisor.now();
    if (exitCode !== 0) throw new RunFailure('sandbox_exited');
    transitionLifecycle('settling', handle);
    status = 'completed';
    }
  } catch (error) {
    if (error instanceof SandboxCleanupError) {
      reason = 'sandbox_cleanup_failed';
      if (vm) backendFailure = vexelFailureReason(error.cause);
      markCleanupPending(handle);
    }
    else if (opts.signal.aborted) {
      reason = 'interrupted';
      if (handle && !vm) await supervisor.cancel(handle, 'user_cancel').catch(() => {});
    }
    else if (vm) {
      reason = error instanceof RunFailure ? error.message : vexelFailureReason(error);
      if (reason.startsWith('sandbox_')) backendFailure = reason;
    }
    else if (deadline.signal.aborted && started) {
      status = 'completed';
      reason = 'time_limit';
      contestMatch?.close();
      closeChannels?.stopInference();
      if (handle) transitionLifecycle('settling', handle);
      if (inputs.profile.harness === 'codex' && handle && startedExec) {
        // Gently signal bridge.js (SIGTERM) and wait up to 1.5s for session flush before force removal.
        void supervisor.cancel(handle, 'time_limit').catch(() => {});
        await waitForGraceExit(startedExec.exited, opts.signal, 1_500);
      }
    }
    else reason = error instanceof RunFailure ? error.message : !started ? 'sandbox_start_failed' : 'runner_error';
  } finally {
    const hostBroker = broker as HostBrokerHandle | undefined;
    hostBroker?.stopInference();
    contestMatch?.close();
    closeChannels?.stopInference();
    cleanup.abort();
    supervisor.stopBudget();
    if (executionEndPerf === null && executionStartPerf !== null) {
      executionEndPerf = supervisor.now();
    }
    let collected: ExecutorCollectResult | undefined;
    let collectThrew = false;
    if (handle) {
      try {
        collected = await executor.collect(handle, AbortSignal.timeout(5_000));
      } catch {
        // Best-effort telemetry collection must never block cleanup.
        collectThrew = true;
      }
    }
    if (vm && handle && !collected?.telemetry.receipt.present) {
      status = 'void';
      if (reason !== 'interrupted') reason = collected?.fault_reason ?? backendFailure ?? 'sandbox_exited';
      backendFailure = collected?.fault_reason ?? backendFailure;
    } else if (vm && status === 'completed' && (collected?.guest_aborted || (!collected?.cancelled && collected?.exit_code !== 0))) {
      status = 'void';
      reason = 'sandbox_exited';
    }
    let sandboxCleanupFailed = reason === 'sandbox_cleanup_failed';
    if (prepareAttempted && !sandboxCleanupFailed) {
      const destroyHandle: ExecutionHandle = handle ?? {
        backend: (await executor.describe().catch(() => undefined))?.backend ?? 'docker',
        run_id: runId,
        sandbox_instance_id: runId,
        session_domain_id: runId,
        topology: 'container_1to1',
        prepared_at: new Date().toISOString(),
      };
      try {
        const destroyed = await executor.destroy(destroyHandle, { force: true });
        if (!destroyed?.confirmed) {
          throw new SandboxCleanupError(new Error('Executor did not confirm sandbox destruction'));
        }
      } catch (error) {
        if (vm) backendFailure ??= vexelFailureReason(error instanceof SandboxCleanupError ? error.cause : error);
        status = 'void';
        reason = 'sandbox_cleanup_failed';
        sandboxCleanupFailed = true;
        markCleanupPending(destroyHandle);
      }
    }
    try { await closeChannels?.(); }
    catch { status = 'void'; if (!sandboxCleanupFailed) reason = 'relay_cleanup_failed'; }
    await hostBroker?.drainRequests();
    if (status === 'completed' && opts.replayModel?.offline) {
      try { opts.replayModel.assertComplete(); }
      catch { status = 'void'; reason = 'model_request_failed'; }
    }
    if (opts.replayModel?.firstMismatch) {
      event({ type: 'model_replay_mismatch', ...opts.replayModel.firstMismatch });
    }
    try { await client?.close(); await mcp?.close(); }
    catch { status = 'void'; if (!sandboxCleanupFailed) reason = 'mcp_cleanup_failed'; }
    if (isCodex && sandboxCleanupFailed) {
      sessionResult = { status: 'failed', files: [] };
      await rm(join(directory, 'session'), { recursive: true, force: true }).catch(() => {});
    }
    try { if (stage) await rm(stage, { recursive: true, force: true }); }
    catch { status = 'void'; if (reason !== 'sandbox_cleanup_failed') reason = 'staging_cleanup_failed'; }
    if (contestMatch) {
      if (status === 'completed') {
        const settleStartPerf = supervisor.now();
        if (!contestMatch.failed() && contestMatch.hasPending()) event({ type: 'settling' });
        const explicitSettlementMs =
          inputs.contest.judge.kind !== 'local' ? inputs.contest.judge.settlement_ms : undefined;
        const judgeSettlementMs =
          activeJudge && 'settlementMs' in activeJudge && typeof activeJudge.settlementMs === 'number'
            ? activeJudge.settlementMs
            : 0;
        const settlementMs = explicitSettlementMs ?? Math.max(preset.settlementMs, judgeSettlementMs);
        try { await contestMatch.settle(AbortSignal.any([opts.signal, AbortSignal.timeout(settlementMs)])); }
        catch { status = 'void'; reason = opts.signal.aborted ? 'interrupted' : contestMatch.failed() ? 'judge_error' : 'judge_unsettled'; }
        settleMs = Math.max(0, Math.round(supervisor.now() - settleStartPerf));
      }
      if (!broker) await contestMatch.dispose();
    }
    await hostBroker?.close();
    try { await ownedJudge?.dispose?.(); } catch { /* ignore dispose errors */ }
    ojLease?.release();
    for (const writer of writers) { writer.flush(); writer.stream.end(); }
    await Promise.allSettled(writers.map(writer => writer.closed));

    let hostModelWaitMs = 0;
    const seenTimingTurns = new Set<number>();
    for (const [turnKey, ms] of hostTimingDurations) { hostModelWaitMs += ms; seenTimingTurns.add(turnKey); }
    for (const [turnKey, ms] of hostResponseDurations) { if (!seenTimingTurns.has(turnKey)) hostModelWaitMs += ms; }
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let hasInputTokens = false;
    let hasOutputTokens = false;
    for (const t of hostTurnTokens.values()) {
      if (t.inp !== undefined) { totalInputTokens += t.inp; hasInputTokens = true; }
      if (t.out !== undefined) { totalOutputTokens += t.out; hasOutputTokens = true; }
    }
    const hostMeasurements: HostTelemetryMeasurements = {
      wall_ms: Math.max(0, Math.round(supervisor.now() - runWallStartPerf)),
      prepare_ms: prepareMs,
      execution_ms: executionStartPerf !== null && executionEndPerf !== null
        ? Math.max(0, Math.round(executionEndPerf - executionStartPerf))
        : null,
      settle_ms: settleMs,
      settle_absent: settleMs === null,
      model_turns: hostModelTurns,
      model_wait_ms: Math.round(hostModelWaitMs),
      total_input_tokens: hasInputTokens ? totalInputTokens : null,
      total_output_tokens: hasOutputTokens ? totalOutputTokens : null,
      tool_call_count: hostToolCallCount,
      tool_latencies_ms: hostToolLatenciesMs,
      ...hostBroker?.stats(),
    };
    let executionTelemetry: TelemetryProjectionV1 | undefined;
    if (collected?.telemetry) {
      executionTelemetry = mergeHostMeasurementsIntoTelemetry(collected.telemetry, hostMeasurements);
    } else if (handle) {
      executionTelemetry = collectThrew && handle.backend !== 'docker'
        ? buildCrashTelemetryProjection({
            run_id: handle.run_id,
            backend: handle.backend,
            sandbox_instance_id: handle.sandbox_instance_id,
            session_id: handle.session_domain_id,
            domain_id: handle.session_domain_id,
            host: hostMeasurements,
          })
        : buildDockerTelemetryProjection({
            run_id: handle.run_id,
            sandbox_instance_id: handle.sandbox_instance_id,
            session_id: handle.session_domain_id,
            domain_id: handle.session_domain_id,
            backend: handle.backend,
            host: hostMeasurements,
          });
    }

    const finishedAt = new Date().toISOString();
    const tmpRunJson = `${runJsonPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpRunJson, credentialJson({
        ...runMeta,
        ...(environmentFingerprint ? { environment_fingerprint: environmentFingerprint } : {}),
        ...(executionTelemetry ? { execution_telemetry: executionTelemetry } : {}),
        finished_at: finishedAt,
        ...(isCodex ? {
          session_archive_status: sessionResult.status,
          ...(sessionResult.files.length > 0 ? { session_files: sessionResult.files } : {}),
        } : {}),
      }, opts.key, 2) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(tmpRunJson, runJsonPath);
    } catch {
      await rm(tmpRunJson, { force: true }).catch(() => {});
      if (vm && status === 'completed') { status = 'void'; reason = 'runner_error'; }
    }
    if (!sandboxCleanupFailed) {
      transitionLifecycle('terminal', handle);
    }
    event({
      type: 'run_ended', status, reason,
      ...(backendFailure ? { backend_fault_reason: backendFailure } : {}),
      score: status === 'completed' ? contestMatch?.score() ?? contest?.score() ?? 0 : null,
      max_score: inputs.contest.problems.reduce((sum, p) => sum + p.max_points, 0),
      ...(isCodex ? { session_archive_status: sessionResult.status } : {}),
      ...(sessionResult.files.length > 0 ? { session_files: sessionResult.files } : {}),
    });
    log.end();
    await logClosed;
  }
  return { runId, directory, status, reason };
}
