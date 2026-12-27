import assert from 'node:assert/strict';
import test from 'node:test';
import { compare, markdown } from '../dist/compare.js';
import { computeEnvironmentFingerprint } from '../dist/executor/types.js';

const digest = 'a'.repeat(64);
const controls = {
  cpuset: '0-7', vcpus: 8, ram_bytes: 2 ** 33, contest_id: 'fixture', data_version: '1',
  pdf_sha256: digest, tests_sha256: digest, replay_sha256: digest, protocol_fingerprint: digest,
};

function stub(cell) {
  const { group, concurrency, startup } = cell;
  const docker = group === 'A' || group === 'B';
  return {
    ...cell, host: docker ? group === 'A' ? 'linux' : 'linux-kvm' : 'vexelos-kvm',
    environment_fingerprint: computeEnvironmentFingerprint({
      backend: docker ? 'docker' : 'vexelos-vm', backend_version: '1', abi_profile: 'test',
      kernel_sha: docker ? null : `sha256:${digest}`, workspace_exec: !docker,
      image_or_rootfs_sha: `sha256:${digest}`, harness_version: '1', toolchain_version: null,
      topology: docker ? 'container_1to1' : group === 'C' ? 'vm_1to1' : 'shared_vm_multi_domain',
      resource_limits: { memory: '1g', cpus: '1', pids: 32, workspace: '1g' }, protocol_fingerprint: digest,
    }),
    host_cpu_ms: 7, host_cpu_steal_ms: docker ? null : 2, peak_memory_bytes: 100 + concurrency * 20,
    domains: Array.from({ length: concurrency }, (_, index) => ({
      run_id: `${group}-${concurrency}-${startup}-${index}`, vm_id: group === 'A' ? null : group === 'C' ? String(index) : 'shared',
      status: index ? 'completed' : 'void', fault_affected: !index, wall_ms: index + 1, tool_ms: [3, 1],
      oncpu_cycles: docker ? null : 1 + 2 * index, runnable_wait_cycles: docker ? null : 0,
    })),
  };
}

test('balanced 32-cell rotation, host and domain metrics stay separate', async () => {
  const report = await compare(controls, stub);
  assert.equal(report.cells.length, 32);
  for (const startup of ['cold', 'hot']) {
    const rows = report.cells.filter(row => row.startup === startup);
    assert.equal(new Set(rows.filter((_, index) => index % 4 === 0).map(row => row.group)).size, 4);
  }
  assert.equal(report.cells[0].metrics.jain, null);
  assert.equal(report.cells[0].metrics.cpu_demand_ms, null);
  const row = report.cells.find(cell => cell.group === 'D' && cell.concurrency === 2);
  assert.equal(row.anti_mixing_key.workspace_exec, true);
  assert.deepEqual(row.metrics, {
    wall_ms: { p50: 1, p95: 2 }, tool_ms: { p50: 1, p95: 3 }, host_cpu_ms: 7,
    host_cpu_steal_ms: 2, cpu_demand_ms: 9, oncpu_cycles: 4, runnable_wait_cycles: 0,
    jain: .8, peak_memory_bytes: 140, marginal_bytes: 20, completion_rate: .5, void_rate: .5, affected_domains: 1,
  });
  assert.match(markdown(report), /D\|2\|cold\|1\/2\|1\/3/);
});

test('rejects control drift, forged fingerprints, duplicate runs and incorrect VM sharing', async () => {
  for (const mutate of [
    sample => sample.controls.vcpus++,
    sample => sample.environment_fingerprint.workspace_exec = true,
    sample => sample.domains[0].run_id = 'duplicate',
    sample => { if (sample.group === 'C') sample.domains.forEach(domain => domain.vm_id = 'shared'); },
    sample => sample.guest_elapsed_tsc_cycles = 999,
  ]) {
    await assert.rejects(compare(controls, cell => {
      const sample = structuredClone(stub(cell));
      mutate(sample);
      return sample;
    }), /comparison/i);
  }
});
