import { readFile } from 'node:fs/promises';
import { canonical } from '../serialization.js';
import { z } from 'zod';
import { ExecutionEvents } from './execution-events.js';
import {
  computeEnvironmentFingerprint, SandboxCleanupError, SharedVmBlastRadiusCoordinator, VXCR_MAX_REASSEMBLED_BYTES,
  type ExecutionHandle, type ExecutorDescription, type ExecutorEventsOptions, type ExecutorPrepareSpec,
  type ExecutorStartSpec, type ExecutorV1, type ReconcileSpec, type StartedExecution,
} from './types.js';
import { buildCrashTelemetryProjection, type TelemetryProjectionV1 } from './telemetry.js';
import { projectVexelReceiptSnapshotToTelemetry, RECEIPT_FLAG_ABORTED, RECEIPT_FLAG_EXITED, validateInputPath, VXCR_MAX_INPUT_PATH_BYTES, VxCrProtocolError } from './vexelos-codec.js';
import { connectVxCrUnixSocket, VxCrRequestError, type VxCrTransport } from './vexelos-transport.js';

function pages(size: string) {
  const parts = /^([1-9]\d*)([kmgt]?)$/i.exec(size);
  if (!parts) return NaN;
  const units: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
  const bytes = Number(parts[1]) * units[parts[2]!.toLowerCase()]!;
  return bytes / 4096;
}

const memoryPages = z.string().transform(pages).pipe(z.uint32().positive());
const sessionMemory = z.string().refine(size => {
  const count = pages(size);
  return Number.isInteger(count) && count >= 1 && count <= 0xffff_ffff;
}, 'VexelOS session_memory must be 1..4294967295 whole 4096-byte pages');

const sha = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const vexelGuestEnvSchema = z.strictObject({
  LANG: z.enum(['C', 'C.UTF-8', 'POSIX']).optional(), LC_ALL: z.enum(['C', 'C.UTF-8', 'POSIX']).optional(),
  HOME: z.string().min(1).optional(), TMPDIR: z.string().min(1).optional(),
});
const timeout = z.int().min(1).max(300_000).optional();
const socketConfig = z.strictObject({
  workspace_exec: z.boolean().optional(),
  backend: z.literal('vexelos-vm'),
  socket_path: z.string().regex(/^\/[^\0]+$/).refine(path => Buffer.byteLength(path) <= 107),
  kernel_sha: sha,
  rootfs_sha: sha,
  backend_version: z.string().min(1).max(128),
  harness_version: z.string().min(1).max(128),
  toolchain_version: z.string().min(1).max(128).optional(),
  topology: z.enum(['vm_1to1', 'shared_vm_multi_domain']).default('vm_1to1'),
  bin_path: z.string().regex(/^\/[\w./-]+$/).max(95),
  session_memory: sessionMemory.default('128m'),
  connect_timeout_ms: timeout,
  rpc_timeout_ms: timeout,
  ack_timeout_ms: timeout,
});

const absolutePath = z.string().regex(/^\/[^\0]+$/);
const bootOptions = z.strictObject({
  rootfs_path: absolutePath,
  staging_dir: absolutePath.optional(),
  accel: z.enum(['kvm', 'tcg']).default('kvm'),
  idle_timeout_ms: timeout,
  shutdown_grace_ms: timeout,
});
const managedConfig = socketConfig.omit({ socket_path: true }).extend({
  managed: z.union([
    bootOptions.extend({
      iso_path: absolutePath,
      ovmf_code_path: absolutePath.optional(),
      com1_start_broker: z.boolean().optional(),
    }),
    bootOptions.extend({
      kernel_path: absolutePath,
      kernel_cmdline: z.string().max(2048).regex(/^[^\0]*$/).optional(),
      direct_boot_broker: z.boolean().optional(),
    }),
  ]).readonly(),
});
export const vexelConfigSchema = z.union([socketConfig.readonly(), managedConfig.readonly()]);
export type VexelConfig = Readonly<z.infer<typeof socketConfig>>;
export type ManagedVexelConfig = Readonly<z.infer<typeof managedConfig>>;

export interface VexelOsExecutorOptions {
  onFatal?: () => void;
  blastRadiusCoordinator?: SharedVmBlastRadiusCoordinator;
  teardownVm?: (sandboxInstanceId: string) => Promise<boolean | void>;
}

type Connection = { teardown?: Promise<void>; transport: VxCrTransport; hello: Awaited<ReturnType<VxCrTransport['hello']>> };
interface Session {
  handle: ExecutionHandle;
  connection: Connection;
  events: ExecutionEvents;
  ready: boolean;
  started?: Promise<StartedExecution>;
  cancelled?: Promise<void>;
  destroying?: Promise<void>;
  telemetry?: TelemetryProjectionV1;
  hostCancelled?: boolean;
  guestAborted?: boolean;
  fault?: Error;
  faultReason?: string;
}

export class VexelOsExecutor implements ExecutorV1 {
  // COM2 sequence numbers belong to the broker, even across UDS clients.
  private static readonly owners = new Map<string, VexelOsExecutor>();

  static forConfig(config: VexelConfig) {
    const owner = this.owners.get(config.socket_path);
    if (!owner) return new VexelOsExecutor(config);
    if (canonical(owner.config) !== canonical(config)) {
      throw new Error('Active VexelOS connection does not match locked configuration');
    }
    return owner;
  }

  readonly config: VexelConfig;
  private readonly sessions = new Map<string, Session>();
  private readonly destroyed = new Map<string, string>();
  private readonly coordinator: SharedVmBlastRadiusCoordinator;
  private readonly shutdown = new AbortController();
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private probes = 0;
  private readonly preparing = new Set<string>();

  constructor(config: z.input<typeof socketConfig>, private readonly options: VexelOsExecutorOptions = {}) {
    this.coordinator = options.blastRadiusCoordinator ?? new SharedVmBlastRadiusCoordinator();
    this.config = socketConfig.readonly().parse(config);
  }

  private async connect(): Promise<Connection> {
    const timeout = AbortSignal.timeout(this.config.connect_timeout_ms ?? 15_000);
    const signal = AbortSignal.any([this.shutdown.signal, timeout]);
    const transport = await connectVxCrUnixSocket(this.config.socket_path, {
      connectTimeoutMs: this.config.connect_timeout_ms, rpcTimeoutMs: this.config.rpc_timeout_ms,
      ackTimeoutMs: this.config.ack_timeout_ms, signal,
    });
    const abort = () => transport.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const hello = await transport.hello('contestreplay');
      if (!hello.capabilities.includes('domain_cpu_stats_v1') ||
          (this.config.topology === 'shared_vm_multi_domain' && !hello.capabilities.includes('multi_session_shared_host'))) {
        throw new VxCrProtocolError('Missing VexelOS capability');
      }
      if (this.config.workspace_exec && !hello.workspace_exec_supported) {
        throw new VxCrRequestError('Guest lacks workspace_exec_supported');
      }
      signal.throwIfAborted();
      const connection: Connection = { transport, hello };
      transport.once('fault', error => this.fatal(connection, error));
      this.connection = connection;
      // All waiters may have cancelled while the shared HELLO was outstanding.
      this.releaseIdle();
      return connection;
    } catch (error) {
      transport.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  private forgetConnection(connection = this.connection) {
    if (this.connection !== connection) return;
    this.connection = undefined;
    if (VexelOsExecutor.owners.get(this.config.socket_path) === this) {
      VexelOsExecutor.owners.delete(this.config.socket_path);
    }
  }

  backendExited() {
    if (this.connection) this.fatal(this.connection, new Error('VM process exited'));
  }

  close() {
    this.shutdown.abort(new Error('VexelOS executor closed'));
    const connection = this.connection;
    this.forgetConnection(connection);
    connection?.transport.close();
  }

  private fatal(connection: Connection, error: Error) {
    this.forgetConnection(connection);
    if (connection.teardown) return;
    if (this.config.topology === 'shared_vm_multi_domain' &&
        [...this.sessions.values()].some(session => session.connection === connection)) {
      const propagation = this.coordinator.propagateFatalBackendFault(
        connection.hello.boot_id, vexelFailureReason(error), this.options.teardownVm ?? (async () => false),
      );
      // destroy() awaits the coordinator's confirmation, even after the socket has closed.
      void propagation.catch(() => {});
    } else {
      for (const session of this.sessions.values()) {
        if (session.connection === connection) this.fail(session, error);
      }
    }
    connection.transport.close();
    this.options.onFatal?.();
  }

  private async waitForConnection(pending: Promise<Connection>, signal?: AbortSignal) {
    if (!signal) return pending;
    signal.throwIfAborted();
    let abort!: () => void;
    const promise = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
    });
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending, promise]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  private async acquire(signal?: AbortSignal) {
    this.shutdown.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (!this.connection && !this.connecting) {
      const owner = VexelOsExecutor.owners.get(this.config.socket_path);
      if (owner && owner !== this) throw new Error('VexelOS socket already in use');
      VexelOsExecutor.owners.set(this.config.socket_path, this);
      this.connecting = this.connect().finally(() => {
        this.connecting = undefined;
        if (!this.connection) this.forgetConnection();
      });
    }
    const connection = this.connection ?? await this.waitForConnection(this.connecting!, signal);
    if (!connection.transport.usable || connection.teardown) throw new Error('VexelOS unavailable');
    connection.transport.setReferenced(true);
    return connection;
  }

  private fail(session: Session, error: Error, reason = vexelFailureReason(error)) {
    if (session.fault) return;
    session.fault = error;
    session.faultReason = reason;
    session.events.emit({ type: 'backend_fault', fatal: true, reason });
  }

  async describe(signal?: AbortSignal): Promise<ExecutorDescription> {
    signal?.throwIfAborted();
    this.probes++;
    try {
      const { hello } = await this.acquire(signal);
      const shared = this.config.topology === 'shared_vm_multi_domain';
      return {
        backend: 'vexelos-vm', backend_version: this.config.backend_version, platform: 'vexelos/x86_64',
        abi_profile: hello.abi_profile,
        capabilities: {
          multi_session_shared_host: shared, execution_receipt_v1: true, domain_cpu_stats_v1: true,
          host_cpu_steal: false, reconcile_after_restart: hello.capabilities.includes('reconcile_after_restart'),
          broker_fd_v1: true, uds_channels: false, graceful_stop_signal: false, session_archive_stream: false,
          max_concurrent_sessions: shared ? hello.max_sessions : 1,
        },
      };
    } finally {
      this.probes--;
      this.releaseIdle();
    }
  }

  private releaseIdle() {
    if (!this.connection || this.preparing.size || this.probes) return;
    for (const session of this.sessions.values()) {
      if (session.connection === this.connection) return;
    }
    this.connection.transport.setReferenced(false);
  }

  async prepare(spec: ExecutorPrepareSpec, signal: AbortSignal) {
    const begin = performance.now();
    const config = this.config;
    const topology = spec.topology ?? config.topology;
    if ((spec.workspace_exec !== undefined && spec.workspace_exec !== !!config.workspace_exec) ||
        spec.harness !== 'broker-fd' || topology !== config.topology ||
        spec.image_or_rootfs !== config.rootfs_sha || spec.harness_version !== config.harness_version ||
        (spec.toolchain_version !== undefined && spec.toolchain_version !== (config.toolchain_version ?? null))) {
      throw new Error('VexelOS run specification mismatch');
    }
    if (this.sessions.has(spec.run_id) || this.preparing.has(spec.run_id) ||
        (topology === 'vm_1to1' && this.sessions.size + this.preparing.size)) {
      throw new Error('VexelOS instance busy');
    }
    this.preparing.add(spec.run_id);
    try {
      const limits = spec.resource_limits;
      const session_memory = sessionMemory.parse(limits.session_memory ?? limits.memory);
      const session_quota_pages = pages(session_memory);
      const tool_quota_pages = limits.tool_subdomain_memory ? memoryPages.parse(limits.tool_subdomain_memory) : undefined;
      if (session_quota_pages > pages(config.session_memory) || session_quota_pages > memoryPages.parse(limits.memory) ||
          (tool_quota_pages ?? 0) > session_quota_pages) {
        throw new Error('VexelOS quota exceeds parent');
      }
      const rawEnv = spec.env ?? {};
      if ('CR_BROKER_FD' in rawEnv) throw new Error('CR_BROKER_FD is host-managed and cannot be passed to VexelOS');
      const envMap = new Map<string, string>();
      for (const [key, value] of Object.entries(vexelGuestEnvSchema.parse(rawEnv))) {
        if (value !== undefined) envMap.set(key, value);
      }
      if (!envMap.get('HOME')) envMap.set('HOME', '/workspace');
      if (!envMap.get('TMPDIR')) envMap.set('TMPDIR', '/workspace/.tmp');
      for (const [key, value] of envMap) {
        if (value.includes('\0') || Buffer.byteLength(key + '=' + value) > 95) throw new Error('Invalid VexelOS environment value');
      }
      const env = [...envMap].map(([key, value]) => key + '=' + value);
      const attachments = spec.attachments ?? [];
      const files = [
        { name: 'problems.pdf', bytes: await readFile(spec.pdf_path, { signal }) },
        ...attachments.map(file => ({ ...file, name: 'attachments/' + file.name })),
      ];
      for (const file of files) {
        validateInputPath(file.name, VXCR_MAX_INPUT_PATH_BYTES);
        if (38 + Buffer.byteLength(file.name) + file.bytes.length > VXCR_MAX_REASSEMBLED_BYTES) {
          throw new Error('VXCR input exceeds logical message size');
        }
      }
      signal.throwIfAborted();
      const connection = await this.acquire(signal);
      const { hello, transport } = connection;
      signal.throwIfAborted();
      if (this.sessions.size + this.preparing.size > hello.max_sessions) {
        throw new Error('VexelOS unavailable');
      }
      if (files.length > hello.max_input_files) {
        throw new VxCrRequestError('Exceeded HELLO_ACK max_input_files');
      }
      for (const file of files) validateInputPath(file.name, hello.max_input_path_bytes);
      if (session_quota_pages < hello.min_session_quota_pages) {
        throw new VxCrRequestError('VexelOS session_memory below HELLO_ACK min_session_quota_pages');
      }
      if (session_quota_pages > hello.max_session_quota_pages) {
        throw new VxCrRequestError('VexelOS session_memory exceeds HELLO_ACK max_session_quota_pages');
      }
      const fingerprint = computeEnvironmentFingerprint({
        backend: config.backend, backend_version: config.backend_version, abi_profile: hello.abi_profile,
        kernel_sha: config.kernel_sha, workspace_exec: config.workspace_exec, image_or_rootfs_sha: config.rootfs_sha, topology,
        harness_version: config.harness_version, toolchain_version: config.toolchain_version ?? null,
        resource_limits: { ...limits, session_memory }, protocol_fingerprint: spec.protocol_fingerprint,
      });
      const allocation = await transport.prepareSession({
        run_id: spec.run_id, workspace_exec: config.workspace_exec, bin_path: config.bin_path, argv: [config.bin_path],
        ...(env.length ? { env } : {}),
        session_quota_pages, tool_quota_pages, cpu_weight: limits.cpu_weight,
      }).catch(error => {
        if (error instanceof VxCrRequestError) throw error;
        // M1 cannot query by run ID after an ambiguous allocation.
        throw new SandboxCleanupError(error);
      });
      const id = allocation.session_domain_id;
      const handle: ExecutionHandle = Object.freeze({
        backend: config.backend, run_id: spec.run_id, sandbox_instance_id: hello.boot_id,
        session_domain_id: String(id), topology, prepared_at: new Date().toISOString(),
      });
      if ([...this.sessions.values()].some(s => s.handle.session_domain_id === String(id))) {
        const error = new VxCrProtocolError('Duplicate VexelOS domain');
        this.fatal(connection, error);
        throw new SandboxCleanupError(error);
      }
      // Move the reservation to the live domain before staging (count it only once).
      this.preparing.delete(spec.run_id);
      const events = new ExecutionEvents();
      const session: Session = { handle, connection, events, ready: false };
      this.sessions.set(spec.run_id, session);
      if (topology === 'shared_vm_multi_domain') {
        this.coordinator.register({
          handle,
          onFault: ({ backend_fault_reason }) => {
            this.fail(session, new Error(backend_fault_reason), backend_fault_reason);
            this.forgetConnection(connection);
            transport.close();
          },
          onTeardown: confirmation => { connection.teardown = confirmation; },
        });
      }
      events.emit({ type: 'state_changed', state: 'preparing' });
      try {
        spec.on_allocated?.(handle);
        for (const file of files) {
          signal.throwIfAborted();
          await transport.putInputFile(id, file.name, file.bytes, 0o444);
        }
        signal.throwIfAborted();
      } catch (error) {
        await this.destroy(handle);
        throw error;
      }
      session.ready = true;
      return { handle, fingerprint, prepare_ms: Math.round(performance.now() - begin) };
    } finally {
      this.preparing.delete(spec.run_id);
      this.releaseIdle();
    }
  }

  private session(handle: ExecutionHandle) {
    const session = this.sessions.get(handle.run_id);
    if (!session || session.handle.session_domain_id !== handle.session_domain_id ||
        session.handle.sandbox_instance_id !== handle.sandbox_instance_id ||
        session.handle.prepared_at !== handle.prepared_at || handle.backend !== this.config.backend ||
        handle.topology !== this.config.topology) throw new Error('Unknown VexelOS session');
    return session;
  }

  async start(handle: ExecutionHandle, spec: ExecutorStartSpec, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = this.session(handle);
    if (!session.ready) throw new Error('Preparation incomplete');
    if (session.fault) throw session.fault;
    if (session.cancelled || session.destroying) throw new Error('Session unavailable');
    return session.started ??= this.launch(session, spec);
  }

  private async launch(session: Session, spec: ExecutorStartSpec): Promise<StartedExecution> {
    const { handle, events, connection: { transport, hello } } = session;
    const id = BigInt(handle.session_domain_id);
    if (!spec.bind_broker) throw new Error('Missing host broker');
    const bridge = transport.openSessionBridge(id, {
      onOutput(type, chunk) {
        events.emit({ type, chunk });
        if (type === 'stdout') spec.on_stdout?.(chunk);
        else spec.on_stderr?.(chunk);
      },
    });
    spec.bind_broker(bridge.brokerStream);
    const started_at = new Date().toISOString();
    events.emit({ type: 'state_changed', state: 'running' });
    const exited = bridge.completion.then(result => {
      const snapshot = bridge.receiptSnapshot;
      if (!snapshot || !('session_domain_id' in result)) throw new VxCrProtocolError('Missing terminal receipt');
      const { receipt } = snapshot;
      const exit_code = Number(receipt.exit_code);
      const aborted = 'aborted' in result && result.aborted;
      const terminalFlag = aborted ? RECEIPT_FLAG_ABORTED : RECEIPT_FLAG_EXITED;
      if (!(receipt.flags & terminalFlag) || !Number.isSafeInteger(exit_code) || result.orphans_reaped !== receipt.orphans_reaped ||
          ('exit_code' in result && (result.exit_code !== exit_code || result.flags !== receipt.flags ||
            result.sec_denies !== receipt.sec_denies || result.clock_khz !== snapshot.clock_khz))) {
        throw new VxCrProtocolError('Inconsistent terminal receipt');
      }
      const telemetry = projectVexelReceiptSnapshotToTelemetry({
        run_id: handle.run_id, sandbox_instance_id: hello.boot_id, topology: handle.topology,
        session_id: handle.session_domain_id, snapshot: hello.clock_calibrated ? snapshot : { ...snapshot, clock_khz: 0 },
      });
      if ('oom_scope' in result && result.oom_scope !== telemetry.resources.oom_scope.value) {
        throw new VxCrProtocolError('Inconsistent OOM scope');
      }
      session.hostCancelled = aborted && bridge.hostCancelled;
      session.guestAborted = aborted && !bridge.hostCancelled;
      session.telemetry = telemetry;
      events.emit({ type: 'receipt_snapshot', telemetry });
      events.emit({ type: 'exited', exit_code, oom_killed: telemetry.resources.oom_killed.value });
      return exit_code;
    }).catch(error => {
      this.fail(session, error);
      throw error;
    });
    void exited.catch(() => {});
    await transport.startSession(id);
    return { handle, started_at, exited };
  }

  events(handle: ExecutionHandle, opts?: ExecutorEventsOptions) {
    return this.session(handle).events.read(opts);
  }

  async cancel(handle: ExecutionHandle, reason: string, graceMs?: number) {
    if (this.destroyed.has(canonical(handle))) return;
    const session = this.session(handle);
    if (session.telemetry || session.destroying) return;
    if (!session.cancelled) {
      session.events.emit({ type: 'state_changed', state: 'settling', detail: reason });
      session.cancelled = session.connection.transport.cancelSession(BigInt(handle.session_domain_id), graceMs).then(() => {});
    }
    return session.cancelled;
  }

  async collect(handle: ExecutionHandle, signal: AbortSignal) {
    signal.throwIfAborted();
    const session = this.session(handle);
    const telemetry = session.fault || !session.telemetry ? buildCrashTelemetryProjection({
      ...handle, domain_id: handle.session_domain_id, session_id: handle.session_domain_id,
    }) : session.telemetry;
    return { handle, telemetry, cancelled: session.hostCancelled, guest_aborted: session.guestAborted,
      fault_reason: session.faultReason,
      exit_code: telemetry.resources.exit_code.value, oom_killed: telemetry.resources.oom_killed.value };
  }

  private confirmDestroyed(session: Session) {
    this.destroyed.set(canonical(session.handle), new Date().toISOString());
    if (this.destroyed.size > 1024) this.destroyed.delete(this.destroyed.keys().next().value!);
    session.events.emit({ type: 'state_changed', state: 'terminal' });
  }

  private releaseSession({ handle, events }: Session) {
    if (handle.topology === 'shared_vm_multi_domain') this.coordinator.unregister(handle);
    events.close();
    this.sessions.delete(handle.run_id);
    this.releaseIdle();
  }

  async destroy(handle: ExecutionHandle) {
    const key = canonical(handle);
    const destroyed_at = this.destroyed.get(key);
    if (destroyed_at) return { handle, confirmed: true, destroyed_at };
    const session = this.session(handle);
    session.destroying ??= (async () => {
      const { transport } = session.connection;
      try {
        if (!session.connection.teardown) {
          try {
            await destroyDomain(transport, BigInt(handle.session_domain_id));
          } catch (error) {
            if (!session.connection.teardown && this.options.onFatal) this.fatal(session.connection, error as Error);
            if (!session.connection.teardown) throw error;
          }
        }
        await session.connection.teardown;
        this.confirmDestroyed(session);
      } catch (cause) {
        session.events.emit({ type: 'state_changed', state: 'cleanup_pending' });
        throw new SandboxCleanupError(cause);
      } finally {
        this.releaseSession(session);
      }
    })();
    await session.destroying;
    return { handle, confirmed: true, destroyed_at: this.destroyed.get(key)! };
  }

  async reconcile(spec: ReconcileSpec, signal: AbortSignal) {
    const ids = spec.mode === 'handle' ? [spec.handle.run_id] : spec.run_ids;
    const results = [];
    for (const run_id of ids) {
      signal.throwIfAborted();
      const handle = spec.mode === 'handle' ? spec.handle :
        spec.handles?.find(h => h.run_id === run_id) ?? this.sessions.get(run_id)?.handle;
      this.probes++;
      try {
        if (!handle || handle.backend !== this.config.backend || handle.topology !== this.config.topology) {
          throw new Error('Missing lease');
        }
        const connection = await this.acquire(signal);
        const { hello, transport } = connection;
        if (hello.boot_id !== handle.sandbox_instance_id) throw new Error('Boot mismatch');
        if (!/^[1-9]\d*$/.test(handle.session_domain_id)) throw new Error('Invalid domain ID');
        const id = BigInt(handle.session_domain_id);
        for (const live of this.sessions.values()) {
          if (live.handle.session_domain_id === handle.session_domain_id || live.handle.run_id === run_id) {
            this.session(handle);
          }
        }
        const session = this.sessions.get(run_id);
        const query = await transport.querySession(id);
        signal.throwIfAborted();
        if (spec.mode === 'workspace') {
          if (this.sessions.get(run_id) !== session) throw new Error('Session changed during recovery');
          if (query.state !== 'not_found' && session?.connection === connection) {
            await this.destroy(handle);
          } else {
            if (query.state !== 'not_found') await destroyDomain(transport, id);
            // A recovered domain may still occupy the old, disconnected session's slot.
            if (session && session.connection !== connection && !session.destroying) {
              await session.connection.teardown;
              this.confirmDestroyed(session);
              this.releaseSession(session);
            }
          }
        }
        const cleaned = spec.mode === 'workspace' || query.state === 'not_found';
        const status = !cleaned && query.state === 'alive' ? 'alive' as const : 'stopped' as const;
        results.push({ run_id, handle, status, cleaned });
      } catch {
        signal.throwIfAborted();
        results.push({ run_id, handle, status: 'uncertain' as const });
      } finally {
        this.probes--;
        this.releaseIdle();
      }
    }
    return { results };
  }
}

export function vexelFailureReason(error: unknown) {
  if (!(error instanceof VxCrRequestError) && error instanceof Error && /timeout/i.test(error.message)) return 'sandbox_timeout';
  if (error instanceof VxCrProtocolError && !/stream (ended|closed)/.test(error.message)) return 'sandbox_protocol_error';
  return 'sandbox_exited';
}

async function destroyDomain(transport: VxCrTransport, id: bigint) {
  const result = await transport.destroySession(id);
  if (result.used_pages_after) throw new Error('Residual domain pages');
}
