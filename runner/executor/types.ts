import { createHash } from 'node:crypto';
import type { Duplex, Writable } from 'node:stream';
import { z } from 'zod';
import { canonical } from '../serialization.js';
import type { HarnessEnv } from '../harnesses.js';
import { SandboxCleanupError } from '../docker.js';
import type { TelemetryProjectionV1 } from './telemetry.js';

export { SandboxCleanupError };

// --- Locked v1 Global Limits (all binary values are little-endian) ---

export const BROKER_FD_MAX_PAYLOAD_BYTES = 524_288; // 512 KiB
export const BROKER_FD_LEN_PREFIX_BYTES = 4; // u32_le length prefix
export const VXCR_MAX_REASSEMBLED_BYTES = BROKER_FD_MAX_PAYLOAD_BYTES + BROKER_FD_LEN_PREFIX_BYTES; // 524,292 B
export const VXCR_MAX_FRAME_PAYLOAD_BYTES = 65_536; // 64 KiB
export const DIAG_EVENT_MAX_BYTES = 4_096;
export const DIAG_EVENT_RATE_LIMIT_PER_SEC = 20;
export const DIAG_EVENT_PER_RUN_CAP = 2_000;

// --- Two-Level Handle, Capabilities, Lifecycle & Environment Fingerprint ---

export const executorBackends = ['docker', 'vexelos-vm', 'local-mock'] as const;
export type ExecutorBackend = (typeof executorBackends)[number];

export const executionTopologies = ['container_1to1', 'vm_1to1', 'shared_vm_multi_domain'] as const;
export type ExecutionTopology = (typeof executionTopologies)[number];

export const lifecycleStates = [
  'queued',
  'preparing',
  'running',
  'settling',
  'terminal',
  'cleanup_pending',
] as const;
export type LifecycleState = (typeof lifecycleStates)[number];

export const reconcileStatuses = ['alive', 'stopped', 'uncertain'] as const;
export type ReconcileStatus = (typeof reconcileStatuses)[number];

const sha256PrefixedSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const hexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const executionHandleSchema = z.strictObject({
  backend: z.enum(executorBackends),
  run_id: z.string().min(1),
  sandbox_instance_id: z.string().min(1),
  session_domain_id: z.string().min(1),
  topology: z.enum(executionTopologies),
  prepared_at: z.string().min(1),
});
export type ExecutionHandle = z.infer<typeof executionHandleSchema>;

export const executorCapabilitiesSchema = z.strictObject({
  multi_session_shared_host: z.boolean(),
  execution_receipt_v1: z.boolean(),
  domain_cpu_stats_v1: z.boolean(),
  host_cpu_steal: z.boolean(),
  reconcile_after_restart: z.boolean(),
  broker_fd_v1: z.boolean(),
  uds_channels: z.boolean(),
  graceful_stop_signal: z.boolean(),
  session_archive_stream: z.boolean(),
  max_concurrent_sessions: z.number().int().positive(),
});
export type ExecutorCapabilities = z.infer<typeof executorCapabilitiesSchema>;

export const executorDescriptionSchema = z.strictObject({
  backend: z.enum(executorBackends),
  backend_version: z.string().min(1),
  abi_profile: z.string().min(1),
  platform: z.string().min(1),
  capabilities: executorCapabilitiesSchema,
});
export type ExecutorDescription = z.infer<typeof executorDescriptionSchema>;

export const resourceLimitsV1Schema = z.strictObject({
  memory: z.string().min(1),
  cpus: z.string().min(1),
  pids: z.number().int().positive(),
  workspace: z.string().min(1),
  session_memory: z.string().min(1).optional(),
  tool_subdomain_memory: z.string().min(1).optional(),
  cpu_weight: z.number().int().positive().optional(),
});
export type ResourceLimitsV1 = z.infer<typeof resourceLimitsV1Schema>;

export const environmentFingerprintV1Schema = z.strictObject({
  schema_version: z.literal(1),
  backend: z.enum(executorBackends),
  backend_version: z.string().min(1),
  kernel_sha: sha256PrefixedSchema.nullable(),
  workspace_exec: z.boolean().optional(),
  image_or_rootfs_sha: sha256PrefixedSchema,
  abi_profile: z.string().min(1),
  topology: z.enum(executionTopologies),
  harness_version: z.string().min(1),
  toolchain_version: z.string().min(1).nullable(),
  resource_limits: resourceLimitsV1Schema,
  protocol_fingerprint: hexDigestSchema,
  fingerprint_sha256: hexDigestSchema,
});
export type EnvironmentFingerprintV1 = z.infer<typeof environmentFingerprintV1Schema>;

export type EnvironmentFingerprintInput = Omit<EnvironmentFingerprintV1, 'schema_version' | 'fingerprint_sha256'>;

export function computeEnvironmentFingerprint(input: EnvironmentFingerprintInput): EnvironmentFingerprintV1 {
  const base = {
    schema_version: 1 as const,
    backend: input.backend,
    backend_version: input.backend_version,
    kernel_sha: input.kernel_sha,
    ...(input.workspace_exec !== undefined ? { workspace_exec: input.workspace_exec } : {}),
    image_or_rootfs_sha: input.image_or_rootfs_sha,
    abi_profile: input.abi_profile,
    topology: input.topology,
    harness_version: input.harness_version,
    toolchain_version: input.toolchain_version,
    resource_limits: {
      memory: input.resource_limits.memory,
      cpus: input.resource_limits.cpus,
      pids: input.resource_limits.pids,
      workspace: input.resource_limits.workspace,
      ...(input.resource_limits.session_memory !== undefined ? { session_memory: input.resource_limits.session_memory } : {}),
      ...(input.resource_limits.tool_subdomain_memory !== undefined ? { tool_subdomain_memory: input.resource_limits.tool_subdomain_memory } : {}),
      ...(input.resource_limits.cpu_weight !== undefined ? { cpu_weight: input.resource_limits.cpu_weight } : {}),
    },
    protocol_fingerprint: input.protocol_fingerprint,
  };
  const fingerprint_sha256 = createHash('sha256').update(canonical(base)).digest('hex');
  return Object.freeze(environmentFingerprintV1Schema.parse({ ...base, fingerprint_sha256 }));
}

export interface EnvironmentAntiMixingKey {
  backend: ExecutorBackend;
  abi_profile: string;
  topology: ExecutionTopology;
  kernel_sha: string | null;
  workspace_exec?: boolean;
}

export const LEGACY_DOCKER_ENVIRONMENT_KEY: Readonly<EnvironmentAntiMixingKey> = Object.freeze({
  backend: 'docker',
  abi_profile: 'linux-x86_64-oci-legacy',
  topology: 'container_1to1',
  kernel_sha: null,
});

export function environmentAntiMixingKey(
  fingerprint?: Pick<EnvironmentFingerprintV1, 'backend' | 'abi_profile' | 'topology' | 'kernel_sha' | 'workspace_exec'> | null,
): EnvironmentAntiMixingKey {
  if (!fingerprint) return { ...LEGACY_DOCKER_ENVIRONMENT_KEY };
  return {
    backend: fingerprint.backend,
    abi_profile: fingerprint.abi_profile,
    topology: fingerprint.topology,
    kernel_sha: fingerprint.kernel_sha,
    ...(fingerprint.workspace_exec ? { workspace_exec: true } : {}),
  };
}

// --- ExecutorV1 (8 Methods) ---

export interface ExecutorPrepareSpec {
  /** Record the allocation before staging inputs, including partial prepares. */
  readonly on_allocated?: (handle: ExecutionHandle) => void;
  readonly attachments?: readonly { name: string; bytes: Uint8Array }[];
  readonly env?: HarnessEnv;
  readonly run_id: string;
  readonly harness: 'builtin-responses' | 'codex' | 'broker-fd';
  readonly harness_version: string;
  readonly image_or_rootfs: string;
  readonly workspace_exec?: boolean;
  /** Host-staged PDF path (renderPdf() always remains host-side outside ExecutorV1). */
  readonly pdf_path: string;
  readonly protocol_fingerprint: string;
  readonly resource_limits: ResourceLimitsV1;
  readonly topology?: ExecutionTopology;
  readonly toolchain_version?: string | null;
  readonly codex?: {
    readonly input_dir: string;
    readonly channels_dir: string;
    readonly env?: HarnessEnv;
  };
}

export interface PreparedExecution {
  readonly handle: ExecutionHandle;
  readonly fingerprint: EnvironmentFingerprintV1;
  readonly prepare_ms: number;
}

export interface ExecutorStartSpec {
  readonly bind_broker?: (stream: Duplex) => void;
  readonly deadline_ms?: number;
  readonly initial_input?: string;
  readonly on_stdout?: (chunk: Buffer) => void;
  readonly on_stderr?: (chunk: Buffer) => void;
}

export interface StartedExecution {
  readonly handle: ExecutionHandle;
  readonly started_at: string;
  readonly input?: Writable;
  readonly frames?: AsyncGenerator<unknown>;
  readonly exited: Promise<number | null>;
}

export type ExecutorEvent =
  | { seq: number; timestamp: string; type: 'state_changed'; state: LifecycleState; detail?: string }
  | { seq: number; timestamp: string; type: 'stdout'; chunk: Buffer }
  | { seq: number; timestamp: string; type: 'stderr'; chunk: Buffer }
  | { seq: number; timestamp: string; type: 'receipt_snapshot'; telemetry: TelemetryProjectionV1 }
  | { seq: number; timestamp: string; type: 'exited'; exit_code: number | null; oom_killed?: boolean | null }
  | { seq: number; timestamp: string; type: 'backend_fault'; reason: string; fatal: boolean }
  | { seq: number; timestamp: string; type: 'diag'; level: string; tag: string; message: string; fields?: Record<string, unknown> };

export interface ExecutorEventsOptions {
  readonly signal?: AbortSignal;
  readonly afterSeq?: number;
}

export type ExecutorCancelReason =
  | 'finish'
  | 'time_limit'
  | 'turn_limit'
  | 'user_cancel'
  | 'batch_stop'
  | 'fault'
  | 'protocol_error'
  | (string & {});

export interface ExecutorCollectResult {
  readonly cancelled?: boolean;
  readonly guest_aborted?: boolean;
  readonly fault_reason?: string;
  readonly handle: ExecutionHandle;
  readonly exit_code: number | null;
  readonly oom_killed: boolean | null;
  readonly telemetry: TelemetryProjectionV1;
}

export interface ExecutorDestroyOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export interface ExecutorDestroyResult {
  readonly confirmed: boolean;
  readonly handle: ExecutionHandle;
  readonly destroyed_at: string;
}

export type ReconcileSpec =
  | { readonly mode: 'handle'; readonly handle: ExecutionHandle }
  | { readonly mode: 'workspace'; readonly run_ids: readonly string[]; readonly workspace_root?: string; readonly handles?: readonly ExecutionHandle[] };

export interface ReconcileHandleResult {
  readonly run_id: string;
  readonly handle?: ExecutionHandle;
  readonly status: ReconcileStatus;
  readonly telemetry?: TelemetryProjectionV1;
  readonly cleaned?: boolean;
  readonly reason?: string;
}

export interface ReconcileResult {
  readonly results: ReconcileHandleResult[];
}

export interface ExecutorV1 {
  describe(signal?: AbortSignal): Promise<ExecutorDescription>;
  prepare(spec: ExecutorPrepareSpec, signal: AbortSignal): Promise<PreparedExecution>;
  start(handle: ExecutionHandle, spec: ExecutorStartSpec, signal: AbortSignal): Promise<StartedExecution>;
  events(handle: ExecutionHandle, opts?: ExecutorEventsOptions): AsyncIterable<ExecutorEvent>;
  cancel(handle: ExecutionHandle, reason: ExecutorCancelReason, graceMs?: number): Promise<void>;
  collect(handle: ExecutionHandle, signal: AbortSignal): Promise<ExecutorCollectResult>;
  destroy(handle: ExecutionHandle, opts?: ExecutorDestroyOptions): Promise<ExecutorDestroyResult>;
  reconcile(spec: ReconcileSpec, signal: AbortSignal): Promise<ReconcileResult>;
}

// --- Shared-VM Blast-Radius Failure Coordinator ---

export interface SharedVmSessionFaultNotification {
  readonly handle: ExecutionHandle;
  readonly status: 'void';
  readonly reason: 'sandbox_exited';
  readonly backend_fault_reason: string;
  readonly telemetry_status: 'unavailable_crash';
}

export interface SharedVmSessionRegistration {
  readonly handle: ExecutionHandle;
  readonly onFault: (notification: SharedVmSessionFaultNotification) => void | Promise<void>;
  readonly onTeardown?: (confirmation: Promise<void>) => void;
}

export interface SharedVmBlastRadiusOutcome {
  readonly sandbox_instance_id: string;
  readonly affected_run_ids: string[];
  readonly affected_session_domain_ids: string[];
  readonly vm_destroyed: boolean;
}

/**
 * Coordinates fatal backend_fault blast-radius propagation for shared-VM multi-domain
 * executors. A fatal fault on a sandbox_instance_id fails closed ALL co-resident
 * sessions as `void (sandbox_exited)` with `unavailable_crash` telemetry semantics and
 * forces full VM teardown, while never touching sessions hosted on other VMs.
 * Unconfirmed VM teardown throws SandboxCleanupError so the queue halts admissions.
 */
export class SharedVmBlastRadiusCoordinator {
  private readonly sessionsByInstance = new Map<string, Map<string, SharedVmSessionRegistration>>();

  private readonly notified = new WeakSet<SharedVmSessionRegistration>();
  private readonly pending = new Map<string, Promise<SharedVmBlastRadiusOutcome>>();

  register(registration: SharedVmSessionRegistration): void {
    const { sandbox_instance_id, session_domain_id } = registration.handle;
    let bucket = this.sessionsByInstance.get(sandbox_instance_id);
    if (!bucket) {
      bucket = new Map();
      this.sessionsByInstance.set(sandbox_instance_id, bucket);
    }
    bucket.set(session_domain_id, registration);
  }

  unregister(handle: Pick<ExecutionHandle, 'sandbox_instance_id' | 'session_domain_id'>): void {
    const bucket = this.sessionsByInstance.get(handle.sandbox_instance_id);
    if (!bucket) return;
    bucket.delete(handle.session_domain_id);
    if (bucket.size === 0) {
      this.sessionsByInstance.delete(handle.sandbox_instance_id);
    }
  }

  listCoResident(sandboxInstanceId: string): ExecutionHandle[] {
    const bucket = this.sessionsByInstance.get(sandboxInstanceId);
    return bucket ? [...bucket.values()].map(entry => entry.handle) : [];
  }

  async propagateFatalBackendFault(
    sandboxInstanceId: string,
    backendFaultReason: string,
    teardownVm: (sandboxInstanceId: string) => Promise<boolean | void>,
  ): Promise<SharedVmBlastRadiusOutcome> {
    const pending = this.pending.get(sandboxInstanceId);
    if (pending) return pending;
    const bucket = this.sessionsByInstance.get(sandboxInstanceId);
    const registrations = bucket ? [...bucket.values()] : [];
    const affectedRunIds = registrations.map(r => r.handle.run_id);
    const affectedDomainIds = registrations.map(r => r.handle.session_domain_id);

    // Publish the shared result before callbacks can re-enter fault handling.
    const confirmation = Promise.resolve().then(async () => {
      await Promise.allSettled(notifications);
      try {
        if (await teardownVm(sandboxInstanceId) === false) {
          throw new Error(`Full VM teardown for ${sandboxInstanceId} was not confirmed after backend_fault (${backendFaultReason})`);
        }
      } catch (cause) {
        throw new SandboxCleanupError(cause);
      }
    });
    const outcome = confirmation.then(() => {
      for (const reg of registrations) {
        if (bucket?.get(reg.handle.session_domain_id) === reg) this.unregister(reg.handle);
      }
      return {
        sandbox_instance_id: sandboxInstanceId,
        affected_run_ids: affectedRunIds,
        affected_session_domain_ids: affectedDomainIds,
        vm_destroyed: true,
      };
    }).finally(() => this.pending.delete(sandboxInstanceId));
    this.pending.set(sandboxInstanceId, outcome);
    // Retry teardown without delivering another terminal event to the same session.
    const notifications = registrations.filter(reg => !this.notified.has(reg)).map(async reg => {
      this.notified.add(reg);
      await reg.onFault({
        handle: reg.handle,
        status: 'void',
        reason: 'sandbox_exited',
        backend_fault_reason: backendFaultReason,
        telemetry_status: 'unavailable_crash',
      });
    });
    // All co-resident destroy calls must observe the same VM teardown result.
    for (const reg of registrations) reg.onTeardown?.(confirmation);
    return outcome;
  }
}
