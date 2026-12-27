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
const controlsSchema = z.strictObject({
  cpuset: z.string().regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/),
  vcpus: z.int().positive(), ram_bytes: z.int().positive(),
  contest_id: z.string().min(1), data_version: z.string().min(1),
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
    run_id: z.string().min(1), vm_id: z.string().min(1).nullable(),
    status: z.enum(['completed', 'void']), fault_affected: z.boolean(),
    wall_ms: duration, tool_ms: z.array(duration), oncpu_cycles: counter, runnable_wait_cycles: counter,
  })),
});
type Sample = z.infer<typeof sampleSchema>;

export function driver(executable: string) {
  return async (cell: Cell): Promise<unknown> => {
    try {
      const { stdout } = await promisify(execFile)('taskset', ['-c', cell.controls.cpuset, executable, JSON.stringify(cell)], {
        env: { PATH: process.env.PATH }, maxBuffer: 8 << 20,
      });
      return JSON.parse(stdout);
    } catch {
      throw new Error(`Comparison driver failed: ${cell.group}/${cell.concurrency}/${cell.startup}`);
    }
  };
}

function percentiles(values: number[]) {
  values.sort((left, right) => left - right);
  const rank = (fraction: number) => values[Math.ceil(values.length * fraction) - 1] ?? null;
  return { p50: rank(.5), p95: rank(.95) };
}

function total(values: (number | null)[]) {
  return values.includes(null) ? null : values.reduce<number>((sum, value) => sum + value!, 0);
}

function metrics(sample: Sample, previousPeak: number | null) {
  const { domains, concurrency, host_cpu_ms, host_cpu_steal_ms, peak_memory_bytes } = sample;
  const cycles = domains.map(domain => domain.oncpu_cycles);
  const sum = total(cycles);
  const completed = domains.filter(domain => domain.status === 'completed').length;
  return {
    wall_ms: percentiles(domains.map(domain => domain.wall_ms)),
    tool_ms: percentiles(domains.flatMap(domain => domain.tool_ms)),
    host_cpu_ms, host_cpu_steal_ms,
    cpu_demand_ms: host_cpu_ms === null || host_cpu_steal_ms === null ? null : host_cpu_ms + host_cpu_steal_ms,
    oncpu_cycles: sum, runnable_wait_cycles: total(domains.map(domain => domain.runnable_wait_cycles)),
    jain: sum ? sum ** 2 / (concurrency * cycles.reduce<number>((acc, value) => acc + value! ** 2, 0)) : null,
    peak_memory_bytes,
    marginal_bytes: previousPeak === null || peak_memory_bytes === null ? null : (peak_memory_bytes - previousPeak) / (concurrency / 2),
    completion_rate: completed / concurrency, void_rate: (concurrency - completed) / concurrency,
    affected_domains: domains.filter(domain => domain.fault_affected).length,
  };
}

export async function compare(input: unknown, execute: (cell: Cell) => Promise<unknown>) {
  const controls = controlsSchema.parse(input);
  const runs = new Set<string>();
  const fingerprints = new Map<string, string>();
  const environments = new Map<Group, string>();
  const peaks = new Map<string, number | null>();
  const cells = [];
  const order = Object.keys(groups) as Group[];
  for (const concurrency of [1, 2, 4, 8]) {
    for (const startup of ['cold', 'hot'] as const) {
      for (const group of order) {
        const cell = { group, concurrency, startup, controls };
        const parsed = sampleSchema.safeParse(await execute(structuredClone(cell)));
        if (!parsed.success) throw new Error('Invalid comparison sample');
        const sample = parsed.data;
        const env = sample.environment_fingerprint;
        const [backend, topology, host] = groups[group];
        const key = `${group}/${concurrency}`;
        const identity = JSON.stringify({ ...env, resource_limits: undefined, fingerprint_sha256: undefined });
        const vmIds = new Set(sample.domains.map(domain => domain.vm_id));
        if (sample.group !== group || sample.concurrency !== concurrency || sample.startup !== startup ||
            JSON.stringify(sample.controls) !== JSON.stringify(controls) || sample.host !== host ||
            env.backend !== backend || env.topology !== topology || env.protocol_fingerprint !== controls.protocol_fingerprint ||
            computeEnvironmentFingerprint(env).fingerprint_sha256 !== env.fingerprint_sha256 ||
            (environments.has(group) && environments.get(group) !== identity) ||
            (fingerprints.has(key) && fingerprints.get(key) !== env.fingerprint_sha256) ||
            sample.domains.length !== concurrency || vmIds.size !== (group === 'C' ? concurrency : 1) ||
            vmIds.has(null) !== (group === 'A')) throw new Error(`Comparison mismatch: ${key}/${startup}`);
        fingerprints.set(key, env.fingerprint_sha256);
        environments.set(group, identity);
        for (const domain of sample.domains) {
          if (runs.has(domain.run_id)) throw new Error('Duplicate comparison run');
          runs.add(domain.run_id);
        }
        const series = `${group}/${startup}`;
        cells.push({ ...sample, anti_mixing_key: environmentAntiMixingKey(env), metrics: metrics(sample, peaks.get(series) ?? null) });
        peaks.set(series, sample.peak_memory_bytes);
      }
      order.push(...order.splice(0, startup === 'cold' ? 2 : 3));
    }
  }
  return { schema_version: 1, kind: 'cross-backend', controls, cells };
}

export function markdown(report: Awaited<ReturnType<typeof compare>>) {
  const lines = ['# Cross-backend comparison', '',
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
  return lines.join('\n') + '\n';
}
