import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { computeEnvironmentFingerprint, environmentAntiMixingKey, environmentFingerprintV1Schema } from './executor/types.js';

const groups = {
  A: ['docker', 'container_1to1', 'linux'],
  B: ['docker', 'container_1to1', 'linux-kvm'],
  C: ['vexelos-vm', 'vm_1to1', 'vexelos-kvm'],
  D: ['vexelos-vm', 'shared_vm_multi_domain', 'vexelos-kvm'],
} as const;
type Group = keyof typeof groups;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const controlsSchema = z.strictObject({
  cpuset: z.string().regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/).refine(value =>
    value.split(',').every(part => {
      const [first, last = first] = part.split('-').map(Number);
      return Number.isSafeInteger(last) && first! <= last!;
    })),
  vcpus: z.int().positive(), ram_bytes: z.int().positive(),
  contest_id: z.string().regex(/\S/), data_version: z.string().regex(/\S/),
  pdf_sha256: digest, tests_sha256: digest, replay_sha256: digest, protocol_fingerprint: digest,
});
type Controls = z.infer<typeof controlsSchema>;
type Cell = { group: Group; concurrency: number; startup: 'cold' | 'hot'; controls: Controls };
const duration = z.number().nonnegative();
const counter = z.int().nonnegative().nullable();
const sampleSchema = z.strictObject({
  group: z.enum(['A', 'B', 'C', 'D']), concurrency: z.int(), startup: z.enum(['cold', 'hot']),
  controls: controlsSchema, host: z.enum(['linux', 'linux-kvm', 'vexelos-kvm']),
  environment_fingerprint: environmentFingerprintV1Schema,
  host_cpu_ms: duration.nullable(), host_cpu_steal_ms: duration.nullable(), peak_memory_bytes: counter,
  domains: z.array(z.strictObject({
    run_id: z.string().regex(/\S/), vm_id: z.string().regex(/\S/).nullable(),
    status: z.enum(['completed', 'void']), fault_affected: z.boolean(),
    wall_ms: duration, tool_ms: z.array(duration), oncpu_cycles: counter, runnable_wait_cycles: counter,
  })),
});
type Sample = z.infer<typeof sampleSchema>;

export class ComparisonCellError extends Error {
  readonly coordinate: string;

  constructor({ group, concurrency, startup }: Cell) {
    const coordinate = `${group}/${concurrency}/${startup}`;
    super(`Comparison driver failure or sample mismatch: ${coordinate}`);
    this.coordinate = coordinate;
  }
}

export function driver(executable: string, signal?: AbortSignal) {
  return async (cell: Cell): Promise<unknown> => {
    signal?.throwIfAborted();
    const request = promisify(execFile)('taskset', ['-c', cell.controls.cpuset, executable, JSON.stringify(cell)], {
      signal, env: { PATH: process.env.PATH }, maxBuffer: 8 << 20,
    });
    // Abort can reject execFile before the driver finishes its SIGTERM cleanup.
    const closed = new Promise<void>(resolve => request.child.once('close', () => resolve()));
    try {
      const { stdout } = await request;
      return JSON.parse(stdout);
    } catch {
      signal?.throwIfAborted();
      throw new ComparisonCellError(cell);
    } finally {
      await closed;
    }
  };
}

function percentiles(values: number[]) {
  values.sort((left, right) => left - right);
  const rank = (fraction: number) => values[Math.ceil(values.length * fraction) - 1] ?? null;
  return { p50: rank(.5), p95: rank(.95) };
}

function total(values: (number | null)[]) {
  return !values.length || values.includes(null) ? null : values.reduce<number>((sum, value) => sum + value!, 0);
}

function metrics(sample: Sample, previousPeak: number | null) {
  const { concurrency } = sample;
  const domains = sample.domains.filter(domain => domain.status === 'completed' && !domain.fault_affected);
  const completed = domains.length;
  const clean = completed === concurrency;
  const host_cpu_ms = clean ? sample.host_cpu_ms : null;
  const host_cpu_steal_ms = clean ? sample.host_cpu_steal_ms : null;
  const peak_memory_bytes = clean ? sample.peak_memory_bytes : null;
  const cycles = domains.map(domain => domain.oncpu_cycles);
  const sum = total(cycles);
  return {
    wall_ms: percentiles(domains.map(domain => domain.wall_ms)),
    tool_ms: percentiles(domains.flatMap(domain => domain.tool_ms)),
    host_cpu_ms, host_cpu_steal_ms,
    cpu_demand_ms: host_cpu_ms === null || host_cpu_steal_ms === null ? null : host_cpu_ms + host_cpu_steal_ms,
    oncpu_cycles: sum, runnable_wait_cycles: total(domains.map(domain => domain.runnable_wait_cycles)),
    jain: sum ? sum ** 2 / (completed * cycles.reduce<number>((acc, value) => acc + value! ** 2, 0)) : null,
    peak_memory_bytes,
    marginal_bytes: previousPeak === null || peak_memory_bytes === null ? null : (peak_memory_bytes - previousPeak) / (concurrency / 2),
    completion_rate: completed / concurrency, void_rate: (concurrency - completed) / concurrency,
    completed_domains: completed, void_domains: concurrency - completed,
    affected_domains: sample.domains.filter(domain => domain.fault_affected).length,
  };
}

type Metrics = ReturnType<typeof metrics>;

function flatten({ wall_ms, tool_ms, ...rest }: Metrics) {
  return {
    wall_p50_ms: wall_ms.p50, wall_p95_ms: wall_ms.p95,
    tool_p50_ms: tool_ms.p50, tool_p95_ms: tool_ms.p95, ...rest,
  };
}

function difference(left: Metrics, right: Metrics) {
  const a = flatten(left);
  const b = flatten(right);
  if (left.completed_domains !== right.completed_domains) {
    a.oncpu_cycles = null;
    a.runnable_wait_cycles = null;
  }
  return Object.fromEntries(Object.entries(a).map(([key, value]) => {
    const baseline = b[key as keyof typeof b];
    return [key, value === null || baseline === null ? null : value - baseline];
  }));
}

export async function compare(input: unknown, execute: (cell: Cell) => Promise<unknown>, signal?: AbortSignal) {
  const controls = controlsSchema.parse(input);
  const runs = new Set<string>();
  const fingerprints = new Map<string, string>();
  const environments = new Map<Group, string>();
  const peaks = new Map<string, number | null>();
  const cells = [];
  const deltas = [];
  const order = Object.keys(groups) as Group[];
  for (const concurrency of [1, 2, 4, 8]) {
    for (const startup of ['cold', 'hot'] as const) {
      const paired = new Map<string, string>();
      const results = new Map<Group, Metrics>();
      for (const group of order) {
        signal?.throwIfAborted();
        const cell = { group, concurrency, startup, controls };
        let response: unknown;
        try {
          response = await execute(structuredClone(cell));
        } catch {
          signal?.throwIfAborted();
          throw new ComparisonCellError(cell);
        }
        const parsed = sampleSchema.safeParse(response);
        signal?.throwIfAborted();
        if (!parsed.success) throw new ComparisonCellError(cell);
        const sample = parsed.data;
        const env = sample.environment_fingerprint;
        const [backend, topology, host] = groups[group];
        const key = `${group}/${concurrency}`;
        const identity = JSON.stringify({ ...env, resource_limits: undefined, fingerprint_sha256: undefined });
        const pair = group === 'A' || group === 'B' ? 'AB' : 'CD';
        const conditions = JSON.stringify({
          ...env, fingerprint_sha256: undefined, topology: undefined,
          kernel_sha: pair === 'AB' ? undefined : env.kernel_sha,
        });
        const vmIds = new Set(sample.domains.map(domain => domain.vm_id));
        if (sample.group !== group || sample.concurrency !== concurrency || sample.startup !== startup ||
            JSON.stringify(sample.controls) !== JSON.stringify(controls) || sample.host !== host ||
            env.backend !== backend || env.topology !== topology || env.protocol_fingerprint !== controls.protocol_fingerprint ||
            (group !== 'A' && env.kernel_sha === null) ||
            (paired.has(pair) && paired.get(pair) !== conditions) ||
            sample.domains.some(domain => domain.status === 'completed' && domain.fault_affected) ||
            computeEnvironmentFingerprint(env).fingerprint_sha256 !== env.fingerprint_sha256 ||
            (environments.has(group) && environments.get(group) !== identity) ||
            (fingerprints.has(key) && fingerprints.get(key) !== env.fingerprint_sha256) ||
            sample.domains.length !== concurrency || vmIds.size !== (group === 'C' ? concurrency : 1) ||
            vmIds.has(null) !== (group === 'A')) throw new ComparisonCellError(cell);
        paired.set(pair, conditions);
        fingerprints.set(key, env.fingerprint_sha256);
        environments.set(group, identity);
        for (const domain of sample.domains) {
          if (runs.has(domain.run_id)) throw new ComparisonCellError(cell);
          runs.add(domain.run_id);
        }
        const series = `${group}/${startup}`;
        const summary = metrics(sample, peaks.get(series) ?? null);
        results.set(group, summary);
        cells.push({ ...sample, anti_mixing_key: { group, host, ...environmentAntiMixingKey(env) }, metrics: summary });
        peaks.set(series, summary.peak_memory_bytes);
      }
      for (const [left, right] of [['B', 'A'], ['D', 'C'], ['D', 'B']] as const) {
        deltas.push({ concurrency, startup, pair: `${left}-${right}`, metrics: difference(results.get(left)!, results.get(right)!) });
      }
      order.push(...order.splice(0, startup === 'cold' ? 2 : 3));
    }
  }
  return { schema_version: 2, kind: 'cross-backend', controls, cells, deltas };
}

export function markdown(report: Awaited<ReturnType<typeof compare>>) {
  const lines = ['# Cross-backend comparison', '',
    'Cycles are sums over completed domains. Jain uses their on-CPU cycles. Missing values are shown as —.',
    'Cycle totals are compared only for equal completed domain counts.',
    'Host metrics require a fully completed batch. Completion and void rates use all N domains.', '',
    '|Group|N|Start|Wall ms P50/P95|Tool ms P50/P95|CPU ms|Steal ms|Demand ms|On CPU cycles|Wait cycles|Jain|Peak B|Marginal B|Completed|Void|Affected|Fingerprint|',
    `|${'---|'.repeat(17)}`];
  const show = (value: number | null) => value === null ? '—' : String(Number(value.toFixed(5)));
  for (const { group, concurrency, startup, metrics, environment_fingerprint } of report.cells) {
    const pairs = [metrics.wall_ms, metrics.tool_ms].map(pair => `${show(pair.p50)}/${show(pair.p95)}`);
    const values = [metrics.host_cpu_ms, metrics.host_cpu_steal_ms, metrics.cpu_demand_ms, metrics.oncpu_cycles,
      metrics.runnable_wait_cycles, metrics.jain, metrics.peak_memory_bytes, metrics.marginal_bytes,
      metrics.completion_rate, metrics.void_rate, metrics.affected_domains];
    lines.push(`|${[group, concurrency, startup, ...pairs, ...values.map(show), environment_fingerprint.fingerprint_sha256].join('|')}|`);
  }
  const columns = Object.keys(report.deltas[0]!.metrics);
  lines.push('', '## Paired differences', '', `|Pair|N|Start|${columns.join('|')}|`, `|${'---|'.repeat(columns.length + 3)}`);
  for (const { pair, concurrency, startup, metrics } of report.deltas) {
    lines.push(`|${[pair, concurrency, startup, ...Object.values(metrics).map(show)].join('|')}|`);
  }
  return lines.join('\n') + '\n';
}
