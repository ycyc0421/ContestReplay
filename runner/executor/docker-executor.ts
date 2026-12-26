import { performance } from 'node:perf_hooks';
import {
  attachContainer,
  createContainer,
  dockerServerVersion,
  inspectContainerState,
  removeContainer,
  SandboxCleanupError,
  stopContainer,
  type DockerContainerState,
} from '../docker.js';
import {
  computeEnvironmentFingerprint,
  type ExecutionHandle,
  type ExecutorCancelReason,
  type ExecutorCollectResult,
  type ExecutorDescription,
  type ExecutorDestroyOptions,
  type ExecutorDestroyResult,
  type ExecutorEvent,
  type ExecutorEventsOptions,
  type ExecutorPrepareSpec,
  type ExecutorStartSpec,
  type ExecutorV1,
  type LifecycleState,
  type PreparedExecution,
  type ReconcileHandleResult,
  type ReconcileResult,
  type ReconcileSpec,
  type StartedExecution,
} from './types.js';
import { buildDockerTelemetryProjection } from './telemetry.js';

export const DOCKER_ABI_PROFILE_V1 = 'linux-x86_64-oci-v1';
export const DOCKER_EXECUTOR_MAX_OUTPUT_BUFFER_BYTES = 1024 * 1024; // 1 MiB
export const DOCKER_EXECUTOR_MAX_OUTPUT_BUFFER_EVENTS = 256;

export interface DockerExecutorDeps {
  createContainer?: typeof createContainer;
  attachContainer?: typeof attachContainer;
  stopContainer?: typeof stopContainer;
  removeContainer?: typeof removeContainer;
  inspectContainerState?: typeof inspectContainerState;
  dockerServerVersion?: typeof dockerServerVersion;
  maxOutputBufferBytes?: number;
  maxOutputBufferEvents?: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ExecutorEventPayload = DistributiveOmit<ExecutorEvent, 'seq' | 'timestamp'>;

interface DockerSessionState {
  handle: ExecutionHandle;
  spec: ExecutorPrepareSpec;
  state: LifecycleState;
  prepareMs: number;
  startPerfMs?: number;
  exitPerfMs?: number;
  exitCode: number | null;
  oomKilled: boolean | null;
  attached?: ReturnType<typeof attachContainer>;
  events: ExecutorEvent[];
  outputEventCount: number;
  outputBufferedBytes: number;
  seq: number;
  closed: boolean;
  waiters: Set<() => void>;
}

/**
 * Docker compatibility adapter implementing ExecutorV1 while preserving 100% of
 * existing `codex` (/channels UDS) and `builtin-responses` (stdio NDJSON) behavior.
 * Note: `renderPdf()` remains strictly host-side preprocessing outside ExecutorV1.
 */
export class DockerExecutor implements ExecutorV1 {
  private readonly deps: Required<Omit<DockerExecutorDeps, 'maxOutputBufferBytes' | 'maxOutputBufferEvents'>>;
  private readonly maxOutputBufferBytes: number;
  private readonly maxOutputBufferEvents: number;
  private readonly sessions = new Map<string, DockerSessionState>();
  private cachedVersion: string | undefined;

  constructor(deps: DockerExecutorDeps = {}) {
    this.deps = {
      createContainer: deps.createContainer ?? createContainer,
      attachContainer: deps.attachContainer ?? attachContainer,
      stopContainer: deps.stopContainer ?? stopContainer,
      removeContainer: deps.removeContainer ?? removeContainer,
      inspectContainerState: deps.inspectContainerState ?? inspectContainerState,
      dockerServerVersion: deps.dockerServerVersion ?? dockerServerVersion,
    };
    this.maxOutputBufferBytes = Math.max(0, Math.floor(deps.maxOutputBufferBytes ?? DOCKER_EXECUTOR_MAX_OUTPUT_BUFFER_BYTES));
    this.maxOutputBufferEvents = Math.max(0, Math.floor(deps.maxOutputBufferEvents ?? DOCKER_EXECUTOR_MAX_OUTPUT_BUFFER_EVENTS));
  }

  private emit(session: DockerSessionState, event: ExecutorEventPayload): void {
    const isOutputChunk = event.type === 'stdout' || event.type === 'stderr';
    let payload: ExecutorEventPayload = event;

    if (isOutputChunk) {
      if (this.maxOutputBufferBytes === 0 || this.maxOutputBufferEvents === 0) {
        return;
      }
      let chunk = event.chunk;
      if (chunk.byteLength > this.maxOutputBufferBytes) {
        chunk = Buffer.from(chunk.subarray(chunk.byteLength - this.maxOutputBufferBytes));
        payload = { type: event.type, chunk };
      }
      // Evict oldest stdout/stderr chunks to stay strictly bounded in memory while
      // ALWAYS retaining lifecycle and control events (state_changed, exited, backend_fault, etc.).
      while (
        session.outputEventCount >= this.maxOutputBufferEvents ||
        session.outputBufferedBytes + chunk.byteLength > this.maxOutputBufferBytes
      ) {
        const oldestIdx = session.events.findIndex(ev => ev.type === 'stdout' || ev.type === 'stderr');
        if (oldestIdx === -1) break;
        const evicted = session.events[oldestIdx]!;
        if (evicted.type === 'stdout' || evicted.type === 'stderr') {
          session.outputEventCount = Math.max(0, session.outputEventCount - 1);
          session.outputBufferedBytes = Math.max(0, session.outputBufferedBytes - evicted.chunk.byteLength);
        }
        session.events.splice(oldestIdx, 1);
      }
      session.outputEventCount++;
      session.outputBufferedBytes += chunk.byteLength;
    }

    const entry = {
      ...payload,
      seq: ++session.seq,
      timestamp: new Date().toISOString(),
    } as ExecutorEvent;
    session.events.push(entry);
    for (const wake of session.waiters) wake();
    session.waiters.clear();
  }

  private closeEvents(session: DockerSessionState): void {
    session.closed = true;
    for (const wake of session.waiters) wake();
    session.waiters.clear();
  }

  private async resolveVersion(signal?: AbortSignal): Promise<string> {
    if (this.cachedVersion) return this.cachedVersion;
    const version = await this.deps.dockerServerVersion(signal);
    if (version !== 'unknown') this.cachedVersion = version;
    return version;
  }

  async describe(signal?: AbortSignal): Promise<ExecutorDescription> {
    const version = await this.resolveVersion(signal);
    return {
      backend: 'docker',
      backend_version: version,
      abi_profile: DOCKER_ABI_PROFILE_V1,
      platform: `${process.platform}/${process.arch}`,
      capabilities: {
        multi_session_shared_host: false,
        execution_receipt_v1: false,
        domain_cpu_stats_v1: false,
        host_cpu_steal: false,
        reconcile_after_restart: true,
        broker_fd_v1: false,
        uds_channels: true,
        graceful_stop_signal: true,
        session_archive_stream: true,
        max_concurrent_sessions: 1,
      },
    };
  }

  async prepare(spec: ExecutorPrepareSpec, signal: AbortSignal): Promise<PreparedExecution> {
    const t0 = performance.now();
    const backendVersion = await this.resolveVersion(signal);
    signal.throwIfAborted();

    const containerId = await this.deps.createContainer(
      spec.run_id,
      spec.image_or_rootfs,
      spec.pdf_path,
      signal,
      spec.harness === 'codex' && spec.codex
        ? {
            input: spec.codex.input_dir,
            channels: spec.codex.channels_dir,
            env: spec.codex.env,
            resources: {
              memory: spec.resource_limits.memory,
              cpus: spec.resource_limits.cpus,
              pids: spec.resource_limits.pids,
              workspace: spec.resource_limits.workspace,
            },
          }
        : undefined,
    );

    const prepareMs = Math.max(0, Math.round(performance.now() - t0));
    const preparedAt = new Date().toISOString();

    // Locked v1 rule for Docker 1:1: session_domain_id === sandbox_instance_id
    const handle: ExecutionHandle = {
      backend: 'docker',
      run_id: spec.run_id,
      sandbox_instance_id: containerId,
      session_domain_id: containerId,
      topology: spec.topology ?? 'container_1to1',
      prepared_at: preparedAt,
    };

    const fingerprint = computeEnvironmentFingerprint({
      backend: 'docker',
      backend_version: backendVersion,
      kernel_sha: null,
      image_or_rootfs_sha: spec.image_or_rootfs,
      abi_profile: DOCKER_ABI_PROFILE_V1,
      topology: handle.topology,
      harness_version: spec.harness_version,
      toolchain_version: spec.toolchain_version ?? null,
      resource_limits: spec.resource_limits,
      protocol_fingerprint: spec.protocol_fingerprint,
    });

    const session: DockerSessionState = {
      handle,
      spec,
      state: 'preparing',
      prepareMs,
      exitCode: null,
      oomKilled: null,
      events: [],
      outputEventCount: 0,
      outputBufferedBytes: 0,
      seq: 0,
      closed: false,
      waiters: new Set(),
    };
    this.sessions.set(handle.run_id, session);
    this.emit(session, { type: 'state_changed', state: 'preparing' });

    return { handle, fingerprint, prepare_ms: prepareMs };
  }

  async start(handle: ExecutionHandle, spec: ExecutorStartSpec, signal: AbortSignal): Promise<StartedExecution> {
    signal.throwIfAborted();
    const session = this.sessions.get(handle.run_id);
    if (!session || session.handle.sandbox_instance_id !== handle.sandbox_instance_id) {
      throw new Error(`Unknown prepared Docker handle for run ${handle.run_id}`);
    }

    const isCodex = session.spec.harness === 'codex';
    const attached = this.deps.attachContainer(handle.run_id, handle.sandbox_instance_id, {
      isCodex,
      onStderr: chunk => {
        spec.on_stderr?.(chunk);
        this.emit(session, { type: 'stderr', chunk });
      },
      onStdout: chunk => {
        spec.on_stdout?.(chunk);
        this.emit(session, { type: 'stdout', chunk });
      },
    });
    session.attached = attached;
    session.startPerfMs = performance.now();
    session.state = 'running';
    const startedAt = new Date().toISOString();
    this.emit(session, { type: 'state_changed', state: 'running' });

    const exited = attached.exited.then(code => {
      session.exitCode = code;
      session.exitPerfMs = performance.now();
      this.emit(session, { type: 'exited', exit_code: code, oom_killed: session.oomKilled });
      return code;
    });

    if (spec.initial_input !== undefined) {
      attached.input.end(spec.initial_input);
    }

    return {
      handle,
      started_at: startedAt,
      input: attached.input,
      frames: isCodex ? undefined : attached.frames,
      exited,
    };
  }

  async *events(handle: ExecutionHandle, opts?: ExecutorEventsOptions): AsyncIterable<ExecutorEvent> {
    const session = this.sessions.get(handle.run_id);
    if (!session) return;
    let lastDeliveredSeq = opts?.afterSeq ?? 0;
    while (true) {
      // Snapshot pending events strictly above lastDeliveredSeq so ring-buffer eviction
      // of old stdout/stderr chunks never drifts cursor indices or skips lifecycle events.
      const batch = session.events.filter(ev => ev.seq > lastDeliveredSeq);
      if (batch.length > 0) {
        for (const ev of batch) {
          lastDeliveredSeq = ev.seq;
          yield ev;
        }
        continue;
      }
      if (session.closed || opts?.signal?.aborted) break;
      await new Promise<void>(resolve => {
        const wake = () => {
          session.waiters.delete(wake);
          opts?.signal?.removeEventListener('abort', wake);
          resolve();
        };
        session.waiters.add(wake);
        opts?.signal?.addEventListener('abort', wake, { once: true });
      });
    }
  }

  async cancel(handle: ExecutionHandle, reason: ExecutorCancelReason, graceMs = 2_000): Promise<void> {
    const session = this.sessions.get(handle.run_id);
    if (session && session.state === 'running') {
      session.state = 'settling';
      this.emit(session, { type: 'state_changed', state: 'settling', detail: reason });
    }
    const timeoutSec = Math.max(1, Math.ceil(graceMs / 1_000));
    await this.deps.stopContainer(handle.run_id, timeoutSec);
  }

  async collect(handle: ExecutionHandle, signal: AbortSignal): Promise<ExecutorCollectResult> {
    const session = this.sessions.get(handle.run_id);
    let exitCode = session?.exitCode ?? null;
    let oomKilled = session?.oomKilled ?? null;

    if (!signal.aborted && oomKilled === null) {
      const inspected: DockerContainerState = await this.deps
        .inspectContainerState(handle.sandbox_instance_id, signal)
        .catch(() => ({ kind: 'error' as const, error: null }));
      if (inspected.kind === 'found') {
        if (exitCode === null && !inspected.running && inspected.exitCode !== null) {
          exitCode = inspected.exitCode;
        }
        if (inspected.oomKilled !== null) {
          oomKilled = inspected.oomKilled;
        }
      }
    }

    if (session) {
      session.exitCode = exitCode;
      session.oomKilled = oomKilled;
    }

    const executionMs =
      session?.startPerfMs !== undefined
        ? Math.max(0, Math.round((session.exitPerfMs ?? performance.now()) - session.startPerfMs))
        : null;

    const telemetry = buildDockerTelemetryProjection({
      run_id: handle.run_id,
      sandbox_instance_id: handle.sandbox_instance_id,
      session_id: handle.session_domain_id,
      domain_id: handle.session_domain_id,
      backend: 'docker',
      exit_code: exitCode,
      oom_killed: oomKilled,
      peak_memory_bytes: null,
      host_user_ms: null,
      host_system_ms: null,
      host: {
        prepare_ms: session?.prepareMs ?? null,
        execution_ms: executionMs,
      },
    });

    return {
      handle,
      exit_code: exitCode,
      oom_killed: oomKilled,
      telemetry,
    };
  }

  async destroy(handle: ExecutionHandle, _opts?: ExecutorDestroyOptions): Promise<ExecutorDestroyResult> {
    const session = this.sessions.get(handle.run_id);
    try {
      await this.deps.removeContainer(handle.run_id);
    } catch (cause) {
      if (session) {
        session.state = 'cleanup_pending';
        this.emit(session, { type: 'state_changed', state: 'cleanup_pending', detail: 'sandbox_cleanup_failed' });
      }
      throw new SandboxCleanupError(cause);
    } finally {
      if (session?.attached) {
        if (typeof session.attached.cleanupStreams === 'function') {
          session.attached.cleanupStreams();
        } else {
          session.attached.input.destroy();
        }
      }
    }

    if (session) {
      session.state = 'terminal';
      this.emit(session, { type: 'state_changed', state: 'terminal' });
      this.closeEvents(session);
      this.sessions.delete(handle.run_id);
    }

    return {
      confirmed: true,
      handle,
      destroyed_at: new Date().toISOString(),
    };
  }

  async reconcile(spec: ReconcileSpec, signal: AbortSignal): Promise<ReconcileResult> {
    if (spec.mode === 'handle') {
      const inspected = await this.deps.inspectContainerState(`cr-${spec.handle.run_id}`, signal);
      if (inspected.kind === 'error') {
        return {
          results: [
            {
              run_id: spec.handle.run_id,
              handle: spec.handle,
              status: 'uncertain',
              reason: inspected.error instanceof Error ? inspected.error.message : 'docker_inspect_failed',
            },
          ],
        };
      }
      if (inspected.kind === 'not_found') {
        return {
          results: [
            {
              run_id: spec.handle.run_id,
              handle: spec.handle,
              status: 'stopped',
              telemetry: buildDockerTelemetryProjection({
                run_id: spec.handle.run_id,
                sandbox_instance_id: spec.handle.sandbox_instance_id,
                session_id: spec.handle.session_domain_id,
                domain_id: spec.handle.session_domain_id,
                backend: 'docker',
              }),
            },
          ],
        };
      }
      return {
        results: [
          {
            run_id: spec.handle.run_id,
            handle: spec.handle,
            status: inspected.running ? 'alive' : 'stopped',
            telemetry: buildDockerTelemetryProjection({
              run_id: spec.handle.run_id,
              sandbox_instance_id: spec.handle.sandbox_instance_id,
              session_id: spec.handle.session_domain_id,
              domain_id: spec.handle.session_domain_id,
              backend: 'docker',
              exit_code: inspected.running ? null : inspected.exitCode,
              oom_killed: inspected.oomKilled,
            }),
          },
        ],
      };
    }

    // Workspace stale-run recovery sweep
    const results: ReconcileHandleResult[] = [];
    for (const runId of spec.run_ids) {
      signal.throwIfAborted();
      try {
        await this.deps.removeContainer(`render-${runId}`);
        await this.deps.removeContainer(runId);
        results.push({
          run_id: runId,
          status: 'stopped',
          cleaned: true,
        });
      } catch (cause) {
        throw new SandboxCleanupError(cause);
      }
    }
    return { results };
  }
}
