import { z } from 'zod';
import { executorBackends, type ExecutorBackend } from './environment.js';

export const metricStatuses = ['ok', 'absent', 'unknown', 'unavailable_crash'] as const;
export type MetricStatus = (typeof metricStatuses)[number];

export const metricTrustLevels = ['host_measured', 'kernel_receipt', 'guest_reported'] as const;
export type MetricTrustLevel = (typeof metricTrustLevels)[number];

export const oomScopes = ['none', 'tool_subdomain', 'session', 'unknown'] as const;
export type OomScope = (typeof oomScopes)[number];

export interface MetricSample<T> {
  status: MetricStatus;
  value: T | null;
  unit: string;
  trust_level: MetricTrustLevel;
  source?: string;
}

export function metricSampleSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z
    .strictObject({
      status: z.enum(metricStatuses),
      value: valueSchema.nullable(),
      unit: z.string().min(1),
      trust_level: z.enum(metricTrustLevels),
      source: z.string().min(1).optional(),
    })
    .superRefine((sample, ctx) => {
      const value = (sample as unknown as { value: unknown }).value;
      if (sample.status === 'ok' && value === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: 'MetricSample with status "ok" must have a non-null value',
        });
      }
      if (sample.status !== 'ok' && value !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: `MetricSample with status "${sample.status}" must have value === null (no fake zero)`,
        });
      }
    });
}

export function metricOk<T>(
  value: T,
  unit: string,
  trust_level: MetricTrustLevel,
  source?: string,
): MetricSample<T> {
  return {
    status: 'ok',
    value,
    unit,
    trust_level,
    ...(source ? { source } : {}),
  };
}

export function metricAbsent<T = number>(
  unit: string,
  trust_level: MetricTrustLevel,
  source?: string,
): MetricSample<T> {
  return {
    status: 'absent',
    value: null,
    unit,
    trust_level,
    ...(source ? { source } : {}),
  };
}

export function metricUnknown<T = number>(
  unit: string,
  trust_level: MetricTrustLevel,
  source?: string,
): MetricSample<T> {
  return {
    status: 'unknown',
    value: null,
    unit,
    trust_level,
    ...(source ? { source } : {}),
  };
}

export function metricUnavailableCrash<T = number>(
  unit: string,
  trust_level: MetricTrustLevel,
  source?: string,
): MetricSample<T> {
  return {
    status: 'unavailable_crash',
    value: null,
    unit,
    trust_level,
    ...(source ? { source } : {}),
  };
}

const numberSample = metricSampleSchema(z.number().finite());
const booleanSample = metricSampleSchema(z.boolean());
const stringSample = metricSampleSchema(z.string().min(1));
const oomScopeSample = metricSampleSchema(z.enum(oomScopes));

export const telemetryProjectionV1Schema = z.strictObject({
  schema_version: z.literal(1),
  identity: z.strictObject({
    run_id: z.string().min(1),
    backend: z.enum(executorBackends),
    sandbox_instance_id: z.string().min(1),
    session_id: z.string().min(1),
    domain_id: z.string().min(1),
  }),
  wall_clock: z.strictObject({
    wall_ms: numberSample,
    prepare_ms: numberSample,
    execution_ms: numberSample,
    settle_ms: numberSample,
  }),
  model: z.strictObject({
    model_turns: numberSample,
    model_wait_ms: numberSample,
    total_input_tokens: numberSample,
    total_output_tokens: numberSample,
  }),
  cpu: z.strictObject({
    host_user_ms: numberSample,
    host_system_ms: numberSample,
    host_cpu_steal_ms: numberSample,
    guest_oncpu_cycles: numberSample,
    guest_runnable_wait_cycles: numberSample,
    clock_khz: numberSample,
    domain_run_ns: numberSample,
    domain_ready_wait_ns: numberSample,
    domain_blocked_ns: numberSample,
    domain_preemptions: numberSample,
    context_switches: numberSample,
    migrations: numberSample,
    cpu_weight: numberSample,
    pip_boost_events: numberSample,
    active_tasks_peak: numberSample,
    clock_anomaly_flags: numberSample,
    guest_elapsed_tsc_cycles: numberSample,
  }),
  resources: z.strictObject({
    peak_memory_bytes: numberSample,
    session_peak_pages: numberSample,
    tool_peak_pages: numberSample,
    oom_killed: booleanSample,
    oom_scope: oomScopeSample,
    exit_code: numberSample,
    orphans_reaped: numberSample,
    files_created: numberSample,
    files_modified: numberSample,
    files_deleted: numberSample,
  }),
  security: z.strictObject({
    security_deny_count: numberSample,
  }),
  tools: z.strictObject({
    call_count: numberSample,
    latency_p50_ms: numberSample,
    latency_p95_ms: numberSample,
  }),
  receipt: z.strictObject({
    present: z.boolean(),
    receipt_version: numberSample,
    receipt_sha256: stringSample,
  }),
  guest_diag: z.strictObject({
    event_count: numberSample,
    dropped_count: numberSample,
  }),
});

export type TelemetryProjectionV1 = z.infer<typeof telemetryProjectionV1Schema>;

export interface HostTelemetryMeasurements {
  wall_ms?: number | null;
  prepare_ms?: number | null;
  execution_ms?: number | null;
  settle_ms?: number | null;
  settle_absent?: boolean;
  model_turns?: number | null;
  model_wait_ms?: number | null;
  total_input_tokens?: number | null;
  total_output_tokens?: number | null;
  tool_call_count?: number | null;
  tool_latencies_ms?: readonly number[];
  guest_diag_event_count?: number | null;
  guest_diag_dropped_count?: number | null;
}

export function percentileMs(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

export function buildHostWallClock(m?: HostTelemetryMeasurements): TelemetryProjectionV1['wall_clock'] {
  const numOrUnknown = (v: number | null | undefined, source: string) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? metricOk(Math.round(v), 'ms', 'host_measured', source)
      : metricUnknown('ms', 'host_measured', source);
  const settle = typeof m?.settle_ms === 'number' && Number.isFinite(m.settle_ms) && m.settle_ms >= 0
    ? metricOk(Math.round(m.settle_ms), 'ms', 'host_measured', 'host.monotonic')
    : m?.settle_absent
      ? metricAbsent('ms', 'host_measured', 'host.monotonic')
      : metricUnknown('ms', 'host_measured', 'host.monotonic');
  return {
    wall_ms: numOrUnknown(m?.wall_ms, 'host.monotonic'),
    prepare_ms: numOrUnknown(m?.prepare_ms, 'host.monotonic'),
    execution_ms: numOrUnknown(m?.execution_ms, 'host.monotonic'),
    settle_ms: settle,
  };
}

export function buildHostModelTelemetry(m?: HostTelemetryMeasurements): TelemetryProjectionV1['model'] {
  const countOrUnknown = (v: number | null | undefined, unit: string, source: string) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0
      ? metricOk(Math.round(v), unit, 'host_measured', source)
      : metricUnknown(unit, 'host_measured', source);
  return {
    model_turns: countOrUnknown(m?.model_turns, 'count', 'host.events'),
    model_wait_ms: countOrUnknown(m?.model_wait_ms, 'ms', 'host.events'),
    total_input_tokens: countOrUnknown(m?.total_input_tokens, 'tokens', 'host.events'),
    total_output_tokens: countOrUnknown(m?.total_output_tokens, 'tokens', 'host.events'),
  };
}

export function buildHostToolsTelemetry(m?: HostTelemetryMeasurements): TelemetryProjectionV1['tools'] {
  const latencies = m?.tool_latencies_ms ?? [];
  const callCount = m?.tool_call_count !== undefined && m?.tool_call_count !== null
    ? m.tool_call_count
    : latencies.length > 0
      ? latencies.length
      : null;
  const p50 = percentileMs(latencies, 50);
  const p95 = percentileMs(latencies, 95);
  return {
    call_count: callCount !== null
      ? metricOk(Math.round(callCount), 'count', 'host_measured', 'host.tools')
      : metricUnknown('count', 'host_measured', 'host.tools'),
    latency_p50_ms: p50 !== null
      ? metricOk(p50, 'ms', 'host_measured', 'host.tools')
      : callCount === 0
        ? metricAbsent('ms', 'host_measured', 'host.tools')
        : metricUnknown('ms', 'host_measured', 'host.tools'),
    latency_p95_ms: p95 !== null
      ? metricOk(p95, 'ms', 'host_measured', 'host.tools')
      : callCount === 0
        ? metricAbsent('ms', 'host_measured', 'host.tools')
        : metricUnknown('ms', 'host_measured', 'host.tools'),
  };
}

export function buildGuestDiagTelemetry(m?: HostTelemetryMeasurements): TelemetryProjectionV1['guest_diag'] {
  const ev = m?.guest_diag_event_count;
  const dropped = m?.guest_diag_dropped_count;
  return {
    event_count: typeof ev === 'number' && Number.isFinite(ev) && ev >= 0
      ? metricOk(Math.round(ev), 'count', 'guest_reported', 'broker.diag')
      : metricAbsent('count', 'guest_reported', 'broker.diag'),
    dropped_count: typeof dropped === 'number' && Number.isFinite(dropped) && dropped >= 0
      ? metricOk(Math.round(dropped), 'count', 'host_measured', 'broker.diag')
      : metricAbsent('count', 'host_measured', 'broker.diag'),
  };
}

export interface DockerTelemetryInput {
  run_id: string;
  sandbox_instance_id: string;
  session_id?: string;
  domain_id?: string;
  backend?: ExecutorBackend;
  exit_code?: number | null;
  oom_killed?: boolean | null;
  peak_memory_bytes?: number | null;
  host_user_ms?: number | null;
  host_system_ms?: number | null;
  host?: HostTelemetryMeasurements;
}

/**
 * Docker v1 telemetry projection strictly obeying the locked v1 contract:
 * - receipt.present = false
 * - VexelOS-specific fields are `status: 'absent', value: null`
 * - Uncollectable Docker cgroup / inspect metrics (`peak_memory_bytes`, `host_user_ms`,
 *   `host_system_ms`, `oom_killed`) are `status: 'unknown', value: null` (NEVER fake 0)
 */
export function buildDockerTelemetryProjection(input: DockerTelemetryInput): TelemetryProjectionV1 {
  const oomScope: MetricSample<OomScope> =
    typeof input.oom_killed === 'boolean'
      ? metricOk(input.oom_killed ? 'session' : 'none', 'enum', 'host_measured', 'docker.inspect')
      : metricUnknown<OomScope>('enum', 'host_measured', 'docker.inspect');

  return telemetryProjectionV1Schema.parse({
    schema_version: 1,
    identity: {
      run_id: input.run_id,
      backend: input.backend ?? 'docker',
      sandbox_instance_id: input.sandbox_instance_id,
      session_id: input.session_id ?? input.sandbox_instance_id,
      domain_id: input.domain_id ?? input.sandbox_instance_id,
    },
    wall_clock: buildHostWallClock(input.host),
    model: buildHostModelTelemetry(input.host),
    cpu: {
      host_user_ms: typeof input.host_user_ms === 'number' && Number.isFinite(input.host_user_ms)
        ? metricOk(Math.round(input.host_user_ms), 'ms', 'host_measured', 'docker.cgroup')
        : metricUnknown('ms', 'host_measured', 'docker.cgroup'),
      host_system_ms: typeof input.host_system_ms === 'number' && Number.isFinite(input.host_system_ms)
        ? metricOk(Math.round(input.host_system_ms), 'ms', 'host_measured', 'docker.cgroup')
        : metricUnknown('ms', 'host_measured', 'docker.cgroup'),
      host_cpu_steal_ms: metricAbsent('ms', 'host_measured', 'docker.unsupported'),
      guest_oncpu_cycles: metricAbsent('cycles', 'kernel_receipt', 'docker.unsupported'),
      guest_runnable_wait_cycles: metricAbsent('cycles', 'kernel_receipt', 'docker.unsupported'),
      clock_khz: metricAbsent('kHz', 'kernel_receipt', 'docker.unsupported'),
      domain_run_ns: metricAbsent('ns', 'kernel_receipt', 'docker.unsupported'),
      domain_ready_wait_ns: metricAbsent('ns', 'kernel_receipt', 'docker.unsupported'),
      domain_blocked_ns: metricAbsent('ns', 'kernel_receipt', 'docker.unsupported'),
      domain_preemptions: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      context_switches: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      migrations: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      cpu_weight: metricAbsent('weight', 'kernel_receipt', 'docker.unsupported'),
      pip_boost_events: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      active_tasks_peak: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      clock_anomaly_flags: metricAbsent('bitmask', 'kernel_receipt', 'docker.unsupported'),
      guest_elapsed_tsc_cycles: metricAbsent('cycles', 'kernel_receipt', 'docker.unsupported'),
    },
    resources: {
      peak_memory_bytes: typeof input.peak_memory_bytes === 'number' && Number.isFinite(input.peak_memory_bytes)
        ? metricOk(Math.round(input.peak_memory_bytes), 'bytes', 'host_measured', 'docker.cgroup')
        : metricUnknown('bytes', 'host_measured', 'docker.cgroup'),
      session_peak_pages: metricAbsent('pages', 'kernel_receipt', 'docker.unsupported'),
      tool_peak_pages: metricAbsent('pages', 'kernel_receipt', 'docker.unsupported'),
      oom_killed: typeof input.oom_killed === 'boolean'
        ? metricOk(input.oom_killed, 'boolean', 'host_measured', 'docker.inspect')
        : metricUnknown<boolean>('boolean', 'host_measured', 'docker.inspect'),
      oom_scope: oomScope,
      exit_code: typeof input.exit_code === 'number' && Number.isInteger(input.exit_code)
        ? metricOk(input.exit_code, 'exit_code', 'host_measured', 'docker.wait')
        : metricUnknown('exit_code', 'host_measured', 'docker.wait'),
      orphans_reaped: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      files_created: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      files_modified: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
      files_deleted: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
    },
    security: {
      security_deny_count: metricAbsent('count', 'kernel_receipt', 'docker.unsupported'),
    },
    tools: buildHostToolsTelemetry(input.host),
    receipt: {
      present: false,
      receipt_version: metricAbsent('version', 'kernel_receipt', 'docker.unsupported'),
      receipt_sha256: metricAbsent<string>('sha256', 'kernel_receipt', 'docker.unsupported'),
    },
    guest_diag: buildGuestDiagTelemetry(input.host),
  });
}

/**
 * Produces a crash telemetry projection when a VM/kernel panic or hard crash loses the
 * terminal receipt frame: unreached terminal fields are marked `unavailable_crash` with `null`.
 */
export function buildCrashTelemetryProjection(input: {
  run_id: string;
  backend: ExecutorBackend;
  sandbox_instance_id: string;
  session_id: string;
  domain_id: string;
  host?: HostTelemetryMeasurements;
}): TelemetryProjectionV1 {
  const crash = <T = number>(unit: string, trust: MetricTrustLevel) =>
    metricUnavailableCrash<T>(unit, trust, 'backend.crash');
  return telemetryProjectionV1Schema.parse({
    schema_version: 1,
    identity: {
      run_id: input.run_id,
      backend: input.backend,
      sandbox_instance_id: input.sandbox_instance_id,
      session_id: input.session_id,
      domain_id: input.domain_id,
    },
    wall_clock: buildHostWallClock(input.host),
    model: buildHostModelTelemetry(input.host),
    cpu: {
      host_user_ms: crash('ms', 'host_measured'),
      host_system_ms: crash('ms', 'host_measured'),
      host_cpu_steal_ms: crash('ms', 'host_measured'),
      guest_oncpu_cycles: crash('cycles', 'kernel_receipt'),
      guest_runnable_wait_cycles: crash('cycles', 'kernel_receipt'),
      clock_khz: crash('kHz', 'kernel_receipt'),
      domain_run_ns: crash('ns', 'kernel_receipt'),
      domain_ready_wait_ns: crash('ns', 'kernel_receipt'),
      domain_blocked_ns: metricAbsent('ns', 'kernel_receipt', 'vexelos.v1'),
      domain_preemptions: metricAbsent('count', 'kernel_receipt', 'vexelos.v1'),
      context_switches: crash('count', 'kernel_receipt'),
      migrations: crash('count', 'kernel_receipt'),
      cpu_weight: crash('weight', 'kernel_receipt'),
      pip_boost_events: crash('count', 'kernel_receipt'),
      active_tasks_peak: crash('count', 'kernel_receipt'),
      clock_anomaly_flags: crash('bitmask', 'kernel_receipt'),
      guest_elapsed_tsc_cycles: crash('cycles', 'kernel_receipt'),
    },
    resources: {
      peak_memory_bytes: crash('bytes', 'kernel_receipt'),
      session_peak_pages: crash('pages', 'kernel_receipt'),
      tool_peak_pages: crash('pages', 'kernel_receipt'),
      oom_killed: crash<boolean>('boolean', 'kernel_receipt'),
      oom_scope: crash<OomScope>('enum', 'kernel_receipt'),
      exit_code: crash('exit_code', 'kernel_receipt'),
      orphans_reaped: crash('count', 'kernel_receipt'),
      files_created: crash('count', 'kernel_receipt'),
      files_modified: crash('count', 'kernel_receipt'),
      files_deleted: crash('count', 'kernel_receipt'),
    },
    security: {
      security_deny_count: crash('count', 'kernel_receipt'),
    },
    tools: buildHostToolsTelemetry(input.host),
    receipt: {
      present: false,
      receipt_version: crash('version', 'kernel_receipt'),
      receipt_sha256: crash<string>('sha256', 'kernel_receipt'),
    },
    guest_diag: buildGuestDiagTelemetry(input.host),
  });
}

export function mergeHostMeasurementsIntoTelemetry(
  base: TelemetryProjectionV1,
  host: HostTelemetryMeasurements,
): TelemetryProjectionV1 {
  const nextWall = buildHostWallClock(host);
  const nextModel = buildHostModelTelemetry(host);
  const nextTools = buildHostToolsTelemetry(host);
  const nextDiag = buildGuestDiagTelemetry(host);
  const prefer = <T>(incoming: MetricSample<T>, existing: MetricSample<T>) =>
    incoming.status === 'ok' || (incoming.status === 'absent' && existing.status === 'unknown')
      ? incoming
      : existing;
  return telemetryProjectionV1Schema.parse({
    ...base,
    wall_clock: {
      wall_ms: prefer(nextWall.wall_ms, base.wall_clock.wall_ms),
      prepare_ms: prefer(nextWall.prepare_ms, base.wall_clock.prepare_ms),
      execution_ms: prefer(nextWall.execution_ms, base.wall_clock.execution_ms),
      settle_ms: prefer(nextWall.settle_ms, base.wall_clock.settle_ms),
    },
    model: {
      model_turns: prefer(nextModel.model_turns, base.model.model_turns),
      model_wait_ms: prefer(nextModel.model_wait_ms, base.model.model_wait_ms),
      total_input_tokens: prefer(nextModel.total_input_tokens, base.model.total_input_tokens),
      total_output_tokens: prefer(nextModel.total_output_tokens, base.model.total_output_tokens),
    },
    tools: {
      call_count: prefer(nextTools.call_count, base.tools.call_count),
      latency_p50_ms: prefer(nextTools.latency_p50_ms, base.tools.latency_p50_ms),
      latency_p95_ms: prefer(nextTools.latency_p95_ms, base.tools.latency_p95_ms),
    },
    guest_diag: {
      event_count: prefer(nextDiag.event_count, base.guest_diag.event_count),
      dropped_count: prefer(nextDiag.dropped_count, base.guest_diag.dropped_count),
    },
  });
}
